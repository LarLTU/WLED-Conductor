// Seasonal shows: date ranges and validation.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasAnySteps, inYearlyRange, seasonAt, stepsOf } from '../shared/seasons.js';
import type { Season } from '../shared/types.js';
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
