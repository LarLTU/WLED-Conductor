// One-off dates: skipped nights, extra nights and nights with other times, and the upcoming-nights preview.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_ALERTS, DEFAULT_MQTT, DEFAULT_SCHEDULE, type Group, type Schedule, type Season, type Settings } from '../shared/types.js';
import { groupWindow, upcomingNights } from '../server/schedule.js';
import { exceptions } from '../server/validate.js';

const NY: Settings = { latitude: 40.71, longitude: -74.01, timezone: 'America/New_York', alerts: DEFAULT_ALERTS, mqtt: DEFAULT_MQTT };
const times = (startTime: string, stopTime: string, over: Partial<Schedule> = {}): Schedule => ({ ...DEFAULT_SCHEDULE, mode: 'times', startTime, stopTime, ...over });
type G = Pick<Group, 'schedule' | 'seasons' | 'exceptions'>;
const grp = (over: Partial<G> = {}): G => ({ schedule: times('17:00', '23:00'), seasons: [], ...over });
/** New York wall-clock time in December 2026 (EST, UTC-5). */
const est = (day: number, h: number, m = 0) => new Date(Date.UTC(2026, 11, day, h + 5, m));
const iso = (d: Date | null | undefined) => d?.toISOString() ?? null;

test('a skipped night has no show, and the next show is the one after it', () => {
  const g = grp({ exceptions: [{ date: '2026-12-10', off: true }] });
  assert.equal(groupWindow(g, NY, est(10, 18)).current, null);
  assert.equal(iso(groupWindow(g, NY, est(10, 12)).next?.start), iso(est(11, 17)));
  // The nights around it are untouched.
  assert.equal(iso(groupWindow(g, NY, est(9, 18)).current?.start), iso(est(9, 17)));
  // Even when a whole week is skipped.
  const week = grp({ exceptions: [10, 11, 12, 13, 14, 15, 16].map((d) => ({ date: `2026-12-${d}`, off: true })) });
  assert.equal(iso(groupWindow(week, NY, est(10, 12)).next?.start), iso(est(17, 17)));
});

test('a night with other times replaces the usual show that night', () => {
  const g = grp({ exceptions: [{ date: '2026-12-31', stop: '01:00' }] });
  const w = groupWindow(g, NY, est(31, 23, 30)).current;
  assert.equal(iso(w?.start), iso(est(31, 17)));
  assert.equal(iso(w?.end), iso(new Date(Date.UTC(2027, 0, 1, 6, 0))));
  const early = grp({ exceptions: [{ date: '2026-12-10', start: '19:30' }] });
  assert.equal(groupWindow(early, NY, est(10, 18)).current, null);
  assert.equal(iso(groupWindow(early, NY, est(10, 18)).next?.start), iso(est(10, 19, 30)));
  assert.equal(iso(groupWindow(early, NY, est(10, 18)).next?.end), iso(est(10, 23)));
});

test('an extra night runs on a date the schedule skips, at the usual times unless given', () => {
  // Weekends only: Dec 9 2026 is a Wednesday.
  const weekends = times('17:00', '23:00', { days: [0, 6] });
  assert.equal(groupWindow(grp({ schedule: weekends }), NY, est(9, 18)).current, null);
  const g = grp({ schedule: weekends, exceptions: [{ date: '2026-12-09' }] });
  assert.equal(iso(groupWindow(g, NY, est(9, 18)).current?.start), iso(est(9, 17)));
  assert.equal(iso(groupWindow(g, NY, est(9, 12)).next?.start), iso(est(9, 17)));
  // Outside a date range too, with its own times; and it clears "no show in the next year".
  const ranged = times('17:00', '23:00', { dateFrom: '01-10', dateTo: '01-20' });
  const party = grp({ schedule: ranged, exceptions: [{ date: '2026-12-12', start: '20:00', stop: '02:00' }] });
  const r = groupWindow(party, NY, est(12, 21));
  assert.equal(iso(r.current?.start), iso(est(12, 20)));
  assert.equal(iso(r.current?.end), iso(est(13, 2)));
  // Sunset shows fill in sunset for a missing start.
  const sun: Schedule = { ...DEFAULT_SCHEDULE, mode: 'sun', days: [0], startOffsetMin: 0, stopOffsetMin: 0, sunStop: 'time', stopTime: '22:00' };
  const s = groupWindow(grp({ schedule: sun, exceptions: [{ date: '2026-12-09' }] }), NY, est(9, 12)).next;
  assert.ok(s && Math.abs(s.start.getTime() - Date.UTC(2026, 11, 9, 21, 28)) < 5 * 60_000, iso(s?.start) ?? 'none');
  assert.equal(iso(s?.end), iso(est(9, 22)));
});

test('one-off dates are ignored unless the group runs on a schedule', () => {
  const g = grp({ schedule: { ...times('17:00', '23:00'), mode: 'always' }, exceptions: [{ date: '2026-12-10', off: true }] });
  assert.ok(groupWindow(g, NY, est(10, 18)).current);
  assert.deepEqual(upcomingNights(g, NY, est(10, 12)), []);
});

test('a season with its own times: a skipped or changed night inside it', () => {
  const eve: Season = { id: 'eve', name: 'Christmas Eve', dateFrom: '12-24', dateTo: '12-24', steps: [], schedule: times('17:00', '02:00') };
  const g = grp({ seasons: [eve], exceptions: [{ date: '2026-12-24', stop: '03:00' }, { date: '2026-12-23', off: true }] });
  const w = groupWindow(g, NY, est(24, 23, 30)).current;
  assert.equal(iso(w?.start), iso(est(24, 17)));
  assert.equal(iso(w?.end), iso(est(25, 3)));
  assert.equal(groupWindow(g, NY, est(23, 18)).current, null);
  assert.equal(iso(groupWindow(g, NY, est(25, 18)).current?.end), iso(est(25, 23)));
});

test('the upcoming-nights preview lists each day with its show or why there is none', () => {
  const xmas: Season = { id: 'x', name: 'Christmas', dateFrom: '12-24', dateTo: '12-26', steps: [{ id: 'a', presetId: 1, duration: 60 }] };
  const g = grp({
    schedule: times('17:00', '23:00', { days: [1, 2, 3, 4, 5, 6] }), // no Sundays
    seasons: [xmas],
    exceptions: [{ date: '2026-12-22', off: true }, { date: '2026-12-27', start: '18:00' }],
  });
  const nights = upcomingNights(g, NY, est(19, 20), 10);
  assert.equal(nights.length, 10);
  assert.equal(nights[0].date, '2026-12-19');
  // Tonight's show already started: still listed.
  assert.equal(nights[0].start, iso(est(19, 17)));
  assert.equal(nights[1].reason, 'weekday'); // Sunday the 20th
  assert.equal(nights[3].reason, 'skipped');
  assert.equal(nights[3].exception?.off, true);
  assert.equal(nights[5].stepsSeason, 'Christmas');
  assert.equal(nights[4].stepsSeason, null);
  // Sunday the 27th is an extra night from 18:00.
  assert.equal(nights[8].date, '2026-12-27');
  assert.equal(nights[8].start, iso(est(27, 18)));
  assert.equal(nights[8].reason, undefined);
});

test('one-off dates are validated and sorted', () => {
  assert.deepEqual(exceptions([{ date: '2026-12-31', stop: '1:00' }, { date: '2026-12-24', off: true, start: '17:00' }]), [
    { date: '2026-12-24', off: true },
    { date: '2026-12-31', stop: '01:00' },
  ]);
  assert.deepEqual(exceptions([{ date: '2026-12-31', start: '', stop: null }]), [{ date: '2026-12-31' }]);
  assert.throws(() => exceptions([{ date: '2026-02-30' }]), /date like/);
  assert.throws(() => exceptions([{ date: '12-24' }]), /date like/);
  assert.throws(() => exceptions([{ date: '2026-12-24', stop: '25:00' }]), /stop time/);
  assert.throws(() => exceptions([{ date: '2026-12-24', start: '18:00', stop: '18:00' }]), /same time/);
  assert.throws(() => exceptions([{ date: '2026-12-24' }, { date: '2026-12-24', off: true }]), /twice/);
});

test('a morning show keeps its night when a one-off date only changes its stop', () => {
  const g = grp({ schedule: times('05:00', '08:00'), exceptions: [{ date: '2026-12-10', stop: '09:00' }] });
  const w = groupWindow(g, NY, est(10, 7)).current;
  assert.equal(iso(w?.start), iso(est(10, 5)));
  assert.equal(iso(w?.end), iso(est(10, 9)));
});

test("a start in the small hours of a night that runs past midnight is a late start that night", () => {
  // 17:00 -> 02:00 every night; on the night of the 10th, 01:00 -> 05:00 instead.
  const g = grp({ schedule: times('17:00', '02:00'), exceptions: [{ date: '2026-12-10', start: '01:00', stop: '05:00' }] });
  // The night before is untouched, and the evening of the 10th has no show.
  assert.equal(iso(groupWindow(g, NY, est(10, 1, 30)).current?.end), iso(est(10, 2)));
  assert.equal(groupWindow(g, NY, est(10, 20)).current, null);
  const w = groupWindow(g, NY, est(11, 2)).current;
  assert.equal(iso(w?.start), iso(est(11, 1)));
  assert.equal(iso(w?.end), iso(est(11, 5)));
  const [, tenth, eleventh] = upcomingNights(g, NY, est(9, 12), 3);
  assert.equal(tenth.start, iso(est(11, 1)));
  assert.equal(eleventh.start, iso(est(11, 17)));
  // Only a start: it runs to the usual stop, not for a day and a half.
  const late = grp({ schedule: times('20:00', '02:00'), exceptions: [{ date: '2026-12-10', start: '00:30' }] });
  const l = groupWindow(late, NY, est(11, 1)).current;
  assert.equal(iso(l?.start), iso(est(11, 0, 30)));
  assert.equal(iso(l?.end), iso(est(11, 2)));
  // The same on a sunset -> sunrise show.
  const sun: Schedule = { ...DEFAULT_SCHEDULE, mode: 'sun', startOffsetMin: 0, stopOffsetMin: 0, sunStop: 'sunrise' };
  const s = groupWindow(grp({ schedule: sun, exceptions: [{ date: '2026-12-10', start: '02:00' }] }), NY, est(11, 3)).current;
  assert.equal(iso(s?.start), iso(est(11, 2)));
  assert.ok(s?.end && s.end.getTime() - est(11, 7).getTime() < 3_600_000);
});

test("a night that runs into the next night's show shows it as joined in the preview", () => {
  const g = grp({ exceptions: [{ date: '2026-12-09', start: '20:00', stop: '18:00' }] });
  const [ninth, tenth] = upcomingNights(g, NY, est(9, 12), 2);
  assert.equal(ninth.start, iso(est(9, 20)));
  assert.equal(ninth.end, iso(est(10, 23)));
  assert.equal(tenth.reason, 'joined');
  assert.equal(tenth.start, iso(est(10, 17)));
});

test('a one-off start on a sunset show with a stop time uses that evening\'s stop', () => {
  const sun: Schedule = { ...DEFAULT_SCHEDULE, mode: 'sun', startOffsetMin: 0, stopOffsetMin: -720, sunStop: 'time', stopTime: '22:00' };
  const at10 = groupWindow(grp({ schedule: sun, exceptions: [{ date: '2026-12-10', start: '10:00' }] }), NY, est(10, 9)).next;
  assert.equal(iso(at10?.start), iso(est(10, 10)));
  assert.equal(iso(at10?.end), iso(est(10, 22)));
  const short = groupWindow(grp({ schedule: sun, exceptions: [{ date: '2026-12-10', start: '21:50' }] }), NY, est(10, 9)).next;
  assert.equal(iso(short?.end), iso(est(10, 22)));
  // A stop offset left over from sunrise mode doesn't cancel an extra night.
  const extra = groupWindow(grp({ schedule: { ...sun, days: [0] }, exceptions: [{ date: '2026-12-10' }] }), NY, est(10, 9)).next;
  assert.equal(iso(extra?.end), iso(est(10, 22)));
});

test('long overlapping sunset shows with a one-off date do not recurse forever', () => {
  const sun: Schedule = { ...DEFAULT_SCHEDULE, mode: 'sun', startOffsetMin: -480, stopOffsetMin: 480, sunStop: 'sunrise' };
  const r = groupWindow(grp({ schedule: sun, exceptions: [{ date: '2026-12-09', stop: '23:00' }] }), NY, est(10, 12));
  assert.ok(r.current);
});

test('"no show in the next year" is cleared by a coming one-off night, whatever its wording', () => {
  const sun: Schedule = { ...DEFAULT_SCHEDULE, mode: 'sun', startOffsetMin: 0, stopOffsetMin: 0, sunStop: 'time', stopTime: '16:00' };
  const r = groupWindow(grp({ schedule: sun, exceptions: [{ date: '2026-12-10', stop: '22:00' }] }), NY, est(10, 12));
  assert.ok(r.next);
  assert.equal(r.problem, undefined);
});

test('the next show is found when a one-off night runs into it', () => {
  const g = grp({ exceptions: [{ date: '2026-12-10', start: '20:00', stop: '18:00' }] });
  const r = groupWindow(g, NY, est(11, 10));
  assert.equal(iso(r.current?.end), iso(est(11, 23)));
  assert.equal(iso(r.next?.start), iso(est(12, 17)));
});

test('a season whose own times never apply does not break one-off dates', () => {
  const all: Season = { id: 'a', name: 'December', dateFrom: '12-01', dateTo: '12-31', steps: [], schedule: times('18:00', '23:00') };
  const hidden: Season = { id: 'h', name: 'Eve', dateFrom: '12-24', dateTo: '12-24', steps: [], schedule: times('17:00', '02:00') };
  const g = grp({ seasons: [all, hidden], exceptions: [{ date: '2026-12-10', off: true }] });
  const r = groupWindow(g, NY, est(9, 12));
  assert.match(r.problem ?? '', /Eve: its dates are covered by December/);
  assert.equal(upcomingNights(g, NY, est(9, 12), 3).length, 3);
});

test('one-off times on a sunset show with a stop time', () => {
  // Stop at 16:00: before sunset in December, so normally no show at all.
  const sun: Schedule = { ...DEFAULT_SCHEDULE, mode: 'sun', startOffsetMin: 0, stopOffsetMin: 0, sunStop: 'time', stopTime: '16:00' };
  const late = groupWindow(grp({ schedule: sun, exceptions: [{ date: '2026-12-10', stop: '22:00' }] }), NY, est(10, 12)).next;
  assert.ok(late && Math.abs(late.start.getTime() - Date.UTC(2026, 11, 10, 21, 28)) < 5 * 60_000, iso(late?.start) ?? 'none');
  assert.equal(iso(late?.end), iso(est(10, 22)));
  // A start before the usual stop runs to it; one after it gives no show, and the preview says why.
  const sun20 = { ...sun, stopTime: '20:00' };
  assert.equal(iso(groupWindow(grp({ schedule: sun20, exceptions: [{ date: '2026-12-10', start: '18:00' }] }), NY, est(10, 12)).next?.end), iso(est(10, 20)));
  const after = grp({ schedule: times('17:00', '23:00'), exceptions: [{ date: '2026-12-10', start: '23:30' }] });
  assert.equal(upcomingNights(after, NY, est(10, 12), 1)[0].reason, 'times');
});

test('a missing location is still reported when one-off dates are set', () => {
  const sun: Schedule = { ...DEFAULT_SCHEDULE, mode: 'sun' };
  const r = groupWindow(grp({ schedule: sun, exceptions: [{ date: '2026-12-24', start: '17:00', stop: '23:00' }] }), { ...NY, latitude: null, longitude: null }, est(10, 12));
  assert.match(r.problem ?? '', /location/);
});

test('bad one-off dates in a saved file are dropped on load instead of breaking the schedule', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { Store } = await import('../server/store.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'wledc-'));
  try {
    const group = { id: 'g', name: 'G', controllerIds: [], steps: [], schedule: times('17:00', '23:00'), exceptions: [{ date: '2026-12-10', start: 'soon' }, { date: '2026-02-30' }, { date: '2026-12-11', off: true }, { date: '2026-12-11' }, 'x'] };
    writeFileSync(path.join(dir, 'conductor.json'), JSON.stringify({ groups: [group] }));
    const store = new Store(dir);
    await store.load();
    assert.deepEqual(store.data.groups[0].exceptions, [{ date: '2026-12-11', off: true }]);
    assert.ok(groupWindow(store.data.groups[0], NY, est(10, 18)).current);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a morning one-off start stays on its own day; a small-hours start on a night that ends before midnight has no show', () => {
  const sun: Schedule = { ...DEFAULT_SCHEDULE, mode: 'sun', startOffsetMin: 0, stopOffsetMin: 0, sunStop: 'sunrise' };
  // 07:00 -> 23:00 on the 24th: it runs on from the night before's show (sunrise is after 7), not on the 25th.
  const day = grp({ schedule: sun, exceptions: [{ date: '2026-12-24', start: '07:00', stop: '23:00' }] });
  assert.equal(iso(groupWindow(day, NY, est(24, 12)).current?.end), iso(est(24, 23)));
  assert.equal(upcomingNights(day, NY, est(24, 0), 1)[0].reason, 'joined');
  const g = grp({ exceptions: [{ date: '2026-12-10', start: '00:30' }] });
  assert.equal(upcomingNights(g, NY, est(10, 0), 1)[0].reason, 'times');
  // With its own stop it is a late show that night.
  const late = groupWindow(grp({ exceptions: [{ date: '2026-12-10', start: '00:30', stop: '03:00' }] }), NY, est(11, 1)).current;
  assert.equal(iso(late?.start), iso(est(11, 0, 30)));
});
