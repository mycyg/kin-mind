/**
 * Preset half of external Streamable HTTP MCP bridges (mounted inside KIN's agent preset).
 *
 * Registers upstream tools on `ctx.tools` using step-time `when` predicates so that
 * `owner-private` bridges are excluded from both tool declarations and dispatch outside
 * private conversations with the owner.
 */
import type { Context } from '@deepseek-ai/cordis'
import { createMcpToolDefinition } from '@deepseek-ai/dsh-mcp-client'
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
  const disposers = new Map<string, () => void>()
  const loadedBridges = new Set<string>()
  let syncing: Promise<void> | undefined

  const disposeAll = () => {
    for (const dispose of disposers.values()) dispose()
    disposers.clear()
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
          if (disposers.has(publicName)) continue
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
          const dispose = ctx.tools.register(validated, {
            when: ({ agent }) => kinMcpBridges.isActive(bridge.id)
              && canUseBridge(bridge.scope, kin.scopeOf(agent.session.id).recipient_person_id),
          })
          disposers.set(publicName, dispose)
        }
      }
      for (const [registeredName, dispose] of disposers) {
        if (!activeNames.has(registeredName)) {
          dispose()
          disposers.delete(registeredName)
        }
      }
    })().finally(() => { syncing = undefined })
    return syncing
  }

  await sync()

  const unsubReload = kinMcpBridges.onReload(() => {
    disposeAll()
    void sync()
  })

  ctx.on('agent/pre-step', async (_payload, next) => {
    const enabled = kinMcpBridges.listConfigs().filter((b) => b.enabled)
    if (enabled.some((b) => !loadedBridges.has(b.id))) await sync()
    return next()
  }, { prepend: true })

  ctx.effect(() => () => {
    unsubReload()
    disposeAll()
  }, 'kin mcp-bridges cleanup')
}
