// Fixed-time schedules across daylight-saving changes (US Eastern).
process.env.TZ = 'America/New_York';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeWindow } from '../server/schedule.js';

const times = { mode: 'times' as const, startOffsetMin: 0, stopOffsetMin: 0, startTime: '17:00', stopTime: '01:00' };
const settings = { latitude: null, longitude: null };

test('set times follow the wall clock on the day DST starts', () => {
  const r = computeWindow(times, settings, new Date('2026-03-08T16:00:00Z')); // noon EDT
  assert.equal(r.next?.start.toISOString(), '2026-03-08T21:00:00.000Z'); // 17:00 EDT
  assert.equal(r.next?.end?.toISOString(), '2026-03-09T05:00:00.000Z'); // 01:00 EDT
});

test('set times follow the wall clock on the day DST ends', () => {
  const r = computeWindow(times, settings, new Date('2026-11-01T17:00:00Z')); // noon EST
  assert.equal(r.next?.start.toISOString(), '2026-11-01T22:00:00.000Z'); // 17:00 EST
  assert.equal(r.next?.end?.toISOString(), '2026-11-02T06:00:00.000Z'); // 01:00 EST
});
