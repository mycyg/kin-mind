import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { Context } from '@deepseek-ai/cordis'
import Loader, { Group } from '@deepseek-ai/cordis-plugin-loader'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import * as toolFs from '@deepseek-ai/dsh-tool-fs'
import ToolResultPruner from '@deepseek-ai/dsh-compaction-tool-result-pruner'

const kinRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const patchPath = join(kinRoot, 'cordis.patch.yml')

function loadPatchInsert() {
  const raw = readFileSync(patchPath, 'utf8')
  const doc = parseYaml(raw, { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (s) => s }] })
  assert.ok(Array.isArray(doc) && Array.isArray(doc[0]?.insert), 'cordis.patch.yml must have a top-level insert list')
  return doc[0].insert
}

function collectPlugins(plugins, out = []) {
  for (const entry of plugins ?? []) {
    out.push(entry)
    if (Array.isArray(entry.config)) collectPlugins(entry.config, out)
  }
  return out
}

function findPlugin(plugins, matcher) {
  return collectPlugins(plugins).find(matcher)
}

describe('front-desk chat preset (preset-kin) slimming', () => {
  it('keeps protected compaction on all presets and progress on background workers only', () => {
    const doc = parseYaml(readFileSync(patchPath, 'utf8'), { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: s => s }] })
    for (const id of ['session-search-sqlite', 'session-environment', 'session-title-llm']) assert.equal(doc.find(p => p.id === id).disabled, true)
    assert.deepEqual(doc.find(p => p.id === 'auxiliary-model-session-title').config.model, { provider: 'kin', model: 'summary' })
    for (const id of ['kin', 'kin-crew', 'kin-swarm-master', 'kin-swarm-isolated']) {
      const plugins = doc[0].insert.find(p => p.id === 'preset-' + id).config.plugins
      const all = collectPlugins(plugins)
      assert.ok(!all.some(p => p.isolate?.workflowEngine || ['@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-tool-workflow'].includes(p.name)))
      const progress = all.filter(p => p.name === '@deepseek-ai/dsh-progress-updates')
      const enabled = ['kin-crew', 'kin-swarm-master'].includes(id)
      assert.equal(progress.length, enabled ? 1 : 0)
      if (enabled) assert.equal(plugins[plugins.findIndex(p => p.id === 'persona') + 1], progress[0])
      const swarm = id.startsWith('kin-swarm')
      assert.deepEqual(all.find(p => p.id === 'compaction-basic').config, {
        thresholdRatio: 0.9, headroomTokens: 32768, maxTokens: 16384, retainTail: true, retainTokens: 20000,
        maxSummaryOmissions: 0, summarizationProvider: swarm ? '' : 'kin', summarizationModel: swarm ? '' : 'summary',
      })
    }
  })

  it('keeps persistent terminals scoped to background presets rather than the host root', () => {
    const insert = loadPatchInsert()
    assert.equal(
      insert.find((row) => row.id === 'kin-persistent-terminals'),
      undefined,
      'kin-persistent-terminals must not be inserted at host root where it leaks into preset-kin',
    )
    for (const presetId of ['preset-kin-crew', 'preset-kin-swarm-master']) {
      const preset = insert.find((row) => row.id === presetId)
      assert.ok(preset, `missing ${presetId}`)
      const group = preset.config.plugins.find((p) => p.id === 'kin-persistent-terminals')
      assert.ok(group, `${presetId} must retain kin-persistent-terminals`)
      assert.equal(group.isolate?.terminals, true, `${presetId} terminals group must isolate terminals`)
      assert.ok(findPlugin(group.config, (p) => p.name === '@deepseek-ai/dsh-tool-terminal'))
      assert.ok(findPlugin(group.config, (p) => p.name === '@deepseek-ai/dsh-terminal-panel'))
    }
    for (const presetId of ['preset-kin', 'preset-kin-swarm-isolated']) {
      const preset = insert.find((row) => row.id === presetId)
      assert.ok(preset, `missing ${presetId}`)
      assert.equal(
        findPlugin(preset.config.plugins, (p) => p.name === '@deepseek-ai/dsh-tool-terminal' || p.name === '@deepseek-ai/dsh-terminal-panel'),
        undefined,
        `${presetId} must not mount persistent terminal tools`,
      )
    }
  })

  it('removes coding, CUA/workflow, plugin-manager, schedule, goal, plan, todo, skill, and office-doc bloat from preset-kin', () => {
    const insert = loadPatchInsert()
    const chat = insert.find((row) => row.id === 'preset-kin')
    assert.ok(chat, 'missing preset-kin')

    const removedPackages = [
      '@deepseek-ai/dsh-agent-instructions',
      '@deepseek-ai/dsh-tool-bash',
      '@deepseek-ai/dsh-tool-pwsh',
      '@deepseek-ai/dsh-tool-fs-search',
      '@deepseek-ai/dsh-tool-jobs',
      '@deepseek-ai/dsh-tool-schedule',
      '@deepseek-ai/dsh-skill-filesystem',
      '@deepseek-ai/dsh-tool-skill',
      '@deepseek-ai/dsh-command-goal',
      '@deepseek-ai/dsh-tool-goal',
      '@deepseek-ai/dsh-plan-mode',
      '@deepseek-ai/dsh-tool-ask-user',
      '@deepseek-ai/dsh-tool-todo',
      '@deepseek-ai/dsh-tool-cordis',
      '@deepseek-ai/dsh-tool-present',
      '@deepseek-ai/dsh-tool-document',
      '@deepseek-ai/dsh-plugin-manager/tools',
      '@deepseek-ai/dsh-workflow-ptc',
      '@deepseek-ai/dsh-tool-workflow',
      '@deepseek-ai/dsh-terminal',
      '@deepseek-ai/dsh-terminal-panel',
      '@deepseek-ai/dsh-tool-terminal',
    ]
    for (const pkg of removedPackages) {
      assert.equal(
        findPlugin(chat.config.plugins, (p) => p.name === pkg),
        undefined,
        `preset-kin must not mount ${pkg}`,
      )
    }

    // Required chat/companion/steward plugins remain intact.
    for (const kept of [
      '@deepseek-ai/dsh-persona',
      '@deepseek-ai/dsh-time-context',
      'dsh-kin/preset',
      '@deepseek-ai/dsh-tool-fs',
      '@deepseek-ai/dsh-tool-web',
      'dsh-kin/compaction',
      '@deepseek-ai/dsh-command-compact',
      '@deepseek-ai/dsh-compaction-tool-result-pruner',
      '@deepseek-ai/dsh-tool-subagent-control',
      '@deepseek-ai/dsh-tool-subagent',
    ]) {
      assert.ok(findPlugin(chat.config.plugins, (p) => p.name === kept), `preset-kin must keep ${kept}`)
    }

    // Delegation stays slim: spawn-only subagent on kin/task + standard preset, no fork/workflow/modelDiscovery.
    const delegation = chat.config.plugins.find((p) => p.id === 'delegation')
    assert.ok(delegation)
    assert.equal(delegation.isolate?.workflowEngine, undefined)
    assert.equal(delegation.config.some((p) => p.id === 'tool-subagent-fork'), false)
    const subagent = delegation.config.find((p) => p.id === 'tool-subagent')
    assert.equal(subagent?.config?.provider, 'spawn')
    assert.equal(subagent?.config?.agentPreset, 'standard')
    assert.deepEqual(subagent?.config?.agentOptions, { provider: 'kin', model: 'task' })
    assert.equal(subagent?.config?.modelSelection, undefined)
    assert.equal(subagent?.config?.modelDiscovery, undefined)
  })

  it('configures tool-fs in preset-kin as read-only (read + read_image only) and registers no mutating fs tools', async () => {
    const insert = loadPatchInsert()
    const chat = insert.find((row) => row.id === 'preset-kin')
    const fsRow = findPlugin(chat.config.plugins, (p) => p.name === '@deepseek-ai/dsh-tool-fs')
    assert.deepEqual(fsRow?.config, {
      read: true,
      readImage: true,
      write: false,
      edit: false,
      applyPatch: false,
    })

    const registered = []
    const ctx = new Context()
    ctx.provide('tools', { register: (t) => { registered.push(t.name); return () => {} }, get: (n) => registered.includes(n) ? {} : undefined })
    ctx.provide('fs', { sandboxMode: 'workspace-write' })
    ctx.provide('systemPrompt', { section: () => () => {}, getSectionOrder: () => 1100 })
    ctx.provide('workingDirectory', {})
    ctx.provide('attachments', {})
    try {
      await ctx.plugin(toolFs, fsRow.config).await()
      assert.deepEqual(registered.sort(), ['read', 'read_image'])
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('tightens tool-result-pruner on preset-kin while preserving 8192-char budgets on background presets', () => {
    const insert = loadPatchInsert()
    const chat = insert.find((row) => row.id === 'preset-kin')
    const chatPrunerRow = findPlugin(chat.config.plugins, (p) => p.name === '@deepseek-ai/dsh-compaction-tool-result-pruner')
    assert.deepEqual(chatPrunerRow?.config, {
      thresholdChars: 4096,
      headChars: 2048,
      tailChars: 512,
    })

    // Validate live ToolResultPruner accepts the tightened preset-kin config and prunes oversized chat outputs.
    const ctx = new Context()
    ctx.provide('tokenMeter', { estimateMessage: () => 100 })
    const pruner = new ToolResultPruner(ctx, chatPrunerRow.config)
    assert.equal(pruner.config.thresholdChars, 4096)
    const pruned = pruner.pruneContent([{ type: 'text', text: 'a'.repeat(6000) }])
    assert.ok(pruned && pruned.length === 1)
    assert.ok(pruned[0].text.length <= 4096)
    assert.ok(pruned[0].text.includes('pruned'))

    // Background presets remain at full 8192/4096/1024 coding budgets.
    for (const presetId of ['preset-kin-crew', 'preset-kin-swarm-master', 'preset-kin-swarm-isolated']) {
      const preset = insert.find((row) => row.id === presetId)
      const row = findPlugin(preset.config.plugins, (p) => p.name === '@deepseek-ai/dsh-compaction-tool-result-pruner')
      assert.deepEqual(row?.config, {
        thresholdChars: 8192,
        headChars: 4096,
        tailChars: 1024,
      }, `${presetId} pruner budget should stay at 8192/4096/1024`)
    }
  })

  it('keeps preset-kin-crew fully equipped for background engineering and office work', () => {
    const insert = loadPatchInsert()
    const crew = insert.find((row) => row.id === 'preset-kin-crew')
    assert.ok(crew, 'missing preset-kin-crew')
    for (const pkg of [
      '@deepseek-ai/dsh-tool-bash',
      '@deepseek-ai/dsh-tool-fs',
      '@deepseek-ai/dsh-tool-fs-search',
      '@deepseek-ai/dsh-tool-jobs',
      '@deepseek-ai/dsh-tool-schedule',
      '@deepseek-ai/dsh-skill-filesystem',
      '@deepseek-ai/dsh-tool-skill',
      '@deepseek-ai/dsh-tool-goal',
      '@deepseek-ai/dsh-plan-mode',
      '@deepseek-ai/dsh-tool-todo',
      '@deepseek-ai/dsh-tool-web',
      '@deepseek-ai/dsh-tool-document',
      '@deepseek-ai/dsh-agent-team',
      '@deepseek-ai/dsh-tool-agent-team',
      '@deepseek-ai/dsh-tool-terminal',
    ]) {
      assert.ok(findPlugin(crew.config.plugins, (p) => p.name === pkg), `preset-kin-crew must retain ${pkg}`)
    }
  })

  it('mounts preset-scoped kin-persistent-terminals in both crew and swarm-master with zero leaked services', async () => {
    const insert = loadPatchInsert()
    const crewTerminals = insert.find((row) => row.id === 'preset-kin-crew').config.plugins.find((p) => p.id === 'kin-persistent-terminals')
    const masterTerminals = insert.find((row) => row.id === 'preset-kin-swarm-master').config.plugins.find((p) => p.id === 'kin-persistent-terminals')
    assert.ok(crewTerminals && masterTerminals)

    // Normalize JS expression strings for isolated unit mount verification.
    const materialize = (group) => ({
      ...group,
      disabled: false,
      config: group.config.map((child) => child.id === 'kin-terminal-panel'
        ? { ...child, config: { preferredShells: [] } }
        : child),
    })

    const registeredTools = []
    const ctx = new Context()
    ctx.baseUrl = pathToFileURL(patchPath).href
    await ctx.plugin(Loader, { name: 'cordis' }).await()
    ctx.loader.builtins['group'] = { default: Group }
    ctx.provide('tools', { register: (t) => { registeredTools.push(t.name); return () => {} }, include: () => () => {} })
    ctx.provide('systemPrompt', { section: () => () => {}, context: () => () => {}, getSectionOrder: () => 1700, getContextOrder: () => 100 })
    ctx.provide('sessionProjections', { register: async () => ({ stateOf: () => null }) })
    ctx.provide('agents', { list: () => [], get: () => undefined, turnBoundaryOf: () => ({ openTurnStartSeq: null }) })
    ctx.provide('terminalController', { list: () => [], readScreen: () => ({}), inspectActivity: async () => 'idle', openForAgent: async () => ({}) })
    ctx.provide('sandboxPolicy', { resolve: () => ({}) })
    ctx.provide('workingDirectory', { ensure: async () => process.cwd() })
    await ctx.plugin(AgentPresetRegistry, { default: 'kin-crew' }).await()

    try {
      await ctx.agentPresets.register({ id: 'kin-crew', name: 'crew', description: 'crew', order: 9, plugins: [materialize(crewTerminals)] })
      await ctx.agentPresets.register({ id: 'kin-swarm-master', name: 'master', description: 'master', order: 10, plugins: [materialize(masterTerminals)] })

      const rCrew = await ctx.agentPresets.resolve('kin-crew')
      const rMaster = await ctx.agentPresets.resolve('kin-swarm-master')
      assert.equal(rCrew.broken, undefined, `kin-crew terminals failed: ${rCrew.broken}`)
      assert.equal(rMaster.broken, undefined, `kin-swarm-master terminals failed: ${rMaster.broken}`)
      assert.equal(ctx.get('terminals'), undefined, 'terminals service must stay isolated inside preset groups')
      for (const inspection of ctx.agentPresets.inspectCompositions()) {
        assert.deepEqual(inspection.leakedServices, [], `${inspection.id} must not leak services`)
      }
      assert.equal(registeredTools.filter((n) => n === 'terminal_open').length, 2)
      assert.equal(registeredTools.filter((n) => n === 'user_terminal_list').length, 2)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
