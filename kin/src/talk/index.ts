/**
 * What KIN does in a conversation besides speaking, and the owner's say over it (host half; the
 * preset half, talk/preset.ts, offers her the tools):
 * - Core's chat tools (her plans), with the schemas Core declares;
 * - a reply she chose to give later goes back into its conversation when its time comes;
 * - changes to her persona apply to her next reply and background review;
 * - the owner's choices on her page: whether answering (and when) is hers to decide, whether she tires;
 * - a tiny call through one model route, to see whether it answers.
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import type { Host } from '../index.js'
import { probe, type Route } from '../models.js'
import { stamp } from '../render.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    kinTalk: Talk
  }
}

/** One of Core's tools as MCP declares it (core/src/kin_mind/chat_tools.py). */
export interface CoreTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** A reply she chose to give later, and where. */
export interface Held {
  inputId: string
  sessionId: string
  /** What was said, and Core's source and wish for it. */
  text: string
  sourceId: string
  desireId: string
  reason: string
  reasonEvidenceIds?: string[]
  at: string
  due: string
  /** Its conversation already has it back; only Core's wish is left to settle. */
  handed?: true
}

export interface Talk {
  /** Core's chat tools; none when her mind could not say. */
  readonly tools: Promise<CoreTool[]>
  hold(reply: Held): void
  trackedSources(): string[]
  ownerInputIds(): string[]
  held(): Held[]
  readPersona(): string
  savePersona(text: string): Promise<void>
}

/** The owner's words for each answer to "may she choose whether and when to answer?", kept as the owner's statement. */
const REPLY_CHOICE: Record<string, string> = {
  autonomous: '我在你的设置页里说：闲聊的时候，回不回、什么时候回，你自己决定就好。',
  always: '我在你的设置页里说：我发的消息，你都回我吧。',
}

const TOOLS_RETRY_BACKOFF_MS = 5_000

/** Cache only successful non-empty tool lists; transient failures retry after a short backoff. */
export function createToolsLoader(
  fetchTools: () => Promise<CoreTool[]>,
  log: (message: string) => void,
  retryBackoffMs = TOOLS_RETRY_BACKOFF_MS,
  now: () => number = () => Date.now(),
): () => Promise<CoreTool[]> {
  let cached: CoreTool[] | undefined
  let inflight: Promise<CoreTool[]> | undefined
  let retryAfter = 0
  return () => {
    if (cached) return Promise.resolve(cached)
    if (inflight) return inflight
    if (retryAfter && now() < retryAfter) return Promise.resolve([])
    inflight = fetchTools().then(
      (tools) => {
        inflight = undefined
        if (Array.isArray(tools) && tools.length > 0) {
          cached = tools
          retryAfter = 0
          return cached
        }
        retryAfter = retryBackoffMs > 0 ? now() + retryBackoffMs : 0
        return []
      },
      (error: Error) => {
        inflight = undefined
        retryAfter = retryBackoffMs > 0 ? now() + retryBackoffMs : 0
        log('her chat tools are not offered: ' + error.message)
        return []
      },
    )
    return inflight
  }
}

export function talk(host: Host) {
  const { ctx, mind } = host
  let held = host.load<Held[]>('replies.json', [])
  const deps = (reply: Held) => [...new Set([reply.sourceId, reply.inputId, ...reply.reasonEvidenceIds ?? []])]
  const valid = (reply: Held) => {
    const ids = deps(reply)
    return !ids.some(id => host.model.erased.has(id)) && !host.sensitiveRefs.isErased(ids)
  }
  const current = (reply: Held) => held.includes(reply) && valid(reply)
  let dirty = false
  const save = () => {
    dirty = true
    host.save('replies.json', held)
    dirty = false
  }
  const erase = (ids: readonly string[]) => {
    const gone = new Set(ids)
    const kept = held.filter(reply => valid(reply) && !deps(reply).some(id => gone.has(id)))
    if (kept.length === held.length && !dirty) return
    held = kept
    save()
  }
  host.onForgot(erase)
  // The previous process may have persisted the deletion before rewriting the queue.
  try { erase([]) } catch (error) { host.log('talk: replies rewrite pending: ' + (error as Error).message) }

  /** One of her conversations' agents; a conversation that cannot be reached throws. */
  const agentOf = async (sessionId: string) => {
    const resolved = await ctx.get('sessionController')!.resolveAgent(sessionId as SessionId)
    if (!('agent' in resolved)) throw new Error(`cannot reach conversation ${sessionId}: ${JSON.stringify(resolved.error)}`)
    return resolved.agent
  }

  const loadTools = createToolsLoader(
    () => mind.call<{ tools?: CoreTool[] }>('chat-tools').then((answer) => answer.tools ?? []),
    (message) => host.log(message),
  )

  ctx.provide('kinTalk', {
    get tools() {
      return loadTools()
    },
    hold(reply) {
      if (!valid(reply)) return
      if (!held.some(item => item.desireId === reply.desireId)) held.push(structuredClone(reply))
      save()
    },
    trackedSources: () => [...new Set(held.flatMap(deps))],
    ownerInputIds: () => held.map(reply => reply.inputId),
    held: () => structuredClone(held.filter(valid)),
    readPersona: () => host.persona(),
    savePersona: (text) => host.savePersona(text),
  } satisfies Talk)

  // When a held reply's time comes, it goes back into its conversation, unless she has since let the wish go
  // (or a contact attempt took it up). Core's wish for it is then fulfilled, so nothing sends it a second time.
  // The conversation has it first: one that cannot be reached leaves the reply held and the wish open, and is
  // tried again next minute; `handed`, noted the moment the conversation has it, keeps a second try from putting it there twice.
  host.heartbeat.every('replies', async () => {
    await host.ready
    await host.swarmRecoveryReady?.()
    erase([])
    // At the dev pace (index.ts `pace`) the wait Core set passes faster too.
    const due = held.filter((reply) => Date.parse(reply.at) + host.ms(Date.parse(reply.due) - Date.parse(reply.at)) <= Date.now())
    if (!due.length) return
    let settled = 0
    let lastError: string | undefined
    for (const reply of due) {
      try {
        if (!current(reply)) continue
        const kinSvc = ctx.get('kin')
        const { channel: _ch, ...scope } = kinSvc ? kinSvc.scopeOf(reply.sessionId) : {}
        // Re-read projected state per item in this conversation's recipient scope so secondary-contact
        // deferred replies (e.g. a friend on Feishu) are found and settled instead of silently dropped.
        const { state } = await mind.call('read', { projection: 'page', ...scope })
        if (!current(reply)) continue
        const wish = (state.desires as { id: string; status: string }[]).find((desire) => desire.id === reply.desireId)
        if (wish && ['wanted', 'waiting'].includes(wish.status)) {
          const agent = await agentOf(reply.sessionId)
          if (!current(reply)) continue
          if (!reply.handed) {
            const words = `（${stamp(reply.at)}，你想晚点再回这条：「${reply.text}」——当时想的是：${reply.reason}。`
              + '现在可以接着回了；已经不必回的话，用 kin_reply 选不回。）'
            const rests = deps(reply)
            const text = host.sensitiveRefs.put(words, rests, 'held-reply', {
              sensitiveSourceIds: rests.filter(id => host.sensitiveRefs.isSensitive([id])),
            })
            if (!current(reply)) continue
            agent.followup(createUserMessage({
              content: [{ type: 'text', text }], source: { kind: 'kin-context', form: 'snapshot', rests, sections: [{ name: 'kin-context', text }] },
            }))
            reply.handed = true
            save()
          }
          // Kept by its session before the wish is settled: a failure here is tried again without handing it twice.
          await ctx.get('sessions')?.flush(agent.session)
          if (!current(reply)) continue
          const done = await mind.call('chat-tool', { name: 'manage_desire', arguments: { request: {
            command_id: 'reply-later:' + reply.inputId, agent_version: state.agent_version, expected_revision: state.revision,
            action: 'complete', desire_id: reply.desireId, evidence_ids: [reply.sourceId], reason: '回到原来的对话里接着回',
          } }, ...scope })
          if (done.isError) throw new Error(done.content[0].text)
        }
        if (!current(reply)) continue
        held.splice(held.indexOf(reply), 1)
        save()
        settled++
      } catch (error) {
        lastError = (error as Error).message
        host.log(`talk: held reply ${reply.inputId} not settled yet: ${lastError}`)
      }
    }
    if (settled) return { state: 'complete', reason: `接回了 ${settled} 条` }
    if (lastError) return { state: 'failed', reason: lastError }
  })

  // Her page: what waits on the owner, and the owner's say over how she answers and whether she tires.
  host.route('/api/kin/talk', {
    GET: async () => {
      await host.ready
      await host.swarmRecoveryReady?.()
      const overview = await mind.call('state-overview', { query: '' })
      return {
        held: held.filter(valid).length,
        replyChoice: overview.conversation_habits?.preferences?.reply_choice ?? 'always',
        energy: overview.energy_context ?? { enabled: false },
      }
    },
  })
  host.route('/api/kin/talk/choices', {
    POST: async (request) => {
      const { replyChoice, energy } = await host.body<{ replyChoice: string; energy: boolean }>(request)
      if (replyChoice && REPLY_CHOICE[replyChoice]) {
        await mind.call('owner-habit', {
          command_id: randomUUID(), text: REPLY_CHOICE[replyChoice], preferences: { reply_choice: replyChoice },
        })
      }
      if (typeof energy === 'boolean') await mind.call('energy-configure', { enabled: energy })
      return { saved: true }
    },
  })

  // 测一下: a tiny call through exactly this route.
  host.route('/api/kin/models/test', {
    POST: async (request) => {
      const { provider, model, effort } = await host.body<Route>(request)
      return probe(ctx, { provider: provider!, model: model!, ...(effort ? { effort } : {}) })
    },
  })
}
