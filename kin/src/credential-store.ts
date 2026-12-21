import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { credentialRef, isCredentialRefName, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import { writeAtomic } from './index.js'

// Only host files contain references. A request may supply a value or ask to clear it.
const internal = /^kin:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/
export function savedCredentialRef(value: unknown): string {
  if (typeof value === 'string' && (internal.test(value) || isCredentialRefName(value))) return value
  throw Error('凭据引用无效，请检查宿主配置。')
}

// No shell or interpolated script. Security.framework receives UTF-8 data, including
// whitespace in passwords, from the single JSON request on the child's stdin.
// JXA does not bridge kSec* CFStringRef or kCFBooleanTrue symbols, so use Apple's
// SecItem.h CFString keys, $(true), and ObjC.castRefToObject() for the out-ref.
const KEYCHAIN = String.raw`
ObjC.import('Foundation')
ObjC.import('Security')
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const req = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(input, $.NSUTF8StringEncoding)))
  const q = $.NSMutableDictionary.alloc.init
  q.setObjectForKey($('genp'), $('class'))
  q.setObjectForKey($('dsh-kin.credentials'), $('svce'))
  q.setObjectForKey($(req.id), $('acct'))
  let status
  const result = Ref()
  if (req.op === 'add') {
    q.setObjectForKey($(req.value).dataUsingEncoding($.NSUTF8StringEncoding), $('v_Data'))
    status = $.SecItemAdd(q, null)
  } else if (req.op === 'delete') {
    status = $.SecItemDelete(q)
    if (status === -25300) status = 0
  } else {
    q.setObjectForKey($(true), $('r_Data'))
    q.setObjectForKey($('m_LimitOne'), $('m_Limit'))
    status = $.SecItemCopyMatching(q, result)
  }
  if (status !== 0) return JSON.stringify({status})
  if (req.op !== 'read') return JSON.stringify({status})
  const data = result[0] ? ObjC.castRefToObject(result[0]) : null
  const str = data ? $.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding) : null
  return JSON.stringify({status, value: str ? ObjC.unwrap(str) : undefined})
}
`

async function keychain(op: 'read' | 'add' | 'delete', id: string, value?: string): Promise<string | undefined> {
  if (process.platform !== 'darwin') throw Error('系统凭据库不可用，请预先配置环境凭据。')
  const operation = { read: '读取', add: '保存', delete: '撤销' }[op]
  const failed = () => Error('系统凭据' + operation + '失败，请检查钥匙串访问权限。')
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/osascript', ['-l', 'JavaScript', '-e', KEYCHAIN], { env: {} }, (err, stdout) => {
      if (err) return reject(failed())
      try {
        const result = JSON.parse(stdout)
        if (!Number.isInteger(result.status)) return reject(failed())
        if (result.status) return reject(Error('系统凭据' + operation + '失败，钥匙串状态码 ' + result.status))
        resolve(result.value)
      } catch { reject(failed()) }
    })
    child.stdin!.on('error', () => reject(failed())).end(JSON.stringify({ op, id, value }))
  })
}

/** A private Map is an explicit process-only provider for tests. SDK providers are read-only here. */
export class CredentialStore {
  constructor(private ctx: Context, private memory?: Map<string, string>, private log: (message: string) => void = console.warn) {}

  async read(ref: string, optional = false): Promise<string | undefined> {
    savedCredentialRef(ref)
    let value: string | undefined
    if (internal.test(ref)) {
      value = this.memory ? this.memory.get(ref) : await keychain('read', ref)
    } else {
      try { value = await resolveCredentialRef(this.ctx, credentialRef(ref)) }
      catch { throw Error('环境凭据解析失败，请检查凭据服务。') }
      if (!value && !optional && !this.ctx.get('credentials')) throw Error('凭据服务未挂载，启动环境中也没有该凭据。')
    }
    if (!value && !optional) throw Error('凭据未配置或已被清除。')
    return value || undefined
  }

  async revoke(ref?: string) {
    if (!ref || !internal.test(ref)) return // Environment references belong to the host.
    if (this.memory) this.memory.delete(ref)
    else await keychain('delete', ref)
  }

  /** Stage all values before replacing a file. Roll back newly allocated items on any failure. */
  async save<T>(path: string, build: (put: (value: string) => Promise<string>) => Promise<T>): Promise<T> {
    const created: string[] = []
    try {
      const next = await build(async value => {
        const id = 'kin:' + randomUUID()
        if (this.memory) this.memory.set(id, value)
        else await keychain('add', id, value)
        created.push(id)
        if (await this.read(id) !== value) throw Error('凭据回读校验失败。')
        return id
      })
      try { writeAtomic(path, JSON.stringify(next, null, 2) + '\n', 0o600) }
      catch { throw Error('凭据配置保存失败，请检查配置目录权限。') }
      return next
    } catch (error) {
      await Promise.all(created.map(ref => this.revoke(ref)))
      throw error
    }
  }

  /** Replace the whole saved list so a shared item survives while another bridge still uses it. */
  async saveBridges<T extends BridgeCredentials>(path: string, previous: BridgeCredentials[],
    build: (put: (value: string) => Promise<string>) => Promise<T[]>, committed?: (next: T[]) => void) {
    const next = await this.save(path, build)
    committed?.(next)
    await this.cleanupBridges(path, next, previous)
    return next
  }

  /** Retry failed revocations on save or reload. Only store internal references, never their values. */
  async cleanupBridges(path: string, current: BridgeCredentials[], previous: BridgeCredentials[] = []) {
    const file = path + '.revoke'
    const refs = (rows: BridgeCredentials[]) => rows.flatMap(row => [row.urlRef, row.headersRef])
      .filter((ref): ref is string => !!ref && internal.test(ref))
    const retained = new Set(refs(current))
    const pending = new Set(refs(previous))
    let retry: string[] = []
    try {
      retry = readCredentialConfig(file, [], raw => {
        if (!Array.isArray(raw) || raw.some(ref => typeof ref !== 'string' || !internal.test(ref))) throw Error()
        return raw
      })
      for (const ref of retry) pending.add(ref)
    } catch { this.log('外部工具旧凭据撤销记录读取失败。') }
    const failed: string[] = []
    for (const ref of pending) {
      if (retained.has(ref)) continue
      try { await this.revoke(ref) }
      catch { failed.push(ref) }
    }
    if (failed.length || retry.length) {
      try { writeAtomic(file, JSON.stringify(failed), 0o600) }
      catch { this.log('外部工具旧凭据撤销记录保存失败。') }
    }
    if (failed.length) this.log(`外部工具有 ${failed.length} 项旧凭据撤销失败，保存或重载时重试。`)
  }
}

export function readCredentialConfig<T>(path: string, fallback: T, parse: (raw: unknown) => T): T {
  let text: string
  try { text = readFileSync(path, 'utf8') }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    throw Error('凭据配置无法读取，请检查文件权限。')
  }
  try { return parse(JSON.parse(text)) }
  catch { throw Error('凭据配置损坏，请修复原文件后重载。') }
}

/** Reads wait for the same load/migration. Only a reload can recover a failed load. */
export function credentialGate(load: () => Promise<void>) {
  let pending = load()
  const ready = async () => {
    let current
    do { current = pending; await current } while (current !== pending)
  }
  return {
    ready,
    reload() { return pending = pending.then(load, load) },
    edit(save: () => Promise<void>) {
      const loaded = pending
      const operation = loaded.then(save)
      pending = operation.catch(() => loaded)
      void pending.catch(() => undefined) // A broken load remains observable through ready().
      return operation
    },
  }
}

export interface BridgeCredentials {
  id: string
  url?: string
  urlRef?: string
  headersRef?: string
  tlsPinSha256?: string
}

export function safeBridgeAddress(value: string) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.origin
  } catch { /* Never include the parser's input in a diagnostic. */ }
  throw Error('外部工具地址无效。')
}

/** Pass only a saved host row as previous. The UI's display address never replaces a private target. */
export async function protectBridgeCredentials(
  store: CredentialStore, put: (value: string) => Promise<string>,
  input: { id: string; url?: string; urlAction?: 'keep' | 'replace' | 'clear'; tlsPinSha256?: string;
    headers?: Record<string, string>; clearHeaders?: boolean },
  previous?: BridgeCredentials,
): Promise<BridgeCredentials> {
  const old = previous?.id === input.id ? previous : undefined
  const keep = input.urlAction === 'keep'
  if (old?.urlRef && !['keep', 'replace', 'clear'].includes(input.urlAction ?? '')) throw Error('请选择沿用、替换或清除地址。')
  const prior = old?.urlRef && keep ? await store.read(old.urlRef) : old?.url
  const target = keep ? prior : input.urlAction === 'clear' ? undefined : input.url
  const next: BridgeCredentials = { id: input.id, tlsPinSha256: input.tlsPinSha256 }
  if (target === undefined && input.urlAction === 'clear') return next
  if (!target) throw Error('外部工具地址未配置。')
  const origin = safeBridgeAddress(target)
  if (keep && old?.urlRef) next.urlRef = old.urlRef
  else if (target === origin || target === origin + '/') next.url = target
  else next.urlRef = await put(target)
  if (!input.clearHeaders) {
    if (input.headers !== undefined) {
      if (Object.keys(input.headers).length) next.headersRef = await put(JSON.stringify(input.headers))
    } else if (old && prior === target && old.tlsPinSha256 === input.tlsPinSha256) {
      next.headersRef = old.headersRef
    }
  }
  return next
}

/** Resolve afresh on every call, including before consuming a discovery or response cache. */
export async function resolveBridgeCredentials(store: CredentialStore, saved: BridgeCredentials) {
  const url = saved.urlRef ? await store.read(saved.urlRef) : saved.url
  if (!url) throw Error('外部工具地址未配置。')
  const address = safeBridgeAddress(url)
  const raw = saved.headersRef ? await store.read(saved.headersRef) : undefined
  let headers: Record<string, string> | undefined
  if (raw) {
    try {
      const parsed = JSON.parse(raw)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
          Object.values(parsed).some(v => typeof v !== 'string')) throw Error()
      headers = parsed
    } catch { throw Error('外部工具认证头格式无效。') }
  }
  return { url, headers, publicConfig: { url: address, hasUrl: true, hasHeaders: Boolean(headers && Object.keys(headers).length) } }
}
