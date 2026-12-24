// Saved-setup durability: recovery from the backup copy, and the activity log file.

import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

test('problems are kept after a busy show has pushed them out of the activity log, also over a restart', async () => {
  const file = path.join(dir, 'activity.jsonl');
  const log = new EventLog(file);
  // The old problem is in the previous file, after a rotation.
  writeFileSync(path.join(dir, 'activity.1.jsonl'), JSON.stringify({ at: '2026-12-01T20:00:00.000Z', level: 'error', msg: 'Tree: offline' }) + '\n{"at":"2026-12-01T2'); // and a torn last line
  log.warn('Garage: could not send');
  log.warn('Garage: could not send');
  for (let i = 0; i < 700; i++) log.info(`step ${i}`);
  const seen = (l: EventLog) => l.problems.map((e) => [e.msg, e.count ?? 1]);
  assert.equal(log.entries.length, 300);
  assert.ok(log.entries.every((e) => e.level === 'info'));
  assert.deepEqual(seen(log), [['Garage: could not send', 2]]);
  await log.flush();

  const again = new EventLog(file);
  await again.load();
  assert.equal(again.entries.length, 300);
  assert.equal(again.entries[299].msg, 'step 699');
  assert.deepEqual(seen(again), [
    ['Tree: offline', 1],
    ['Garage: could not send', 2],
  ]);
  for (let i = 0; i < 250; i++) again.warn(`problem ${i}`);
  assert.equal(again.problems.length, 200);
  assert.equal(again.problems[199].msg, 'problem 249');
  await again.flush();
});

test('a setup saved by an older version loads with the new fields filled in', async () => {
  writeFileSync(
    path.join(dir, 'conductor.json'),
    JSON.stringify({
      version: 1,
      controllers: [],
      groups: [{ id: 'g', name: 'Yard', controllerIds: [], steps: [], schedule: { mode: 'times', startOffsetMin: 0, stopOffsetMin: 0, startTime: '17:00', stopTime: '23:00' } }, { id: 'h', name: 'Porch', controllerIds: [], steps: [{ id: 's', presetId: 1, duration: 60 }] }, { id: 'i', name: 'Edited by hand', seasons: [null, {}] }],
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
  // Only a group that was never given steps gets the setup list.
  assert.deepEqual(s.data.groups.map((g) => g.setupDone), [false, true, false]);
  assert.equal(s.data.settings.latitude, 1);
  assert.equal(s.data.settings.timezone, null);
  assert.deepEqual(s.data.settings.alerts, { url: null, format: 'ntfy', chatId: '', afterMinutes: 5, summary: false });
  assert.deepEqual(s.data.history, []);
});

test("a setup that belongs to another user stops the start and isn't set aside", { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  await saved();
  const before = readdirSync(dir).sort();
  // A test can't give the files away, and the conductor can chmod its own back: block the folder instead.
  chmodSync(dir, 0o600);
  try {
    await assert.rejects(new Store(dir).load(), /belongs to another user/);
  } finally {
    chmodSync(dir, 0o700);
  }
  assert.deepEqual(readdirSync(dir).sort(), before);
});

test('setup files are readable by their owner only, also ones an older version wrote', { skip: process.platform === 'win32' }, async () => {
  const mode = (name: string) => (statSync(path.join(dir, name)).mode & 0o777).toString(8);
  const old = ['conductor.json', 'conductor.json.bak', 'conductor.json.tmp', 'conductor.before-import-20250101T000000Z.json', 'conductor.json.corrupt-1'];
  for (const n of [...old, 'other.json']) {
    writeFileSync(path.join(dir, n), '{}');
    chmodSync(path.join(dir, n), 0o664);
  }
  const s = new Store(dir);
  await s.load();
  for (const n of old) assert.equal(mode(n), '600', n);
  assert.equal(mode('other.json'), '664', 'other files are left alone');

  s.update((d) => (d.settings.latitude = 1));
  await s.flush();
  await s.saveCopy('before-import');
  for (const n of readdirSync(dir).filter((x) => x.startsWith('conductor'))) assert.equal(mode(n), '600', n);
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'conductor.json.bak'), 'utf8')).settings.latitude, 1);
});
