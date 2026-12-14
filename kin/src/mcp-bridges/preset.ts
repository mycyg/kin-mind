/**
 * Preset half of external Streamable HTTP MCP bridges (mounted inside KIN's agent preset).
 *
 * Contributes upstream tools via a scoped `ctx.tools.include()` registry so that
 * `owner-private` bridges are excluded from both tool declarations and dispatch outside
 * private conversations with the owner.
 */
import type { Context } from '@deepseek-ai/cordis'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { isGroup, OWNER } from '../contact/people.js'
import type {} from '../index.js'
import { checkedTool } from '../tool-arguments.js'
import type { BridgeScope } from './index.js'

export const name = 'kin-mcp-bridges'
export const inject = ['kin', 'kinMcpBridges', 'tools']

export function isOwnerPrivateRecipient(recipientPersonId: string | undefined): boolean {
  return recipientPersonId === OWNER && !isGroup(recipientPersonId)
}

export function canUseBridge(scope: BridgeScope, recipientPersonId: string | undefined): boolean {
  if (scope === 'all') return true
  return isOwnerPrivateRecipient(recipientPersonId)
}

export function qualifiedBridgeToolName(bridgeId: string, rawToolName: string): string {
  const safeBridge = bridgeId.replace(/[^A-Za-z0-9_-]/g, '_')
  const safeTool = rawToolName.replace(/[^A-Za-z0-9_-]/g, '_')
  return `ext_${safeBridge}_${safeTool}`.slice(0, 64)
}

export async function apply(ctx: Context) {
  const { kin, kinMcpBridges } = ctx
  const entries = new Map<string, { bridgeId: string; scope: BridgeScope; definition: ToolDefinition }>()
  const loadedBridges = new Set<string>()
  let syncing: Promise<void> | undefined

  const canSee = (entry: { bridgeId: string; scope: BridgeScope }, scope?: ScopeKey): boolean => {
    if (!kinMcpBridges.isActive(entry.bridgeId)) return false
    if (!scope) return true
    const sessionId = (scope as { session?: { id?: string } }).session?.id
    if (!sessionId) return true
    return canUseBridge(entry.scope, kin.scopeOf(sessionId).recipient_person_id)
  }

  const disposeInclude = ctx.tools.include({
    get(name, scope) {
      const entry = entries.get(name)
      return entry && canSee(entry, scope) ? entry.definition : undefined
    },
    getAll(scope) {
      const visible: ToolDefinition[] = []
      for (const entry of entries.values()) {
        if (canSee(entry, scope)) visible.push(entry.definition)
      }
      return visible
    },
  })

  const clearAll = () => {
    entries.clear()
    loadedBridges.clear()
  }

  const sync = async () => {
    if (syncing) return syncing
    syncing = (async () => {
      const sets = await kinMcpBridges.discoverAll()
      const activeNames = new Set<string>()
      loadedBridges.clear()
      for (const { bridge, tools } of sets) {
        loadedBridges.add(bridge.id)
        for (const tool of tools) {
          const publicName = qualifiedBridgeToolName(bridge.id, tool.name)
          activeNames.add(publicName)
          if (entries.has(publicName)) continue
          const validated = checkedTool(createMcpToolDefinition(ctx, {
            name: publicName,
            rawName: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            call: async (args, execution) => {
              const sessionId = execution.agent?.session.id ?? ''
              const recipient = kin.scopeOf(sessionId).recipient_person_id
              if (!canUseBridge(bridge.scope, recipient)) {
                return { content: [{ type: 'text', text: '当前对话不能使用这个工具。' }], isError: true }
              }
              return kinMcpBridges.callTool(bridge.id, tool.name, args, execution.signal)
            },
          }))
          entries.set(publicName, { bridgeId: bridge.id, scope: bridge.scope, definition: validated })
        }
      }
      for (const registeredName of entries.keys()) {
        if (!activeNames.has(registeredName)) entries.delete(registeredName)
      }
    })().finally(() => { syncing = undefined })
    return syncing
  }

  await sync()

  const unsubReload = kinMcpBridges.onReload(() => {
    clearAll()
    void sync()
  })

  ctx.on('agent/pre-step', async (_payload, next) => {
    const enabled = kinMcpBridges.listConfigs().filter((b) => b.enabled)
    if (enabled.some((b) => !loadedBridges.has(b.id))) await sync()
    return next()
  }, { prepend: true })

  ctx.effect(() => () => {
    unsubReload()
    disposeInclude()
    clearAll()
  }, 'kin mcp-bridges cleanup')
}
