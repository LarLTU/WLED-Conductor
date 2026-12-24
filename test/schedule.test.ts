import assert from 'node:assert/strict';
import { test } from 'node:test';
import { curfewEnd } from '../shared/curfew.js';
import { DEFAULT_ALERTS, DEFAULT_MQTT, DEFAULT_SCHEDULE, type Schedule, type Settings } from '../shared/types.js';
import { computeWindow, stepAt, stepOffsetMs, sunEventUtc } from '../server/schedule.js';

const HOME: Settings = { latitude: 40.71, longitude: -74.01, timezone: null, alerts: DEFAULT_ALERTS, mqtt: DEFAULT_MQTT };
const sun = (over: Partial<Schedule> = {}): Schedule => ({ ...DEFAULT_SCHEDULE, mode: 'sun', startOffsetMin: -1, stopOffsetMin: -2, startTime: '17:00', stopTime: '23:00', ...over });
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
  const sydney: Settings = { latitude: -33.87, longitude: 151.21, timezone: null, alerts: DEFAULT_ALERTS, mqtt: DEFAULT_MQTT };
  const r = computeWindow(sun({ startOffsetMin: 0, stopOffsetMin: 0 }), sydney, new Date('2026-12-06T12:00:00Z')); // 11 PM AEDT
  assert.ok(r.current, 'should be inside the night window');
  assert.ok(r.current.end! > r.current.start);
  assert.ok(r.current.end!.getTime() - r.current.start.getTime() < 12 * 3600_000);
});

test('curfewEnd: same evening, next morning, or no show when the start is too late', () => {
  const start = new Date('2026-06-21T20:30:00Z');
  assert.equal(curfewEnd(start, [23, 0], 'UTC')?.toISOString(), '2026-06-21T23:00:00.000Z');
  assert.equal(curfewEnd(start, [1, 0], 'UTC')?.toISOString(), '2026-06-22T01:00:00.000Z');
  assert.equal(curfewEnd(start, [20, 0], 'UTC'), null);
});

test('sun mode without location reports a problem', () => {
  const r = computeWindow(sun(), { latitude: null, longitude: null, timezone: null, alerts: DEFAULT_ALERTS, mqtt: DEFAULT_MQTT }, new Date());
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
  const r = computeWindow(sun(), { latitude: 78.2, longitude: 15.6, timezone: null, alerts: DEFAULT_ALERTS, mqtt: DEFAULT_MQTT }, new Date('2026-12-07T12:00:00Z')); // Svalbard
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
  const r = computeWindow({ ...DEFAULT_SCHEDULE, mode: 'times', startOffsetMin: 0, stopOffsetMin: 0, startTime: '17:00', stopTime: '17:00' }, HOME, new Date(2026, 11, 7, 18, 0));
  assert.ok(r.current);
  assert.equal(r.current.start.getTime(), new Date(2026, 11, 7, 17, 0).getTime());
});

test('polar transition day is explained as polar, not as bad offsets', () => {
  const r = computeWindow(sun({ startOffsetMin: 0, stopOffsetMin: 0 }), { latitude: 69.65, longitude: 18.96, timezone: null, alerts: DEFAULT_ALERTS, mqtt: DEFAULT_MQTT }, new Date('2026-11-27T12:00:00Z')); // Tromsø
  assert.equal(r.next, null);
  assert.match(r.problem ?? '', /doesn't set or doesn't rise/);
});

// ---------------------------------------------------------------- curfew, weekdays, date ranges

const NY: Settings = { ...HOME, timezone: 'America/New_York' };
const times = (over: Partial<Schedule> = {}): Schedule => ({ ...sun(), mode: 'times', startTime: '17:00', stopTime: '23:00', ...over });

test('sunset → set time stops at the curfew', () => {
  const r = computeWindow(sun({ sunStop: 'time', stopTime: '23:00' }), NY, new Date('2026-12-07T17:00:00Z'));
  near(r.next!.start, '2026-12-07T21:27:00Z');
  assert.equal(r.next!.end!.toISOString(), '2026-12-08T04:00:00.000Z'); // 23:00 EST
  assert.equal(r.problem, undefined);
});

test('sunset → set time past midnight', () => {
  const r = computeWindow(sun({ sunStop: 'time', stopTime: '00:30' }), NY, new Date('2026-12-07T17:00:00Z'));
  assert.equal(r.next!.end!.toISOString(), '2026-12-08T05:30:00.000Z'); // 00:30 EST
});

test('a curfew before sunset skips those nights and finds the next show later in the year', () => {
  // NYC sunset in late June is about 8:31 PM EDT, so a 20:00 stop gives no show.
  const now = new Date('2026-06-21T16:00:00Z');
  const r = computeWindow(sun({ sunStop: 'time', stopTime: '20:00', startOffsetMin: 0 }), NY, now);
  assert.equal(r.current, null);
  assert.ok(r.next && r.next.start.getTime() - now.getTime() > 30 * 86_400_000, 'next show should be weeks away');
  assert.ok(r.next.end!.getTime() - r.next.start.getTime() < 60 * 60_000);
  assert.equal(r.problem, undefined);
});

test('weekdays: a Friday/Saturday show on a Monday waits for Friday', () => {
  const r = computeWindow(times({ days: [5, 6] }), NY, new Date('2026-12-07T17:00:00Z')); // Monday
  assert.equal(r.next?.start.toISOString(), '2026-12-11T22:00:00.000Z'); // Fri 17:00 EST
});

test('weekdays: a show that started Saturday keeps running past midnight into Sunday', () => {
  const r = computeWindow(times({ days: [6], stopTime: '01:00' }), NY, new Date('2026-12-13T05:30:00Z')); // Sun 00:30 EST
  assert.equal(r.current?.start.toISOString(), '2026-12-12T22:00:00.000Z');
});

test('weekdays apply to sunset shows in the chosen time zone', () => {
  const r = computeWindow(sun({ days: [0] }), NY, new Date('2026-12-07T17:00:00Z')); // Monday
  near(r.next!.start, '2026-12-13T21:28:00Z'); // Sunday's sunset
});

test('a date range across New Year', () => {
  const s = times({ dateFrom: '12-01', dateTo: '01-06' });
  assert.equal(computeWindow(s, NY, new Date('2026-12-31T17:00:00Z')).next?.start.toISOString(), '2026-12-31T22:00:00.000Z');
  assert.equal(computeWindow(s, NY, new Date('2027-01-06T17:00:00Z')).next?.start.toISOString(), '2027-01-06T22:00:00.000Z');
  // After Jan 6 the next show is Dec 1.
  assert.equal(computeWindow(s, NY, new Date('2027-01-07T17:00:00Z')).next?.start.toISOString(), '2027-12-01T22:00:00.000Z');
});

test('a date range within the year', () => {
  const s = sun({ dateFrom: '10-25', dateTo: '10-31' });
  const r = computeWindow(s, NY, new Date('2026-12-07T17:00:00Z'));
  near(r.next!.start, '2027-10-25T22:00:00Z', 15); // around 6:00 PM EDT
});

test('a stop time before noon is the next morning, even on long winter nights', () => {
  const r = computeWindow(sun({ sunStop: 'time', stopTime: '08:45', startOffsetMin: -60 }), NY, new Date('2026-12-07T17:00:00Z'));
  near(r.next!.start, '2026-12-07T20:28:00Z');
  assert.equal(r.next!.end!.toISOString(), '2026-12-08T13:45:00.000Z'); // 08:45 EST
});

test('a stop time in the afternoon never gives a show, and says why', () => {
  const r = computeWindow(sun({ sunStop: 'time', stopTime: '15:00' }), NY, new Date('2026-12-07T17:00:00Z'));
  assert.equal(r.next, null);
  assert.match(r.problem ?? '', /stop time/);
  // With a date range out of season it still blames the stop time, not the sun.
  const r2 = computeWindow(sun({ sunStop: 'time', stopTime: '15:00', dateFrom: '12-01', dateTo: '01-06' }), NY, new Date('2026-07-01T17:00:00Z'));
  assert.match(r2.problem ?? '', /stop time/);
});

test('days and dates that never come give a clear problem', () => {
  const r = computeWindow(times({ dateFrom: '02-29', dateTo: '02-29' }), NY, new Date('2026-12-07T17:00:00Z'));
  assert.equal(r.next, null);
  assert.match(r.problem ?? '', /No show in the next year/);
});

test('the year look-ahead is cached, so the engine stays fast out of season', () => {
  const s = sun({ dateFrom: '12-01', dateTo: '01-06' });
  const now = new Date('2027-01-07T17:00:00Z');
  const first = computeWindow(s, NY, now);
  const t0 = performance.now();
  for (let i = 0; i < 100; i++) computeWindow(s, NY, new Date(now.getTime() + i * 1000));
  const per = (performance.now() - t0) / 100;
  assert.ok(per < 5, `${per.toFixed(2)} ms per call`);
  assert.equal(computeWindow(s, NY, now).next?.start.toISOString(), first.next?.start.toISOString());
});

test('a sunset show starting after midnight never runs until the next evening', () => {
  const r = computeWindow(sun({ sunStop: 'time', stopTime: '23:00', startOffsetMin: 480 }), NY, new Date('2026-12-07T17:00:00Z'));
  assert.equal(r.current, null);
  assert.equal(r.next, null);
  assert.match(r.problem ?? '', /stop time/);
});

test('curfew nights shorter than 15 minutes are skipped', () => {
  const r = computeWindow(sun({ sunStop: 'time', stopTime: '20:00', startOffsetMin: 0 }), NY, new Date('2026-06-21T16:00:00Z'));
  assert.ok(r.next);
  assert.ok(r.next.end!.getTime() - r.next.start.getTime() >= 15 * 60_000);
});

test('the look-ahead cache is not used after the clock is set back', () => {
  const s = times({ dateFrom: '12-01', dateTo: '01-06', startTime: '17:01' });
  assert.equal(computeWindow(s, NY, new Date('2027-01-07T17:00:00Z')).next?.start.toISOString(), '2027-12-01T22:01:00.000Z');
  assert.equal(computeWindow(s, NY, new Date('2026-06-01T17:00:00Z')).next?.start.toISOString(), '2026-12-01T22:01:00.000Z');
});

test('sunset near midnight UTC (the Americas in spring and summer) stays on the right evening', () => {
  const ny = { ...HOME, timezone: 'America/New_York' };
  const plain = { ...DEFAULT_SCHEDULE, mode: 'sun' as const };
  // Before the fix, early May had two sunsets a minute apart, merged into a show that ran through the day.
  for (let day = 1; day <= 31; day++) {
    const noon = new Date(Date.UTC(2027, 4, day, 16)); // noon EDT
    const r = computeWindow(plain, ny, noon);
    assert.equal(r.current, null, `no show at noon on May ${day}`);
    near(r.next!.start, new Date(Date.UTC(2027, 4, day, 23, 59)).toISOString(), 25);
  }
  // …and on August 10th there was no show at all.
  const aug = computeWindow(plain, ny, new Date(Date.UTC(2027, 7, 11, 2))); // 10 PM EDT on Aug 10
  assert.ok(aug.current);
  near(aug.current.start, '2027-08-11T00:04:00Z', 10);
  // Consecutive sunsets are about a day apart all year.
  for (let d = 0; d < 365; d++) {
    const a = sunEventUtc(new Date(Date.UTC(2027, 0, 1 + d)), 40.71, -74.01, false)!;
    const b = sunEventUtc(new Date(Date.UTC(2027, 0, 2 + d)), 40.71, -74.01, false)!;
    const gap = (b.getTime() - a.getTime()) / 3600_000;
    assert.ok(gap > 23.9 && gap < 24.1, `sunset gap ${gap.toFixed(2)} h after day ${d}`);
  }
});
