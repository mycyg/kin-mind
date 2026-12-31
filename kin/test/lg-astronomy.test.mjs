import assert from 'node:assert/strict'
import test from 'node:test'
import { computeAstronomy, localDayBounds } from '../src/client/lg/engine/astronomy.ts'

test('solar events stay on the local date across both clock changes', () => {
  const zone = 'America/New_York'
  for (const [month, day, start, hours] of [[3, 10, 5, 23], [11, 3, 4, 25]]) {
    const midnight = Date.UTC(2024, month - 1, day, start)
    const next = midnight + hours * 3600000
    const instant = next - 1
    const bounds = localDayBounds(instant, zone)
    assert.deepEqual([bounds.startMs, bounds.endMs], [midnight, next])
    const sky = computeAstronomy(40.71, -74.01, zone, instant)
    assert.deepEqual(sky.localDate, [2024, month, day])
    const events = [midnight, sky.civilDawnMs, sky.sunriseMs, sky.solarNoonMs, sky.sunsetMs, sky.civilDuskMs, next]
    for (let i = 1; i < events.length; i++) assert.ok(events[i] > events[i - 1])
  }
})

test('continuous daylight and polar night have no invented sunrise or sunset', () => {
  for (const [lat, state, minutes] of [[85, 'polar_day', 1440], [-85, 'polar_night', 0]]) {
    const sky = computeAstronomy(lat, 0, 'UTC', Date.UTC(2026, 5, 21, 12))
    assert.deepEqual([sky.polarState, sky.daylightMinutes, sky.sunriseMs, sky.sunsetMs], [state, minutes, null, null])
  }
})
