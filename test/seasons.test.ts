// Seasonal shows: date ranges and validation.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasAnySteps, inYearlyRange, seasonAt, stepsOf } from '../shared/seasons.js';
import { DEFAULT_ALERTS, DEFAULT_MQTT, DEFAULT_SCHEDULE, type Group, type Schedule, type Season, type Settings } from '../shared/types.js';
import { groupWindow } from '../server/schedule.js';
import { parseSetup } from '../server/setup.js';
import { seasons } from '../server/validate.js';

const step = { id: 'a', presetId: 1, duration: 60 };
const season = (over: Partial<Season>): Season => ({ id: 's', name: 'S', dateFrom: '12-01', dateTo: '12-31', steps: [step], ...over });

test('yearly ranges include both ends and can wrap past New Year', () => {
  assert.ok(inYearlyRange('10-01', '10-31', 10, 1));
  assert.ok(inYearlyRange('10-01', '10-31', 10, 31));
  assert.ok(!inYearlyRange('10-01', '10-31', 11, 1));
  assert.ok(inYearlyRange('12-26', '01-06', 12, 31));
  assert.ok(inYearlyRange('12-26', '01-06', 1, 3));
  assert.ok(!inYearlyRange('12-26', '01-06', 1, 7));
  assert.ok(inYearlyRange('02-29', '02-29', 2, 29));
});

test('the season is picked by the date in the app time zone', () => {
  const g = { steps: [step], seasons: [season({ id: 'ny', dateFrom: '01-01', dateTo: '01-01' })] };
  // 2027-01-01 03:00 UTC is still December 31st in New York.
  const at = new Date(Date.UTC(2027, 0, 1, 3, 0));
  assert.equal(seasonAt(g, at, 'UTC')?.id, 'ny');
  assert.equal(seasonAt(g, at, 'America/New_York'), null);
});

test('stepsOf and hasAnySteps', () => {
  const xmasSteps = [{ id: 'x', presetId: 9, duration: 5 }];
  const g = { steps: [], seasons: [season({ id: 'x', steps: xmasSteps })] };
  assert.equal(stepsOf(g, 'x'), xmasSteps);
  assert.deepEqual(stepsOf(g, null), []);
  assert.deepEqual(stepsOf(g, 'gone'), []);
  assert.ok(hasAnySteps(g));
  assert.ok(!hasAnySteps({ steps: [], seasons: [season({ steps: [] })] }));
});

test('season validation', () => {
  const [s] = seasons([{ name: ' Halloween ', dateFrom: '10-1', dateTo: '10-31', steps: [{ presetId: 4, duration: 30 }] }]);
  assert.equal(s.name, 'Halloween');
  assert.equal(s.dateFrom, '10-01');
  assert.match(s.id, /^[0-9a-f-]{36}$/);
  assert.equal(s.steps.length, 1);
  assert.deepEqual(seasons([{ id: 'w', name: 'Winter', dateFrom: '12-26', dateTo: '01-06' }])[0].steps, []);
  assert.throws(() => seasons([{ name: 'X', dateFrom: '10-01' }]), /X: set both dates/);
  assert.throws(() => seasons([{ name: 'X', dateFrom: '02-30', dateTo: '03-01' }]), /X start date must be a month and day/);
  assert.throws(() => seasons([{ name: 'X', dateFrom: '01-01', dateTo: '01-02', steps: [{ presetId: 999, duration: 1 }] }]), /X: Step 1 preset/);
  assert.throws(() => seasons([{ name: '', dateFrom: '01-01', dateTo: '01-02' }]), /Season name is required/);
  assert.throws(() => seasons([{ id: 'a', name: 'A', dateFrom: '01-01', dateTo: '01-02' }, { id: 'a', name: 'B', dateFrom: '01-01', dateTo: '01-02' }]), /same id/);
  assert.throws(() => seasons('x'), /must be a list/);
});

test('seasons survive an export and import', () => {
  const file = {
    controllers: [{ id: 'c1', name: 'Tree', host: '10.0.0.2' }],
    groups: [{ id: 'g1', name: 'Front', controllerIds: ['c1'], steps: [], seasons: [{ id: 'h', name: 'Halloween', dateFrom: '10-01', dateTo: '10-31', steps: [{ id: 'p', presetId: 5, duration: 20 }] }] }],
  };
  const out = parseSetup(JSON.stringify(file));
  assert.equal(out.groups[0].seasons[0].name, 'Halloween');
  assert.equal(out.groups[0].seasons[0].steps[0].presetId, 5);
  const none = parseSetup(JSON.stringify({ ...file, groups: [{ id: 'g1', name: 'Front' }] }));
  assert.deepEqual(none.groups[0].seasons, []);
});

test('import: a controller in two groups stays in the first; ids like "constructor" are refused', () => {
  const file = {
    controllers: [{ id: 'c1', name: 'Tree', host: '10.0.0.2' }],
    groups: [
      { id: 'g1', name: 'A', controllerIds: ['c1'] },
      { id: 'g2', name: 'B', controllerIds: ['c1'] },
    ],
  };
  const out = parseSetup(JSON.stringify(file));
  assert.deepEqual(out.groups[0].controllerIds, ['c1']);
  assert.deepEqual(out.groups[1].controllerIds, []);
  assert.throws(() => parseSetup(JSON.stringify({ ...file, groups: [{ id: 'constructor', name: 'X' }] })), /no valid id/);
  assert.throws(() => parseSetup(JSON.stringify({ ...file, controllers: [{ id: 'toString', name: 'X', host: '10.0.0.3' }] })), /no valid id/);
});

// ---------------------------------------------------------------- season show times

const NY: Settings = { latitude: 40.71, longitude: -74.01, timezone: 'America/New_York', alerts: DEFAULT_ALERTS, mqtt: DEFAULT_MQTT };
const times = (startTime: string, stopTime: string, over: Partial<Schedule> = {}): Schedule => ({ ...DEFAULT_SCHEDULE, mode: 'times', startTime, stopTime, ...over });
const grp = (over: Partial<Group> = {}): Pick<Group, 'schedule' | 'seasons'> => ({ schedule: times('17:00', '23:00'), seasons: [], ...over });
/** An instant given as New York wall-clock time in December 2026 (EST, UTC-5). */
const est = (day: number, h: number, m = 0) => new Date(Date.UTC(2026, 11, day, h + 5, m));

test('a season with its own show times runs at those times on its dates only', () => {
  const g = grp({ seasons: [season({ id: 'eve', name: 'Christmas Eve', dateFrom: '12-24', dateTo: '12-24', steps: [], schedule: times('17:00', '02:00') })] });
  // Christmas Eve, 23:30: the usual show would have ended at 23:00.
  const eve = groupWindow(g, NY, est(24, 23, 30));
  assert.equal(eve.current?.start.toISOString(), est(24, 17).toISOString());
  assert.equal(eve.current?.end?.toISOString(), est(25, 2).toISOString());
  assert.equal(eve.problem, undefined);
  // The night before: the usual times.
  assert.equal(groupWindow(g, NY, est(23, 23, 30)).current, null);
  assert.equal(groupWindow(g, NY, est(23, 12)).next?.end?.toISOString(), est(23, 23).toISOString());
  // Christmas Day is back to the usual times.
  const day = groupWindow(g, NY, est(25, 12));
  assert.equal(day.next?.start.toISOString(), est(25, 17).toISOString());
  assert.equal(day.next?.end?.toISOString(), est(25, 23).toISOString());
  // Seen from the 23rd at noon, the next show is that evening's.
  assert.equal(groupWindow(g, NY, est(22, 23, 30)).next?.start.toISOString(), est(23, 17).toISOString());
});

test('a season without its own times, or a group that is not on a schedule, uses the usual windows', () => {
  const plain = grp({ seasons: [season({ dateFrom: '12-24', dateTo: '12-24' })] });
  assert.equal(groupWindow(plain, NY, est(24, 23, 30)).current, null);
  const manual = grp({ schedule: { ...DEFAULT_SCHEDULE, mode: 'manual' }, seasons: [season({ dateFrom: '12-24', dateTo: '12-24', schedule: times('17:00', '02:00') })] });
  assert.deepEqual(groupWindow(manual, NY, est(24, 20)), { current: null, next: null });
});

test('season show times: weekdays, the first season wins, and overlapping windows join', () => {
  // Fridays and Saturdays in December run later; the 26th of December 2026 is a Saturday.
  const g = grp({ seasons: [season({ id: 'wk', dateFrom: '12-01', dateTo: '12-31', steps: [], schedule: times('17:00', '01:00', { days: [5, 6] }) })] });
  assert.ok(groupWindow(g, NY, est(26, 23, 30)).current);
  assert.equal(groupWindow(g, NY, est(24, 23, 30)).current, null, 'Thursday: no show at all (the season decides December)');

  // Steps from one season, times from another: an earlier season with only steps doesn't hide a later one's times.
  const mixed = grp({ seasons: [season({ id: 'a' }), season({ id: 'b', name: 'Late', steps: [], schedule: times('17:00', '02:00') })] });
  const r = groupWindow(mixed, NY, est(24, 23, 30));
  assert.ok(r.current);
  assert.equal(r.problem, undefined);
  assert.equal(seasonAt(mixed, est(24, 20), 'America/New_York')?.id, 'a', 'the steps season is the one shown');

  // An earlier season with times covering all of a later one's dates hides it: say so.
  const hidden = grp({ seasons: [season({ id: 'a', schedule: times('18:00', '22:00') }), season({ id: 'b', name: 'Late', dateFrom: '12-24', dateTo: '12-24', schedule: times('17:00', '02:00') })] });
  const h = groupWindow(hidden, NY, est(24, 23, 30));
  assert.equal(h.current, null);
  assert.match(h.problem ?? '', /^Late: its dates are covered by S, higher in the list, so its own show times never apply/);

  // The everyday show on the 23rd runs until 08:00; the season's 24th starts at 06:00: one window.
  const joined = grp({ schedule: times('17:00', '08:00'), seasons: [season({ dateFrom: '12-24', dateTo: '12-24', schedule: times('06:00', '23:00') })] });
  const j = groupWindow(joined, NY, est(24, 7));
  assert.equal(j.current?.start.toISOString(), est(23, 17).toISOString());
  assert.equal(j.current?.end?.toISOString(), est(24, 23).toISOString());
});

test('a problem with a season\'s show times is named after the season', () => {
  const g = grp({ seasons: [season({ name: 'Eve', schedule: { ...DEFAULT_SCHEDULE, mode: 'sun' } })] });
  const r = groupWindow(g, { ...NY, latitude: null, longitude: null }, est(10, 12));
  assert.match(r.problem ?? '', /^Eve: Set your location/);
  // The usual show still runs outside the season: next on January 1st.
  assert.equal(r.next?.start.toISOString(), '2027-01-01T22:00:00.000Z');
});

test('a season with only show times still counts; its steps are the everyday ones', () => {
  const s = season({ id: 'eve', steps: [], schedule: times('17:00', '02:00') });
  const g = { steps: [step], seasons: [s] };
  assert.equal(seasonAt(g, est(5, 20), 'America/New_York')?.id, 'eve');
  assert.deepEqual(stepsOf(g, 'eve'), [step]);
});

test('season show times validation', () => {
  const [s] = seasons([{ name: 'Eve', dateFrom: '12-24', dateTo: '12-24', schedule: { mode: 'times', startTime: '17:00', stopTime: '2:00', dateFrom: '01-01', dateTo: '02-01' } }]);
  assert.equal(s.schedule?.stopTime, '02:00');
  assert.equal(s.schedule?.dateFrom, null, 'the season decides the dates');
  assert.equal(seasons([{ name: 'X', dateFrom: '12-24', dateTo: '12-24' }])[0].schedule, null);
  assert.throws(() => seasons([{ name: 'X', dateFrom: '12-24', dateTo: '12-24', schedule: { mode: 'always' } }]), /X: a season's own show times must be sunset or set times/);
  assert.throws(() => seasons([{ name: 'X', dateFrom: '12-24', dateTo: '12-24', schedule: { mode: 'times', startTime: '25:00' } }]), /X show times: Start time must look like/);
});

// ---------------------------------------------------------------- review follow-ups

test('a joined show keeps its start after the part it began with ends, and the next show is not skipped', () => {
  const g = grp({ schedule: times('17:00', '08:00'), seasons: [season({ dateFrom: '12-24', dateTo: '12-25', schedule: times('06:00', '23:00') })] });
  // 09:00 on the 24th: the everyday part ended at 08:00, the season part runs on; one show since 17:00 on the 23rd.
  const later = groupWindow(g, NY, est(24, 9));
  assert.equal(later.current?.start.toISOString(), est(23, 17).toISOString());
  assert.equal(later.current?.end?.toISOString(), est(24, 23).toISOString());
  // Seen from 05:00 on the 24th, the next show is the season's on the 25th, not the everyday one on the 26th.
  assert.equal(groupWindow(g, NY, est(24, 5)).next?.start.toISOString(), est(25, 6).toISOString());
});

test('a season with sunset times far north in midsummer is not reported as a problem', () => {
  const tromso: Settings = { latitude: 69.65, longitude: 18.96, timezone: 'Europe/Oslo', alerts: DEFAULT_ALERTS, mqtt: DEFAULT_MQTT };
  const g = grp({ seasons: [season({ name: 'Halloween', dateFrom: '10-01', dateTo: '10-31', steps: [], schedule: { ...DEFAULT_SCHEDULE, mode: 'sun' } })] });
  const r = groupWindow(g, tromso, new Date(Date.UTC(2026, 5, 21, 10)));
  assert.equal(r.problem, undefined);
  assert.ok(r.next);
});

test('a season with only show times keeps the steps of a later season; on a group run by hand it does not count', () => {
  const xmasSteps = [{ id: 'x', presetId: 9, duration: 5 }];
  const g = {
    steps: [step],
    schedule: { ...DEFAULT_SCHEDULE, mode: 'manual' as const },
    seasons: [season({ id: 'eve', dateFrom: '12-24', dateTo: '12-24', steps: [], schedule: times('17:00', '02:00') }), season({ id: 'xmas', steps: xmasSteps })],
  };
  assert.equal(seasonAt(g, est(24, 20), 'America/New_York')?.id, 'xmas');
  const scheduled = { ...g, schedule: times('17:00', '23:00') };
  assert.equal(seasonAt(scheduled, est(24, 20), 'America/New_York')?.id, 'xmas', "Christmas's steps play on Christmas Eve");
  assert.equal(groupWindow(scheduled, NY, est(24, 23, 30)).current?.end?.toISOString(), est(25, 2).toISOString(), "at Christmas Eve's times");
  // Without a steps season covering the date, the times-only season is the one shown.
  assert.equal(seasonAt({ ...scheduled, seasons: [scheduled.seasons[0]] }, est(24, 20), 'America/New_York')?.id, 'eve');
});

test('while a joined show runs, the next show is found from where it ends', () => {
  // Everyday 18:00-02:00; from Dec 24 a season runs 01:00-05:00 on Mondays and Thursdays only (Dec 24, 2026 is a Thursday).
  const g = grp({ schedule: times('18:00', '02:00'), seasons: [season({ name: 'Holidays', dateFrom: '12-24', dateTo: '01-02', steps: [], schedule: times('01:00', '05:00', { days: [1, 4] }) })] });
  // Wednesday Dec 23, 20:00: tonight's show runs into Thursday's season show until 05:00.
  const r = groupWindow(g, NY, est(23, 20));
  assert.equal(r.current?.start.toISOString(), est(23, 18).toISOString());
  assert.equal(r.current?.end?.toISOString(), est(24, 5).toISOString());
  // Next: Monday Dec 28 at 01:00, not the everyday show after the season.
  assert.equal(r.next?.start.toISOString(), est(28, 1).toISOString());
});
