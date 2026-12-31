/** One synchronous tool catalog for every Kin conversation. */
import type { Context } from '@deepseek-ai/cordis'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { BridgeToolSet } from './index.js'
import { checkedTool } from '../tool-arguments.js'
import { minifyMcpJsonResult } from './minify.js'

export { minifyMcpJsonResult } from './minify.js'

export const name = 'kin-mcp-bridges'
export const inject = ['kin', 'kinMcpBridges', 'tools']

export function qualifiedBridgeToolName(bridgeId: string, rawToolName: string): string {
  const safeBridge = bridgeId.replace(/[^A-Za-z0-9_-]/g, '_')
  const safeTool = rawToolName.replace(/[^A-Za-z0-9_-]/g, '_')
  return `ext_${safeBridge}_${safeTool}`.slice(0, 64)
}

const DISCOVERY_TTL_MS = 60_000

export async function apply(ctx: Context) {
  const bridges = ctx.kinMcpBridges
  const published = new Map<string, BridgeToolSet>()
  let catalog = new Map<string, { id: string; revision: number; rawName: string; definition: ToolDefinition }>()
  let disposed = false
  let lastSyncedAt = 0
  let refreshGen = 0
  let inflight: Promise<void> | undefined
  // Registration enumerates all tools. Scope the catalog by bridge identity, also checking cached definitions at execution.
  function owner(agent: unknown) {
    const id = (agent as { session?: { id?: string } } | undefined)?.session?.id
    return !!id && ctx.kin.ownerPrivate?.(id) === true
  }
  function visible(id: string, revision: number, agent: unknown) {
    return bridges.isCurrent(id, revision) &&
      (agent === undefined || published.get(id)?.bridge.scope !== 'owner-private' || owner(agent))
  }
  const disposeInclude = ctx.tools.include({
    get(name, agent) {
      const entry = catalog.get(name)
      if (entry && visible(entry.id, entry.revision, agent)) return entry.definition
    },
    getAll(agent) {
      const tools: ToolDefinition[] = []
      for (const { id, revision, definition } of catalog.values())
        if (visible(id, revision, agent)) tools.push(definition)
      return tools
    },
  })

  async function sync() {
    const sets = await bridges.discoverAll()
    if (disposed) return
    let changed = false
    for (const [id, set] of published) {
      if (bridges.isCurrent(id, set.revision)) continue
      published.delete(id)
      changed = true
    }
    for (const set of sets) {
      const id = set.bridge.id
      if (!bridges.isCurrent(id, set.revision) || published.get(id)?.revision === set.revision) continue
      published.set(id, set)
      changed = true
    }
    if (!changed) return
    // Reserve natural names first so suffixes cannot displace an unrelated tool.
    const entries = [...published.values()].flatMap(({ bridge: { id }, revision, tools }) =>
      tools.map(tool => ({ id, revision, tool, base: qualifiedBridgeToolName(id, tool.name) })))
    const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
    entries.sort((a, b) => compare(a.id, b.id) || compare(a.tool.name, b.tool.name))
    const reserved = new Set(entries.map(entry => entry.base))
    const next: typeof catalog = new Map()
    for (const { id, revision, tool, base } of entries) {
      let name = base
      if (next.has(base)) {
        let serial = 2
        do {
          const suffix = '_' + serial++
          name = base.slice(0, 64 - suffix.length) + suffix
        } while (reserved.has(name) || next.has(name))
        ctx.logger?.('kin')?.warn('外部工具 %s/%s 与 %s 重名，已发布为 %s', id, tool.name, base, name)
      }
      const existing = catalog.get(name)
      const definition = existing && existing.id === id && existing.revision === revision && existing.rawName === tool.name
        ? existing.definition
        : checkedTool(createMcpToolDefinition(ctx, {
          name, rawName: tool.name, description: tool.description, inputSchema: tool.inputSchema,
          call: async (args, execution) => {
            const result = await bridges.callTool(id, tool.name, args, execution.signal, revision)
            if (!bridges.isCurrent(id, revision)) await refresh(true)
            return minifyMcpJsonResult(result)
          },
        }))
      if (definition !== existing?.definition && published.get(id)?.bridge.scope === 'owner-private') {
        const execute = definition.execute
        definition.execute = (args, execution) => {
          if (!owner(execution.agent)) throw new Error('此工具仅限主人私聊使用')
          return execute(args, execution)
        }
      }
      next.set(name, { id, revision, rawName: tool.name, definition })
    }
    catalog = next
  }

  function isCatalogFresh(): boolean {
    if (!lastSyncedAt || Date.now() - lastSyncedAt >= DISCOVERY_TTL_MS) return false
    for (const [id, set] of published) {
      if (!bridges.isCurrent(id, set.revision)) return false
    }
    const configs = bridges.listConfigs?.()
    if (configs) {
      const statuses = bridges.statuses?.()
      const statusById = statuses ? new Map(statuses.map(s => [s.id, s])) : undefined
      for (const cfg of configs) {
        if (!cfg.enabled || published.has(cfg.id)) continue
        const st = statusById?.get(cfg.id)
        if (st?.connected && st.toolCount === 0) continue
        if (bridges.isRetryDeferred?.(cfg.id)) continue
        return false
      }
    }
    return true
  }

  // Discovery is optional for Kin. A damaged config is reported by the host and
  // must leave both the preset and the settings reload route usable.
  function refresh(force = false): Promise<void> {
    if (!force && isCatalogFresh()) return Promise.resolve()
    if (inflight && !force) return inflight
    if (force) lastSyncedAt = 0
    const gen = ++refreshGen
    const run = (async () => {
      try {
        await sync()
        if (!disposed && gen === refreshGen) lastSyncedAt = Date.now()
      } catch {
        ctx.logger?.('kin')?.warn('外部工具刷新失败，请检查桥接配置。')
      }
    })()
    inflight = run
    return run.finally(() => { if (inflight === run) inflight = undefined })
  }
  const unsubscribe = bridges.onReload(() => refresh(true))
  ctx.on('agent/created', async () => {
    await refresh(false)
  })
  ctx.on('agent/status', ({ status }) => {
    if (status === 'running' && !isCatalogFresh()) void refresh(false)
  })
  ctx.on('agent/pre-step', async (payload, next) => {
    if (inflight) {
      await inflight
    } else if (!isCatalogFresh() && (payload?.step === undefined || payload.step === 1)) {
      await refresh(false)
    }
    return next()
  }, { prepend: true })
  ctx.effect(() => () => {
    disposed = true
    unsubscribe()
    disposeInclude()
    published.clear()
    catalog.clear()
  }, 'kin mcp-bridges cleanup')
  await refresh(true)
}
