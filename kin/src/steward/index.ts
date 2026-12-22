/**
 * KIN as everyone's chief steward (M5): the owner's work goes to DSH workers she follows (work.ts,
 * preset.ts), and her own exploring and making run as DSH helpers on her task lane, on her minute
 * (explore.ts, create.ts, through helpers.ts). Her page shows both and can stop them, and holds how far
 * her helpers may go (permission.ts).
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { BadRequestError, type Host } from '../index.js'
import { creating, pendingCreationReviewRuns, recoverCreationManifests } from './create.js'
import { exploring } from './explore.js'
import { helpers } from './helpers.js'
import { createOrchestrator } from './orchestrator.js'
import { permission } from './permission.js'
import { secondOpinion } from './second-opinion.js'
import { skills } from './skills.js'
import { work } from './work.js'

const OUTING_FILE_TYPES: Record<string, string> = {
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8', '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.pdf': 'application/pdf', '.py': 'text/plain; charset=utf-8', '.js': 'text/plain; charset=utf-8',
}

export function steward(host: Host) {
  const permit = permission(host)
  const skillLib = skills(host)
  const orch = createOrchestrator(host)
  orch.registerRoutes(host)
  host.setPendingReviewRuns?.(() => pendingCreationReviewRuns(host))
  host.setSwarmRecoveryReady(async () => {
    await orch.recover()
    await recoverCreationManifests(host)
  })
  const works = work(host, permit, skillLib.dir, orch)
  const opinions = secondOpinion(host, orch)
  const run = helpers(host, permit)
  const outings = {
    exploration: exploring(host, run, skillLib.dir),
    creation: creating(host, run, skillLib.dir, orch, works.runCreation),
  }

  // 出门 and 心愿: what she is out exploring or making right now, what came of the last one, and a stop.
  host.route('/api/kin/outing', {
    GET: async () => Object.fromEntries(Object.entries(outings).map(([kind, outing]) => [kind, {
      current: outing.current(), last: outing.last(), beat: host.heartbeat.beats[kind] ?? null,
    }])),
  })
  host.route('/api/kin/outing/stop', {
    POST: async (request) => {
      const { kind } = await host.body<{ kind: keyof typeof outings }>(request)
      if (!kind || !(kind in outings)) throw new Error('不知道要停哪一件')
      outings[kind].stop()
      return { stopping: true }
    },
  })
  host.route('/api/kin/outing/file', {
    GET: async (request) => {
      await host.swarmRecoveryReady()
      const params = new URL(request.url).searchParams
      const folderParam = (params.get('folder') ?? '').trim()
      const rel = (params.get('file') ?? '').trim()
      if (!rel) throw new BadRequestError('缺少文件路径')
      const configuredRoot = host.load<{ creation_directory?: string }>('mind-config.json', {}).creation_directory?.trim()
      const creationsRoot = resolve(configuredRoot || join(host.config.dataDir, 'KIN', 'creations'))
      const baseFolder = folderParam || outings.creation.last()?.folder || ''
      if (!baseFolder || !existsSync(baseFolder) || !existsSync(creationsRoot)) {
        throw new BadRequestError('产物目录不可用')
      }
      const rootReal = realpathSync(creationsRoot)
      const folderReal = realpathSync(baseFolder)
      if (lstatSync(baseFolder).isSymbolicLink() ||
          (folderReal !== rootReal && !folderReal.startsWith(rootReal + sep))) {
        throw new BadRequestError('目录不在创作工作区内')
      }
      let target: string
      try {
        target = realpathSync(resolve(folderReal, rel))
      } catch {
        throw new BadRequestError('找不到产物文件')
      }
      if (target !== resolve(folderReal, rel) || !target.startsWith(folderReal + sep)) throw new BadRequestError('路径越界')
      if (target.split(sep).some(part => part.toLowerCase() === '.kin-sensitive')) {
        const dir = host.sensitiveRefs.listSensitiveCreationEntries().find(d => target.startsWith(d.dirPath + sep))
        if (!dir) throw new BadRequestError('产物已撤回')
        const file = dir.files[target.slice(dir.dirPath.length + 1)]
        const live = new Set(host.sensitiveRefs.trackedSources())
        if (!file || file.absPath !== target || !file.sourceIds.length ||
            file.sourceIds.some(id => !live.has(id) || host.model.erased.has(id) || !dir.dirSourceIds.includes(id)))
          throw new BadRequestError('产物已撤回')
      }
      const st = lstatSync(target)
      if (!st.isFile() || st.nlink !== 1 || st.size > 16 * 1024 * 1024) throw new BadRequestError('文件不可预览')
      const ext = extname(target).toLowerCase()
      const headers: Record<string, string> = {
        'content-type': OUTING_FILE_TYPES[ext] ?? 'application/octet-stream',
        'x-content-type-options': 'nosniff',
      }
      if (ext === '.html' || ext === '.htm' || ext === '.svg') {
        headers['content-security-policy'] = "sandbox allow-scripts; default-src 'self' 'unsafe-inline' data: blob:"
      }
      return new Response(readFileSync(target), { headers })
    },
  })
  return {
    runPrivate: orch.runPrivate, outputs: orch.outputs, orchestrator: orch,
    trackedSources: () => [...new Set([...works.trackedSources(), ...opinions.trackedSources()])],
    ownerInputIds: opinions.ownerInputIds,
    invalidate: async (ids: readonly string[]) => { await Promise.all([works.invalidate(ids), opinions.invalidate(ids)]) },
  }
}

export type { PrivateDispatch } from './swarm-contracts.js'
export type { PrivateInput } from './orchestrator.js'
export type StewardRuntime = ReturnType<typeof steward>
