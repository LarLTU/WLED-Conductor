// Fixed-time schedules across daylight-saving changes (US Eastern).
process.env.TZ = 'America/New_York';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeWindow } from '../server/schedule.js';
import { settingsPatch } from '../server/validate.js';

const times = { mode: 'times' as const, startOffsetMin: 0, stopOffsetMin: 0, startTime: '17:00', stopTime: '01:00' };
const settings = { latitude: null, longitude: null, timezone: null };
const inZone = (timezone: string) => ({ ...settings, timezone });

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

// A zone chosen in Settings, different from the server's (America/New_York here).

test('set times use the chosen zone, not the server zone', () => {
  const r = computeWindow(times, inZone('Europe/Berlin'), new Date('2026-12-07T10:00:00Z'));
  assert.equal(r.next?.start.toISOString(), '2026-12-07T16:00:00.000Z'); // 17:00 CET
  assert.equal(r.next?.end?.toISOString(), '2026-12-08T00:00:00.000Z'); // 01:00 CET
});

test('the chosen zone follows its own DST start', () => {
  const r = computeWindow(times, inZone('Europe/Berlin'), new Date('2026-03-29T10:00:00Z'));
  assert.equal(r.next?.start.toISOString(), '2026-03-29T15:00:00.000Z'); // 17:00 CEST
  assert.equal(r.next?.end?.toISOString(), '2026-03-29T23:00:00.000Z'); // 01:00 CEST
});

test('the chosen zone follows its own DST end', () => {
  const r = computeWindow(times, inZone('Europe/Berlin'), new Date('2026-10-25T10:00:00Z'));
  assert.equal(r.next?.start.toISOString(), '2026-10-25T16:00:00.000Z'); // 17:00 CET
  assert.equal(r.next?.end?.toISOString(), '2026-10-26T00:00:00.000Z'); // 01:00 CET
});

test('a zone far ahead of UTC uses its own calendar day', () => {
  // 20:00 UTC on Dec 7 is already 09:00 on Dec 8 in Auckland.
  const r = computeWindow(times, inZone('Pacific/Auckland'), new Date('2026-12-07T20:00:00Z'));
  assert.equal(r.next?.start.toISOString(), '2026-12-08T04:00:00.000Z'); // 17:00 NZDT on Dec 8
});

test('a start time skipped by DST moves forward an hour', () => {
  const r = computeWindow({ ...times, startTime: '02:30', stopTime: '05:00' }, inZone('America/Chicago'), new Date('2026-03-08T06:00:00Z'));
  assert.equal(r.next?.start.toISOString(), '2026-03-08T08:30:00.000Z'); // 03:30 CDT
});

test('a start time that happens twice uses the first', () => {
  const r = computeWindow({ ...times, startTime: '01:30', stopTime: '05:00' }, inZone('America/Chicago'), new Date('2026-11-01T05:00:00Z'));
  assert.equal(r.next?.start.toISOString(), '2026-11-01T06:30:00.000Z'); // 01:30 CDT
});

test('settings accept known zones and reject unknown ones', () => {
  assert.equal(settingsPatch({ timezone: 'europe/berlin' }).timezone, 'Europe/Berlin');
  assert.equal(settingsPatch({ timezone: '' }).timezone, null);
  assert.equal(settingsPatch({ timezone: null }).timezone, null);
  assert.throws(() => settingsPatch({ timezone: 'Mars/Olympus_Mons' }), /Unknown time zone/);
  assert.throws(() => settingsPatch({ timezone: 5 }), /Unknown time zone/);
});
