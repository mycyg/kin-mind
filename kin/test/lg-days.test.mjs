import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const entry = fileURLToPath(new URL('../src/client/lg/views/almanac/days/entries.ts', import.meta.url))
const bundle = await build({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'browser', write: false, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' } })
const { editOf } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

// These instants require UTC-08 in December, independent of Vancouver's tzdata version.
const tz = 'America/Los_Angeles', day = '2026-12-30'
const reminder = (until, more) => ({ day, hour: 10, last: day, item: { id: 'reminder:r', kind: 'reminder', reminderId: 'r', title: '看展', at: '2026-12-30T18:00:00.000Z', until, remindBeforeMinutes: 30, ...more } })
const asked = (entry, edit) => editOf(entry, edit, tz).change

test('what was not changed is not sent', () => {
  const change = asked(reminder('2026-12-30T21:00:00.000Z'), { title: '看画展', day, hour: 10 })
  assert.deepEqual(change, { kind: 'edit', entryKind: 'reminder', id: 'r', date: day, at: '2026-12-30T18:00:00.000Z', title: '看画展' })
})

test('what is moved keeps its length', () => {
  const evening = reminder('2026-12-30T21:00:00.000Z'), days = { ...reminder('2027-01-02'), last: '2027-01-02' }
  assert.equal(asked(evening, { hour: 12.5 }).until, '2026-12-30T23:30:00.000Z')
  assert.equal(asked(evening, { day: '2026-12-31' }).until, '2026-12-31T21:00:00.000Z')
  assert.equal(asked(days, { day: '2026-12-31' }).until, '2027-01-03')
  assert.equal(asked(days, { hour: 12 }).until, undefined)
  assert.equal(asked(reminder(undefined), { hour: 12 }).until, undefined)
})

test('an end chosen by hand is sent as it is, also none', () => {
  const evening = reminder('2026-12-30T21:00:00.000Z')
  assert.equal(asked(evening, { day, last: '2027-01-01' }).until, '2027-01-01')
  assert.equal(asked({ ...reminder('2027-01-02'), last: '2027-01-02' }, { day, last: null }).until, null)
  assert.equal(asked({ ...evening, hour: 12 }, { hour: 10, until: evening.item.until }).until, evening.item.until)
})
