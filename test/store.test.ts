// Saved-setup durability: recovery from the backup copy, and the activity log file.

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { EventLog } from '../server/log.js';
import { Store } from '../server/store.js';

let dir: string;
beforeEach(() => (dir = mkdtempSync(path.join(tmpdir(), 'wledc-store-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function saved(): Promise<Store> {
  const s = new Store(dir);
  await s.load();
  s.update((d) => d.controllers.push({ id: 'c1', name: 'Tree', host: '10.0.0.2', addedAt: '' }));
  await s.flush();
  return s;
}

test('an unreadable conductor.json is restored from the backup, and stays restored after another restart', async () => {
  await saved();
  writeFileSync(path.join(dir, 'conductor.json'), '{"version":1,"contr'); // torn write
  const s1 = new Store(dir);
  await s1.load();
  assert.equal(s1.data.controllers.length, 1);
  assert.match(s1.loadProblem ?? '', /backup copy/);
  const s2 = new Store(dir); // restart with no edits in between
  await s2.load();
  assert.equal(s2.data.controllers.length, 1);
  assert.equal(s2.loadProblem, null);
});

test('a missing conductor.json is restored from the backup', async () => {
  await saved();
  rmSync(path.join(dir, 'conductor.json'));
  const s = new Store(dir);
  await s.load();
  assert.equal(s.data.controllers.length, 1);
  assert.match(s.loadProblem ?? '', /missing/);
});

test('a first run with no files starts empty without a warning', async () => {
  const s = new Store(dir);
  await s.load();
  assert.equal(s.data.controllers.length, 0);
  assert.equal(s.loadProblem, null);
});

test('the activity log survives a restart and folds repeated lines', async () => {
  const file = path.join(dir, 'activity.jsonl');
  const log = new EventLog(file);
  log.info('show ON');
  log.warn('Garage: could not send');
  log.warn('Garage: could not send');
  await log.flush();
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 3);
  const again = new EventLog(file);
  await again.load();
  assert.deepEqual(
    again.entries.map((e) => [e.msg, e.count ?? 1]),
    [
      ['show ON', 1],
      ['Garage: could not send', 2],
    ],
  );
});

test('a setup saved by an older version loads with the new fields filled in', async () => {
  writeFileSync(
    path.join(dir, 'conductor.json'),
    JSON.stringify({
      version: 1,
      controllers: [],
      groups: [{ id: 'g', name: 'Yard', controllerIds: [], steps: [], schedule: { mode: 'times', startOffsetMin: 0, stopOffsetMin: 0, startTime: '17:00', stopTime: '23:00' } }],
      settings: { latitude: 1, longitude: 2 },
      runtime: {},
    }),
  );
  const s = new Store(dir);
  await s.load();
  const sch = s.data.groups[0].schedule;
  assert.equal(sch.startTime, '17:00');
  assert.equal(sch.sunStop, 'sunrise');
  assert.deepEqual(sch.days, [0, 1, 2, 3, 4, 5, 6]);
  assert.equal(sch.dateFrom, null);
  assert.equal(s.data.settings.latitude, 1);
  assert.equal(s.data.settings.timezone, null);
  assert.deepEqual(s.data.settings.alerts, { url: null, format: 'ntfy', chatId: '', afterMinutes: 5, summary: false });
  assert.deepEqual(s.data.history, []);
});
