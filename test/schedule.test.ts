import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Schedule, Settings } from '../shared/types.js';
import { computeWindow, stepAt, stepOffsetMs, sunEventUtc } from '../server/schedule.js';

const HOME: Settings = { latitude: 40.71, longitude: -74.01, timezone: null };
const sun = (over: Partial<Schedule> = {}): Schedule => ({ mode: 'sun', startOffsetMin: -1, stopOffsetMin: -2, startTime: '17:00', stopTime: '23:00', ...over });
const near = (a: Date, iso: string, minutes = 3) => assert.ok(Math.abs(a.getTime() - Date.parse(iso)) < minutes * 60_000, `${a.toISOString()} not within ${minutes}m of ${iso}`);

test('sunset/sunrise for New York City in December', () => {
  // Published values for New York City on 2026-12-06: sunset ~4:28 PM EST, sunrise ~7:06 AM EST.
  near(sunEventUtc(new Date(Date.UTC(2026, 11, 6)), 40.71, -74.01, false)!, '2026-12-06T21:28:00Z');
  near(sunEventUtc(new Date(Date.UTC(2026, 11, 7)), 40.71, -74.01, true)!, '2026-12-07T12:06:00Z');
});

test('evening: show is running, ends at sunrise minus offset', () => {
  const r = computeWindow(sun(), HOME, new Date('2026-12-07T01:00:00Z')); // 8 PM EST
  assert.ok(r.current);
  near(r.current.start, '2026-12-06T21:27:00Z');
  near(r.current.end!, '2026-12-07T12:04:00Z');
});

test('after midnight still inside the previous evening show', () => {
  const r = computeWindow(sun(), HOME, new Date('2026-12-07T08:00:00Z')); // 3 AM EST
  assert.ok(r.current);
  near(r.current.start, '2026-12-06T21:27:00Z');
});

test('daytime: no show, next one tonight', () => {
  const r = computeWindow(sun(), HOME, new Date('2026-12-07T17:00:00Z')); // noon EST
  assert.equal(r.current, null);
  assert.ok(r.next);
  near(r.next.start, '2026-12-07T21:27:00Z');
});

test('far-east longitude still pairs each sunset with the next sunrise', () => {
  const sydney: Settings = { latitude: -33.87, longitude: 151.21, timezone: null };
  const r = computeWindow(sun({ startOffsetMin: 0, stopOffsetMin: 0 }), sydney, new Date('2026-12-06T12:00:00Z')); // 11 PM AEDT
  assert.ok(r.current, 'should be inside the night window');
  assert.ok(r.current.end! > r.current.start);
  assert.ok(r.current.end!.getTime() - r.current.start.getTime() < 12 * 3600_000);
});

test('sun mode without location reports a problem', () => {
  const r = computeWindow(sun(), { latitude: null, longitude: null, timezone: null }, new Date());
  assert.equal(r.current, null);
  assert.match(r.problem ?? '', /location/i);
});

test('fixed times that cross midnight', () => {
  const s = sun({ mode: 'times', startTime: '22:00', stopTime: '02:00' });
  const at = (h: number, m = 0) => new Date(2026, 11, 6, h, m);
  assert.ok(computeWindow(s, HOME, at(23)).current);
  assert.ok(computeWindow(s, HOME, at(1, 30)).current);
  assert.equal(computeWindow(s, HOME, at(3)).current, null);
  assert.equal(computeWindow(s, HOME, at(21, 59)).current, null);
  assert.equal(computeWindow(s, HOME, at(3)).next?.start.getHours(), 22);
});

test('manual and always modes', () => {
  assert.equal(computeWindow(sun({ mode: 'manual' }), HOME, new Date()).current, null);
  const a = computeWindow(sun({ mode: 'always' }), HOME, new Date());
  assert.ok(a.current);
  assert.equal(a.current.end, null);
});

test('stepAt walks through the show and loops', () => {
  const durs = [90, 30, 90, 60, 90, 30, 60]; // the Christmas Show playlist
  const t0 = new Date('2026-12-06T21:27:00Z');
  const at = (s: number) => stepAt(durs, t0, new Date(t0.getTime() + s * 1000))!;
  assert.equal(at(0).index, 0);
  assert.equal(at(89).index, 0);
  assert.equal(at(90).index, 1);
  assert.equal(at(120).index, 2);
  assert.equal(at(449).index, 6);
  const loop = at(450);
  assert.equal(loop.index, 0);
  assert.equal(loop.cycle, 1);
  assert.equal(at(95).stepEnd.getTime() - t0.getTime(), 120_000);
  assert.equal(stepAt([], t0, t0), null);
  assert.equal(stepOffsetMs(durs, 3), 210_000);
});

test('polar night explains why there is no sunset → sunrise show', () => {
  const r = computeWindow(sun(), { latitude: 78.2, longitude: 15.6, timezone: null }, new Date('2026-12-07T12:00:00Z')); // Svalbard
  assert.equal(r.current, null);
  assert.equal(r.next, null);
  assert.match(r.problem ?? '', /doesn't set or doesn't rise/);
});

test('overlapping nights merge into one window whose start stays put from day to day', () => {
  // Sunset to sunrise +12 h overlaps the next night in December.
  const s = sun({ startOffsetMin: 0, stopOffsetMin: 720 });
  const before = computeWindow(s, HOME, new Date('2026-12-06T23:30:00Z'));
  const after = computeWindow(s, HOME, new Date('2026-12-07T00:30:00Z')); // across midnight UTC
  assert.ok(before.current && after.current);
  assert.equal(before.current.start.getTime(), after.current.start.getTime());
});

test('fixed times with the same start and stop give one window per day', () => {
  const r = computeWindow({ mode: 'times', startOffsetMin: 0, stopOffsetMin: 0, startTime: '17:00', stopTime: '17:00' }, HOME, new Date(2026, 11, 7, 18, 0));
  assert.ok(r.current);
  assert.equal(r.current.start.getTime(), new Date(2026, 11, 7, 17, 0).getTime());
});

test('polar transition day is explained as polar, not as bad offsets', () => {
  const r = computeWindow(sun({ startOffsetMin: 0, stopOffsetMin: 0 }), { latitude: 69.65, longitude: 18.96, timezone: null }, new Date('2026-11-27T12:00:00Z')); // Tromsø
  assert.equal(r.next, null);
  assert.match(r.problem ?? '', /doesn't set or doesn't rise/);
});
