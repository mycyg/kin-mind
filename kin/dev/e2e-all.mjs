// Every offline suite in a process of its own. Keep both streams in .dev/e2e-all/<suite>.log.
// Usage: npm run e2e:all (builds first); KIN_PACE passes through to every suite.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { kinDir, repo } from './env.mjs'

// Minimum number of successful checks in a complete run, including all 14 Hive checks.
const EXPECTED_SUITES = {
  'e2e.mjs': 22,
  'e2e-budget.mjs': 2,
  'e2e-channels.mjs': 19,
  'e2e-compaction.mjs': 5,
  'e2e-contact.mjs': 26,
  'e2e-health.mjs': 6,
  'e2e-memory.mjs': 6,
  'e2e-mind-queue.mjs': 8,
  'e2e-models.mjs': 16,
  'e2e-reply-channel.mjs': 9,
  'e2e-reply-context.mjs': 4,
  'e2e-reply-output.mjs': 11,
  'e2e-review-health.mjs': 6,
  'e2e-steward.mjs': 27,
  'e2e-talk.mjs': 13,
  'e2e-tool-arguments.mjs': 4,
  'e2e-world.mjs': 12,
}
const suites = readdirSync(join(kinDir, 'dev')).filter(file => /^e2e.*\.mjs$/.test(file) && file !== basename(import.meta.filename)).sort()
assert.ok(suites.length > 0, 'No offline suites found')
assert.deepEqual(suites, Object.keys(EXPECTED_SUITES).sort(), 'Missing or unexpected offline suites')

const logs = join(repo, '.dev', 'e2e-all')
mkdirSync(logs, { recursive: true })
const began = Date.now()
const results = await Promise.all(suites.map((file) => new Promise((resolve) => {
  const name = basename(file, '.mjs')
  const start = Date.now()
  let stdout = '', stderr = ''
  const child = spawn(process.execPath, [join(kinDir, 'dev', file)], { cwd: kinDir, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  child.on('close', (code) => {
    const output = stdout + (stderr ? '\n--- stderr ---\n' + stderr : '')
    writeFileSync(join(logs, name + '.log'), output)
    const lines = stdout.trimEnd().split(/\r?\n/)
    const passed = lines.filter(line => line.startsWith('✓ ')).length
    const problems = []
    let failed = 0
    for (const [stream, text] of Object.entries({ stdout, stderr })) {
      failed += (text.match(/✗\s/g) ?? []).length
      if (/^\s*(?:Uncaught(?: \(in promise\))? )?\w*Error(?: \[\w+\])?:/m.test(text)) problems.push(`uncaught error on ${stream}`)
    }
    // Compare to the observed checks, so a stale, partial or duplicate completion cannot pass.
    if (lines.at(-1) !== `E2E_DONE ${name} passed=${passed} failed=0` ||
        lines.filter(line => /^\s*E2E_DONE\b/.test(line)).length !== 1 || /^\s*E2E_DONE\b/m.test(stderr)) {
      problems.push('missing or inconsistent completion sentinel')
    }
    const expectedMinChecks = EXPECTED_SUITES[file]
    if (passed < expectedMinChecks) problems.push(`only ${passed} of ${expectedMinChecks} required checks passed`)
    resolve({ name, code, output, passed, failed, problems, seconds: Math.round((Date.now() - start) / 1000) })
  })
})))

const ok = result => result.code === 0 && result.failed === 0 && result.problems.length === 0
console.log('| suite | passed | failed | time |\n|---|---:|---:|---:|')
for (const result of results) console.log(`| ${result.name}${ok(result) ? '' : ' ✗'} | ${result.passed} | ${result.failed} | ${result.seconds} s |`)
const sum = (key) => results.reduce((total, result) => total + result[key], 0)
console.log(`| all, in parallel | ${sum('passed')} | ${sum('failed')} | ${Math.round((Date.now() - began) / 1000)} s |`)

for (const result of results.filter((result) => !ok(result))) {
  console.log(`\n${result.name} (exit ${result.code}) — ${join(logs, result.name + '.log')}`)
  for (const problem of result.problems) console.log('  ' + problem)
  console.log(result.output.split('\n').filter(Boolean).slice(-25).join('\n'))
}
process.exitCode = results.every(ok) ? 0 : 1
