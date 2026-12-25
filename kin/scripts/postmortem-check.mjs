#!/usr/bin/env node
/**
 * Lightweight pre-release postmortem regression guard.
 * Maps changed files in git diff against docs/postmortem/README.md guardrails so
 * high-risk areas get an explicit checklist reminder before committing or releasing.
 *
 * Usage:
 *   node kin/scripts/postmortem-check.mjs [base_ref] [head_ref]
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(scriptDir, '../..')
const pmPath = resolve(repoRoot, 'docs/postmortem/README.md')

const [baseRef, headRef] = process.argv.slice(2)

function changedFiles() {
  const args = baseRef
    ? ['diff', '--name-only', `${baseRef}..${headRef ?? 'HEAD'}`]
    : ['status', '--porcelain']
  const out = execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' })
  if (baseRef) return out.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
  return out
    .split(/\r?\n/)
    .filter(Boolean)
    .map(line => line.slice(3).trim().replace(/^.* -> /, ''))
}

function parseGuardrails(markdown) {
  const rules = []
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^\|\s*\*\*(PM-\d+)\*\*\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|/.exec(line)
    if (!match) continue
    const [, id, category, summary, modulesRaw] = match
    const modules = [...modulesRaw.matchAll(/`([^`]+)`/g)].map(m => m[1])
    rules.push({ id, category, summary, modules })
  }
  return rules
}

if (!existsSync(pmPath)) {
  console.error('Missing docs/postmortem/README.md')
  process.exit(1)
}

const files = changedFiles()
const rules = parseGuardrails(readFileSync(pmPath, 'utf8'))
const hits = []

for (const rule of rules) {
  const matched = files.filter(file =>
    rule.modules.some(mod => file === mod || file.endsWith('/' + mod) || file.includes(mod)),
  )
  if (matched.length) hits.push({ rule, matched })
}

console.log(`Postmortem check scanned ${files.length} changed file(s) against ${rules.length} guardrails.`)
if (!hits.length) {
  console.log('No postmortem-guarded areas touched.')
  process.exit(0)
}

for (const { rule, matched } of hits) {
  console.log(`\n[${rule.id}] ${rule.category}`)
  console.log(`  Files: ${matched.join(', ')}`)
  console.log(`  Guard: ${rule.summary}`)
}
