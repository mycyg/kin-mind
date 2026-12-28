/**
 * Her exploring (PARITY 2). Core decides everything — curiosity becomes a sourced question, her review
 * leaves a wake file when one is ready, `prepare-exploration` picks it, `explore` runs it within its
 * budget and keeps what it found — and the run itself is a DSH helper on her task lane with web search
 * and fetch: Core's executor (core dsh_executor.py) reaches it through the bridge's `/v1/kin/helper`.
 * A stop is Core's own stop file, which the executor reads and answers by ending the helper.
 */
import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { sanitizeExploreRoots } from '../fs-picker.js'
import { canonicalPath } from './workspace.js'
import type { Host } from '../index.js'
import { isEligibleBackgroundBridge } from '../mcp-bridges/index.js'
import { runWithExternalStatus, runWithWechat, type Helpers } from './helpers.js'
import { DEFAULT_WORKSPACE_WATCH, normalizeWorkspaceConfig, scanWorkspaceActivity, WORKSPACE_WATCH_FILE, type WorkspaceWatchConfig } from './workspace-watch.js'
import { skillsGuide } from './skills.js'

/** One exploration's budget, the old host's (selection included). */
const BUDGET_SECONDS = 1200

/** Remaining exploration budget clamped safely across clock jumps or sleep (0 means budget elapsed). */
export function computeExploreBudgetSeconds(begunMs: number, nowMs = Date.now()): number {
  const elapsedSeconds = Math.max(0, (nowMs - begunMs) / 1000)
  const remaining = Math.floor(BUDGET_SECONDS - elapsedSeconds)
  if (remaining < 1) return 0
  return Math.min(BUDGET_SECONDS, remaining)
}

/** Find the unified exploration wake file and any legacy per-recipient wake files in `stateDir`. */
export function findExplorationWakeFiles(stateDir: string): string[] {
  if (!existsSync(stateDir)) return []
  try {
    return readdirSync(stateDir)
      .filter((name) => name === 'mind-exploration-request.json'
        || (name.startsWith('mind-exploration-request-') && name.endsWith('.json')))
      .sort()
      .map((name) => join(stateDir, name))
  } catch {
    return []
  }
}

export interface Outing {
  /** What she is out doing right now. */
  current(): { title: string; since: string } | null
  /** What came of the last one. */
  last(): { title: string; state: string; at: string; summary?: string; folder?: string } | null
  stop(): void
}

export function exploring(host: Host, run: Helpers, skillsDir?: string): Outing {
  const state = join(host.config.dataDir, 'state')
  const stopFile = join(state, 'exploration-stop.json')
  let current: ReturnType<Outing['current']> = null
  let last: ReturnType<Outing['last']> = null

  const readWatchConfig = () => {
    const watch = normalizeWorkspaceConfig(typeof host.load === 'function'
      ? host.load<WorkspaceWatchConfig>(WORKSPACE_WATCH_FILE, DEFAULT_WORKSPACE_WATCH) : DEFAULT_WORKSPACE_WATCH)
    return { ...watch, roots: sanitizeExploreRoots(watch.roots, host.config.dataDir) }
  }

  host.ctx.effect(() => host.bridge.serve('/v1/kin/helper', async (body, signal) => {
    const watchCfg = readWatchConfig()
    const isComputer = body.mode === 'computer' && watchCfg.enabled && watchCfg.roots.length > 0
    const isPlay = body.mode === 'play'
    const configuredCreations = typeof host.load === 'function'
      ? host.load<{ creation_directory?: string }>('mind-config.json', {}).creation_directory?.trim()
      : undefined
    const creationsRoot = isPlay ? canonicalPath(configuredCreations || join(host.config.dataDir, 'KIN', 'creations')) : undefined
    const hasPlayCreations = Boolean(creationsRoot && existsSync(creationsRoot))
    const allowCopyInRoots = isComputer && watchCfg.allowWrite === true
    const skillHint = isComputer && skillsDir ? `\n${skillsGuide(skillsDir)}` : ''
    const playCreationsHint = hasPlayCreations
      ? `\n你的手作匣只读目录：${creationsRoot}（可翻看或用轻量只读脚本试玩自己已完成的非敏感手作，不要改动原文件）。`
      : ''
    const writableDirs = [
      body.cwd,
      ...(skillsDir ? [skillsDir] : []),
      ...(allowCopyInRoots ? watchCfg.roots : []),
    ]
    const runHelper: Helpers = body.external_status === false
      ? run
      : (task) => runWithExternalStatus(host, run, task)
    const helper = await runWithWechat(host, runHelper, {
      label: '出门：' + body.label, prompt: String(body.prompt ?? '') + skillHint + playCreationsHint, cwd: body.cwd, timeoutMs: body.timeout_ms, signal,
      ...(isComputer ? {
        readOnlyRoots: watchCfg.roots,
        writableDirs,
        ...(allowCopyInRoots ? { noOverwriteRoots: watchCfg.roots } : {}),
        allowBash: true,
      } : hasPlayCreations ? {
        readOnlyRoots: [creationsRoot!],
        exemptReadOnlyRoots: [creationsRoot!],
        writableDirs: [body.cwd],
        allowBash: true,
      } : {}),
    })
    return {
      state: helper.state, reason: helper.state === 'complete' ? undefined : helper.state,
      text: helper.text, session: helper.session, reads: helper.reads,
      ...(helper.fileReads.length ? { file_reads: helper.fileReads } : {}),
      wechat_reads: helper.wechatReads ?? [],
      ...(helper.externalReads?.length ? { external_reads: helper.externalReads } : {}),
    }
  }), 'kin helper route')

  host.heartbeat.every('exploration', async () => {
    const wakes = findExplorationWakeFiles(state)
    if (!wakes.length) return
    rmSync(stopFile, { force: true })
    const begun = Date.now()
    const watchCfg = readWatchConfig()
    const workspaceActivity = scanWorkspaceActivity(watchCfg, { blockedDirs: [canonicalPath(host.config.dataDir)] })
    const archive = host.ctx.get?.('kinWechatArchive')
    const wechat = await Promise.resolve().then(() => archive?.pulseSnapshot?.() ?? null).catch(() => null)
    const archiveActiveBefore = Boolean(archive && archive === host.ctx.get?.('kinWechatArchive') && archive.isEnabled())
    const wechatArchiveEnabledBefore = Boolean(archiveActiveBefore && archive?.hasAuthorizedConversations())
    const rawRecentChats = wechatArchiveEnabledBefore
      ? await Promise.resolve().then(() => archive?.recentChatsSnapshot?.() ?? null).catch(() => null)
      : null
    const bridges = host.ctx.get?.('kinMcpBridges')
    const external = await Promise.resolve()
      .then(() => bridges?.backgroundSnapshot?.() ?? null)
      .catch(() => null)
    const externalToolsEnabled = Boolean(
      bridges?.hasBackgroundBridges?.()
      ?? (bridges?.listConfigs?.() ?? []).some(cfg => isEligibleBackgroundBridge(cfg)),
    )
    const archiveActive = Boolean(archive && archive === host.ctx.get?.('kinWechatArchive') && archive.isEnabled())
    const wechatArchiveEnabled = Boolean(archiveActive && archive?.hasAuthorizedConversations())
    const recentChats = wechatArchiveEnabled && rawRecentChats
      && Array.isArray((rawRecentChats as { conversations?: unknown[] }).conversations)
      && (rawRecentChats as { conversations: unknown[] }).conversations.length > 0
      ? rawRecentChats
      : null
    const computerAvailable = Boolean(
      workspaceActivity?.roots.length
      || wechatArchiveEnabled
      || (wechat && archiveActive && (wechat as { active_events?: unknown[] }).active_events?.length)
      || Boolean(recentChats && wechatArchiveEnabled && (recentChats as { conversations?: unknown[] }).conversations?.length),
    )
    // Nothing ready to explore after all (a wake can outlive the question it was for): an idle minute.
    const context = await host.mind.run('prepare-exploration', {
      computer_available: computerAvailable,
      ...(externalToolsEnabled ? { external_tools_enabled: true } : {}),
    })
    for (const wake of wakes) rmSync(wake, { force: true })
    if (context.state !== 'ready') return
    current = { title: context.desire?.topic || context.brief, since: new Date().toISOString() }
    host.heartbeat.note('exploration', { state: 'running' })
    try {
      const budgetSeconds = computeExploreBudgetSeconds(begun)
      if (budgetSeconds < 1) {
        host.log('exploration: skipped explore because budget elapsed during preparation')
        last = { title: current.title, state: 'interrupted', at: new Date().toISOString() }
        return { state: 'interrupted', reason: 'budget-elapsed' }
      }
      const result = await host.mind.run('explore', {
        ...(wechat && archiveActive ? { wechat_events_pulse: wechat } : {}),
        ...(recentChats && wechatArchiveEnabled ? { wechat_recent_chats: recentChats } : {}),
        ...(wechatArchiveEnabled ? { wechat_archive_enabled: true } : {}),
        ...(external ? { external_context: external } : {}),
        ...(externalToolsEnabled ? { external_tools_enabled: true } : {}),
        brief: context.brief, desire_id: context.desire.id, budget_seconds: budgetSeconds,
        ...(workspaceActivity?.roots.length ? {
          workspace_roots: workspaceActivity.roots,
          workspace_activity: workspaceActivity,
          workspace_writable: watchCfg.allowWrite === true,
        } : {}),
      })
      last = { title: current.title, state: result.state, at: new Date().toISOString(), summary: result.result?.summary }
      // What she found is hers to think over now.
      host.heartbeat.nudge()
      return { state: result.state, reason: result.reason ?? result.waiting_reason ?? result.error }
    } finally {
      current = null
    }
  })

  return {
    current: () => current,
    last: () => last,
    stop() {
      if (current) writeFileSync(stopFile, JSON.stringify({ kind: 'owner-stop', at: new Date().toISOString() }) + '\n')
    },
  }
}
