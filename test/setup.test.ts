// The setup checklist: what a group needs before it can run, and which imported groups count as set up.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readyToRun, usesSun } from '../shared/setup.js';
import { DEFAULT_SCHEDULE, type Schedule, type Season } from '../shared/types.js';
import { parseSetup } from '../server/setup.js';

const at = (mode: Schedule['mode']): Schedule => ({ ...DEFAULT_SCHEDULE, mode });
const eve = (schedule: Schedule | null): Season => ({ id: 'e', name: 'Eve', dateFrom: '12-24', dateTo: '12-24', steps: [], schedule });

test('a location is needed for sunset, also in a season, but only when the group runs on a schedule', () => {
  assert.equal(usesSun({ schedule: at('sun'), seasons: [] }), true);
  assert.equal(usesSun({ schedule: at('times'), seasons: [eve(null)] }), false);
  assert.equal(usesSun({ schedule: at('times'), seasons: [eve(at('sun'))] }), true);
  // A group that runs by hand or always doesn't use its seasons' times.
  assert.equal(usesSun({ schedule: at('manual'), seasons: [eve(at('sun'))] }), false);
  assert.equal(usesSun({ schedule: at('always'), seasons: [eve(at('sun'))] }), false);
});

test('ready to run: controllers, steps, and a location when the sun is used (0, 0 is one)', () => {
  const g = { controllerIds: ['a'], steps: [{ id: 's', presetId: 1, duration: 60 }], schedule: at('sun'), seasons: [] };
  assert.equal(readyToRun(g, { latitude: null, longitude: null }), false);
  assert.equal(readyToRun(g, { latitude: 0, longitude: 0 }), true);
  assert.equal(readyToRun({ ...g, controllerIds: [] }, { latitude: 0, longitude: 0 }), false);
  assert.equal(readyToRun({ ...g, steps: [] }, { latitude: 0, longitude: 0 }), false);
});

test('import: a file that says whether a group is set up is believed; in an older one, a group with steps is', () => {
  const steps = [{ id: 's', presetId: 1, duration: 60 }];
  const group = (id: string, over: object) => ({ id, name: id, ...over });
  const file = {
    app: 'wled-conductor',
    format: 1,
    controllers: [],
    groups: [group('old', { steps }), group('old-empty', {}), group('unfinished', { steps, setupDone: false }), group('hidden', { setupDone: true })],
    settings: {},
  };
  assert.deepEqual(
    parseSetup(JSON.stringify(file)).groups.map((g) => [g.id, g.setupDone]),
    [
      ['old', true],
      ['old-empty', false],
      ['unfinished', false],
      ['hidden', true],
    ],
  );
});
