/**
 * KIN's mind, Core (`kin_mind.host`), in two kinds of process:
 * - one resident `serve` process for the short reads and writes, one JSON line per request;
 * - a process of its own for each action that may call a model (a review, the day's review, a
 *   memory job), so a review that thinks for ten minutes never holds up a page read or a recall.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

export interface MindOptions {
  python: string
  coreSource: string
  dataDir: string
  /** Directory holding tiktoken's cl100k_base cache; without it Core counts bytes, not tokens. */
  tokenizerCache?: string
  /** Dev pace (index.ts `pace`): the worker's restart and Core's foreground lease take this many times as long. */
  pace: number
  log: (message: string) => void
}

export class MindError extends Error {
  constructor(readonly action: string, readonly detail: { error?: string; kind?: string; code?: string }) {
    super(`mind ${action} failed: ${detail.code ?? detail.error ?? 'unknown'}`)
  }
}

interface Pending {
  action: string
  priority: 0 | 1
  resolve: (value: any) => void
  reject: (error: Error) => void
  timer?: NodeJS.Timeout
  timeoutMs: number
  frame: string
  /** The resident process it was asked of. */
  child: ChildProcess
}

/** How long an action that may call a model has, as the old host allowed (legacy/host/mind-host.mjs). */
export function timeoutOf(action: string): number {
  if (action === 'person-impressions-refresh') return 300_000
  if (action === 'explore') return 1_500_000
  if (action === 'prepare-memory') return 390_000
  if (action === 'wechat-archive-sync' || action === 'wechat-archive-backfill' || action === 'wechat-archive-eventize') return 360_000
  if (action === 'review' || action === 'review-enrichment' || action === 'daily') return 660_000
  return 180_000
}

export class ResidentPipe {
  private child?: ChildProcess
  private seq = 0
  private readonly pending = new Map<number, Pending>()

  constructor(
    private readonly startChild: () => ChildProcess,
    private readonly log: (message: string) => void,
    private readonly killGraceMs = 5_000,
  ) {}

  call<T = any>(action: string, args: object = {}, timeoutMs = 45_000, priority: 0 | 1 = 1): Promise<T> {
    const child = this.child ?? this.spawn()
    const id = ++this.seq
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { action, priority, resolve, reject, timeoutMs, frame: JSON.stringify({ id, action, args }) + '\n', child })
      this.sendNext(child)
    })
  }

  stop(reason = 'stopped'): void {
    const child = this.child
    this.child = undefined
    if (!child) return
    this.rejectFor(child, reason)
    child.stdin?.end()
    terminate(child, this.killGraceMs)
  }

  private rejectFor(child: ChildProcess, code: string): void {
    // Only what was asked of this process: one started since has requests of its own waiting.
    for (const [id, request] of this.pending) {
      if (request.child !== child) continue
      clearTimeout(request.timer)
      this.pending.delete(id)
      request.reject(new MindError(request.action, { code }))
    }
  }

  /** Core serves frames serially. Pick the highest-priority (lowest number, FIFO within tier) queued request;
   * only the executing request owns a deadline so time spent behind another action never causes false timeouts. */
  private sendNext(child: ChildProcess): void {
    if (this.child !== child || [...this.pending.values()].some(p => p.child === child && p.timer)) return
    let next: [number, Pending] | undefined
    for (const entry of this.pending.entries()) {
      if (entry[1].child !== child) continue
      if (!next || entry[1].priority < next[1].priority) {
        next = entry
        if (next[1].priority === 0) break
      }
    }
    if (!next) return
    const [id, request] = next
    request.timer = setTimeout(() => {
      this.pending.delete(id)
      request.reject(new MindError(request.action, { code: 'timeout' }))
      // Do not replay queued writes after an uncertain result. Tear down the stuck worker
      // and fail queued callers immediately so none hang if the child ignores SIGTERM.
      if (this.child === child) this.stop('worker timed out (exited)')
    }, request.timeoutMs)
    child.stdin!.write(request.frame)
  }

  private spawn(): ChildProcess {
    const child = this.startChild()
    createInterface({ input: child.stdout! }).on('line', (line) => {
      let frame: { id: number; ok: boolean; result?: unknown; error?: MindError['detail'] }
      try {
        frame = JSON.parse(line)
      } catch {
        return this.log('mind: unexpected output: ' + line.slice(0, 200))
      }
      const request = this.pending.get(frame.id)
      if (!request) return
      this.pending.delete(frame.id)
      clearTimeout(request.timer)
      if (frame.ok) request.resolve(frame.result)
      else request.reject(new MindError(request.action, frame.error ?? {}))
      this.sendNext(child)
    })
    // A process that died takes its pipe with it; the exit below answers every waiting request.
    child.stdin!.on('error', () => {})
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = undefined
      this.rejectFor(child, `exited (${signal ?? code})`)
    })
    child.on('error', (error) => {
      this.log('mind: cannot start python: ' + error.message)
      if (this.child === child) this.child = undefined
      // A failed spawn emits no exit event; queued calls have no execution timers yet.
      this.rejectFor(child, 'cannot start: ' + error.message)
    })
    this.child = child
    return child
  }
}

/** Priority 0 actions: foreground chat turns preempt background UI polls and bookkeeping on the single resident worker. */
const FOREGROUND_ACTIONS = new Set([
  'ensure-initialized', 'memory-context', 'context-delivery-begin', 'context-delivery-ack',
  'deleted-sources', 'ingest', 'private-notes', 'private-note-save',
  'chat-tool', 'chat-tools', 'reply-choice', 'observe', 'runtime-event',
  'wechat-archive-query', 'wechat-archive-status', 'wechat-archive-purge',
])

type ImpressionProgress = (personId: string, batches: number, remaining: number) => void

export class Mind {
  private sleepPreview?: Map<string, { expires: number; value: Promise<unknown> }>

  invalidateSleepPreview() {
    this.sleepPreview = undefined
  }

  previewSleep(opts: { limit?: number; offset?: number; max_content_chars?: number; include_kept_ids?: boolean } = {}): Promise<unknown> {
    const pages = this.sleepPreview ??= new Map()
    const key = JSON.stringify(opts)
    const hit = pages.get(key)
    if (hit && hit.expires > Date.now()) return hit.value
    for (const [k, page] of pages) if (page.expires <= Date.now()) pages.delete(k)
    const value: Promise<unknown> = this.run('memory-sleep-preview', opts).then(result => {
      // Do not hand a snapshot taken before erasure to a waiting reader.
      return this.sleepPreview === pages ? result : this.previewSleep(opts)
    }, error => {
      if (pages.get(key)?.value === value) pages.delete(key)
      throw error
    })
    pages.set(key, { expires: Date.now() + 60_000, value })
    return value
  }

  private readonly pipe: ResidentPipe
  private readonly workers = new Set<ChildProcess>()
  private readonly configFile: string
  private closed = false
  private worker?: ChildProcess
  private workerRetry?: NodeJS.Timeout
  private resting = false
  private initGate?: Promise<void>
  /** The memory worker, for her health check: its process while it runs, and how it ended lately. */
  readonly memoryWorker: { pid?: number; since?: string; ends: { at: string; how: string }[] } = { ends: [] }
  /** Core's store directory and the scope it keeps KIN's mind under. */
  readonly root: string
  readonly scope: object

  constructor(private readonly options: MindOptions) {
    this.configFile = join(options.dataDir, 'mind-config.json')
    ;({ root: this.root, scope: this.scope } = writeMindConfig(this.configFile, options.dataDir, options.pace))
    this.pipe = new ResidentPipe(() => this.spawnServe('serve'), options.log)
  }

  /** Hold other calls until model-config and `ensure-initialized` settle; unit tests that skip `gateInit` are unaffected. */
  gateInit<T>(init: () => Promise<T>): Promise<T> {
    const p = init()
    const gate = p.then(() => {}, () => {}).finally(() => { if (this.initGate === gate) this.initGate = undefined })
    this.initGate = gate
    return p
  }

  /** The file that routes Core's own model calls to KIN's lanes (bridge.ts writes it), where Core looks for it (host.py, load_config). */
  get modelFile(): string {
    return join(this.options.dataDir, 'state', 'model-config.json')
  }

  /** Dispatch to the single resident Core worker with 2-lane priority (0 = foreground chat turns, 1 = UI/background). */
  async call<T = any>(action: string, args: object = {}, timeoutMs = 45_000): Promise<T> {
    if (this.initGate && action !== 'ensure-initialized') await this.initGate
    const priority: 0 | 1 = FOREGROUND_ACTIONS.has(action)
      && !(action === 'memory-context' && (args as { mode?: string }).mode === 'deep')
      ? 0 : 1
    const result = await this.pipe.call<T>(action, args, timeoutMs, priority)
    const tool = action === 'chat-tool' ? (args as { name?: string }).name : undefined
    if (['ingest', 'companion-ingest', 'erase-memory', 'memory-sleep-restore', 'person-impressions-edit', 'graph-revise'].includes(action)
      || (tool && ['correct_memory', 'set_memory_quiet', 'mark_memorable'].includes(tool))) {
      this.invalidateSleepPreview()
    }
    return result
  }

  /** Explicit high-priority call helper (keeps backward compatibility for callers using `mind.fast(...)`). */
  async fast<T = any>(action: string, args: object = {}, timeoutMs = 45_000): Promise<T> {
    if (this.initGate && action !== 'ensure-initialized') await this.initGate
    return this.pipe.call(action, args, timeoutMs, 0)
  }

  /** An action that may call a model, in a process of its own; it ends when the action does or its time is up. */
  run<T = any>(action: string, args: object = {}, timeoutMs = timeoutOf(action), signal?: AbortSignal,
    onProgress?: ImpressionProgress): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    const child = spawn(this.options.python, ['-m', 'kin_mind.host', '--config', this.configFile, action], {
      env: this.env(), stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.workers.add(child)
    let out = ''
    child.stdout!.setEncoding('utf8').on('data', (text: string) => { out += text })
    this.relay(child, action, onProgress)
    child.stdin!.on('error', () => {}).end(JSON.stringify(args))
    return new Promise<T>((resolve, reject) => {
      let late = false
      const timer = setTimeout(() => { late = true; end(child) }, timeoutMs)
      const abort = () => {
        clearTimeout(timer)
        child.kill('SIGKILL')
        reject(signal!.reason)
      }
      signal?.addEventListener('abort', abort, { once: true })
      child.on('error', (error) => {
        signal?.removeEventListener('abort', abort)
        clearTimeout(timer)
        this.workers.delete(child)
        reject(new MindError(action, { code: 'cannot start: ' + error.message }))
      })
      child.on('close', (code, exitSignal) => {
        signal?.removeEventListener('abort', abort)
        clearTimeout(timer)
        this.workers.delete(child)
        if (late) return reject(new MindError(action, { code: 'timeout' }))
        let result: any
        try {
          // The answer is the last line; whatever the action printed before it is not.
          result = JSON.parse(out.trim().split('\n').pop() ?? '')
        } catch {
          return reject(new MindError(action, { code: `exited (${exitSignal ?? code})` }))
        }
        if (typeof result?.error === 'string' && typeof result.kind === 'string') return reject(new MindError(action, result))
        resolve(result)
      })
    })
  }

  /**
   * eventmem's own worker, for as long as KIN is here: its memory jobs, its upkeep and its schedules.
   * It is started again a little after it ends, unless it was told to rest.
   */
  keepWorker(): void {
    this.resting = false
    this.startWorker()
  }

  /** While she is frozen the memory worker rests: it is stopped and not started again until `keepWorker`. */
  restWorker(): void {
    this.resting = true
    clearTimeout(this.workerRetry)
    this.workerRetry = undefined
    const worker = this.worker
    this.worker = this.memoryWorker.pid = this.memoryWorker.since = undefined
    if (worker) end(worker)
  }

  private startWorker(): void {
    if (this.closed || this.resting || this.worker) return
    clearTimeout(this.workerRetry)
    this.workerRetry = undefined
    const child = spawn(this.options.python, ['-c', 'import sys; from eventmem.core.cli import main; sys.exit(main())', 'worker', '--root', this.root], {
      env: this.env(), stdio: ['ignore', 'ignore', 'pipe'],
    })
    this.worker = child
    this.workers.add(child)
    this.memoryWorker.pid = child.pid
    this.memoryWorker.since = new Date().toISOString()
    this.relay(child, 'memory worker')
    let settled = false
    const onEnded = (how: string) => {
      if (settled) return
      settled = true
      this.workers.delete(child)
      // One told to rest is no longer the worker.
      if (this.worker !== child) return
      this.worker = this.memoryWorker.pid = this.memoryWorker.since = undefined
      if (this.closed || this.resting) return
      this.memoryWorker.ends = [...this.memoryWorker.ends, { at: new Date().toISOString(), how }].slice(-10)
      this.options.log(`mind memory worker ended (${how}); starting it again shortly`)
      clearTimeout(this.workerRetry)
      this.workerRetry = setTimeout(() => {
        this.workerRetry = undefined
        this.startWorker()
      }, 30_000 * this.options.pace)
      this.workerRetry.unref()
    }
    child.on('error', (error) => {
      this.options.log('mind: cannot start memory worker: ' + error.message)
      onEnded('cannot start: ' + error.message)
    })
    child.on('close', (code, signal) => {
      onEnded(String(signal ?? code))
    })
  }

  close(): void {
    this.closed = true
    clearTimeout(this.workerRetry)
    this.workerRetry = undefined
    this.stop()
    for (const worker of this.workers) end(worker)
  }

  // Core's environment: its sources, the token cache, and the model file (Core's kin_mind host
  // processes find it by themselves; eventmem's worker is told). Its model calls go to the relay on
  // this machine, so no proxy stands in between.
  private env(): NodeJS.ProcessEnv {
    const { coreSource, tokenizerCache } = this.options
    // DSH adds both IPv6 loopback forms for undici. HTTPX parses [::1] as an invalid port.
    const bypass = [...new Set([process.env.NO_PROXY, process.env.no_proxy, '127.0.0.1', 'localhost', '::1']
      .flatMap(value => value?.split(',').map(s => s.trim()).filter(s => s && s !== '[::1]') ?? []))].join(',')
    return {
      ...process.env,
      PYTHONPATH: coreSource,
      PYTHONDONTWRITEBYTECODE: '1',
      KIN_MODEL_CONFIG_FILE: this.modelFile,
      NO_PROXY: bypass, no_proxy: bypass,
      ...(tokenizerCache ? { TIKTOKEN_CACHE_DIR: tokenizerCache } : {}),
    }
  }

  private relay(child: ChildProcess, label: string, onProgress?: ImpressionProgress) {
    createInterface({ input: child.stderr! }).on('line', (line) => {
      const progress = onProgress && /^impressions-progress (\S+) (\d+) (\d+)$/.exec(line)
      if (progress && onProgress) {
        try { onProgress(progress[1], Number(progress[2]), Number(progress[3])) }
        catch (error) { this.options.log('保存印象整理进度失败 ' + error) }
        return
      }
      // jieba prints SyntaxWarnings on import; everything else is worth seeing.
      if (!/SyntaxWarning|re\.compile|^\s*$/.test(line)) this.options.log(`mind ${label}: ${line}`)
    })
  }

  private spawnServe(label: string): ChildProcess {
    const child = spawn(this.options.python, ['-m', 'kin_mind.host', '--config', this.configFile, 'serve'], {
      env: this.env(), stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.relay(child, label)
    return child
  }

  private stop(): void {
    this.pipe.stop()
  }
}

/** Asked to stop, then made to after a bounded grace window. */
function terminate(child: ChildProcess, graceMs = 5_000): void {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill('SIGTERM')
  } catch {
    return
  }
  const killTimer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
  }, graceMs)
  killTimer.unref()
  child.once('exit', () => clearTimeout(killTimer))
}

/** Asked to stop, then made to. */
function end(child: ChildProcess) {
  terminate(child, 10_000)
}

/**
 * Core's host config lives beside its store. Values the owner set stay; ones this release needs
 * and the file lacks are added (an exploration's stop and wake files sit in `state/`).
 */
function writeMindConfig(file: string, dataDir: string, pace: number): { root: string; scope: object } {
  mkdirSync(join(dataDir, 'state'), { recursive: true })
  const credentials = join(dataDir, 'credentials.env')
  if (!existsSync(credentials)) writeFileSync(credentials, '', { mode: 0o600 })
  const current = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  const defaults = {
    root: join(dataDir, 'db'),
    scope: { persona: 'kin' },
    credentials_file: credentials,
    agent_version: 'dsh-kin-0.1',
    session_id: 'kin',
    exploration_stop_file: join(dataDir, 'state', 'exploration-stop.json'),
    exploration_directory: join(dataDir, 'explorations'),
    // Her explorations and creations run as DSH helpers on her task lane (steward/), not Codex.
    exploration_backend: 'dsh',
    // Inside her own workspace (where her conversations live): a helper may write only there.
    creation_directory: join(dataDir, 'KIN', 'creations'),
    creation_model: 'kin/task',
    // At most this many background model calls at once (Core's own lanes; her replies come first).
    background_model_limit: 2,
  }
  const config = { ...defaults, ...current }
  // A dev pace reaches Core (lifecycle.PACE); in use there is none.
  if (pace === 1) delete config.pace
  else config.pace = pace
  if (Object.keys(defaults).some((key) => !(key in current)) || config.pace !== current.pace) {
    writeFileSync(file, JSON.stringify(config, null, 2) + '\n')
  }
  return config
}
