import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { after, describe, test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const root = join(import.meta.dirname, '..')
const outdir = mkdtempSync(join(root, '.test-memory-render-'))
after(() => rmSync(outdir, { recursive: true, force: true }))
await build({
  entryPoints: [join(root, 'src/preset.ts'), join(root, 'src/render.ts')],
  outdir,
  platform: 'node',
  format: 'esm',
  bundle: true,
  packages: 'external',
})
const { sanitizeRecallText } = await import(pathToFileURL(join(outdir, 'preset.js')))
const { memoriesOf, renderContext } = await import(pathToFileURL(join(outdir, 'render.js')))

const nameOf = (id) => (id === 'person:person_a' ? '小光' : id === 'agent:kin' ? 'Kin' : '好友甲')

describe('renderContext automatic hygiene & oversized cap', () => {
  test('filters bare internal attachment object paths and bare receipt JSON in renderContext while keeping explicit memoriesOf lossless', () => {
    const answer = {
      rendered_text: [
        JSON.stringify({
          id: 'mem_path_only',
          revision: 1,
          text: '文件路径：.dsh/attachments/v1/objects/abcdef0123456789abcdef0123456789',
        }),
        JSON.stringify({
          id: 'mem_receipt_only',
          revision: 1,
          text: JSON.stringify({ account_basis: 'model', model_requests: 1, cache_hit: true }),
        }),
        JSON.stringify({
          id: 'mem_real',
          revision: 1,
          text: '周末一起去西边营地看流星。',
        }),
      ].join('\n'),
    }

    const explicit = memoriesOf(answer, nameOf)
    assert.equal(explicit.length, 3)

    const rendered = renderContext(answer, {}, nameOf)
    assert.match(rendered.text, /周末一起去西边营地看流星/)
    assert.doesNotMatch(rendered.text, /abcdef0123456789/)
    assert.doesNotMatch(rendered.text, /account_basis/)
    assert.doesNotMatch(rendered.text, /\bmodel\b/)

    // Explicit kin_recall (explicit: true) stays completely lossless and never truncates or loops.
    const explicitRendered = renderContext(answer, {}, nameOf, { ids: true, explicit: true })
    assert.match(explicitRendered.text, /abcdef0123456789/)
    assert.match(explicitRendered.text, /周末一起去西边营地看流星/)
  })

  test('caps oversized rendered memory bullets while preserving trailing file path and adding kin_recall id pointer', () => {
    const longProse = '关于周末露营物资清单的详细讨论内容，包含帐篷、防潮垫和备用电池。'.repeat(25)
    const answer = {
      rendered_text: JSON.stringify({
        id: 'mem_big_1',
        revision: 1,
        text: longProse,
        facts: { artifact_paths: ['/synthetic/works/camp/packing_list.md'] },
      }),
    }
    const rendered = renderContext(answer, {}, nameOf)
    assert.match(rendered.text, /已摘录，完整原文可用 kin_recall 查 mem_big_1/)
    assert.match(rendered.text, /（文件路径：\/synthetic\/works\/camp\/packing_list\.md）/)
    assert.ok(rendered.text.length < longProse.length)

    // Explicit kin_recall must return the full verbatim text without truncation or recursive hint.
    const explicitRendered = renderContext(answer, {}, nameOf, { ids: true, explicit: true })
    assert.ok(explicitRendered.text.includes(longProse))
    assert.doesNotMatch(explicitRendered.text, /已摘录，完整原文可用 kin_recall/)
  })

  test('appends kin_recall pointer when Core marks a compacted JSON graph node truncated', () => {
    const answer = {
      rendered_text: JSON.stringify({
        id: 'graph_event_99',
        revision: 2,
        text: JSON.stringify({ title: '露营计划', summary: '已确认周六出发，带备用电池。' }),
        facts: { truncated: true },
      }),
    }
    const rendered = renderContext(answer, {}, nameOf)
    assert.match(rendered.text, /露营计划/)
    assert.match(rendered.text, /已摘录，完整原文可用 kin_recall 查 graph_event_99/)
  })

  test('suppresses desire_ and excludeSources from omitted_ids notice', () => {
    const answer = {
      rendered_text: '',
      omitted_ids: ['affect', 'desire_1234', 'src_recent_1', 'mem_real_omitted'],
    }
    const rendered = renderContext(answer, {}, nameOf, {
      excludeSources: new Set(['src_recent_1']),
    })
    assert.deepEqual(rendered.emittedOmittedIds, ['mem_real_omitted'])
    assert.match(rendered.text, /有 1 条相关记忆未展开/)

    const noneLeft = renderContext(
      { rendered_text: '', omitted_ids: ['desire_1234', 'src_recent_1'] },
      {},
      nameOf,
      { excludeSources: new Set(['src_recent_1']) },
    )
    assert.deepEqual(noneLeft.emittedOmittedIds, [])
    assert.equal(noneLeft.text, '')
  })

  test('sanitizeRecallText preserves host:port, ratios, short key:value, and strips Windows paths cleanly', () => {
    assert.equal(sanitizeRecallText('localhost:3000 端口开了吗'), 'localhost:3000 端口开了吗')
    assert.equal(sanitizeRecallText('Weekly 1:1 with alice'), 'Weekly 1:1 with alice')
    assert.equal(sanitizeRecallText('好友甲：好嘞'), '好嘞')
    assert.equal(sanitizeRecallText('项目代号：蓝鲸'), '项目代号：蓝鲸')
    assert.equal(sanitizeRecallText('C:\\Users\\demo\\a.png'), '')
  })
})
