// Show history, failure alerts, automatic backups and the alert formats.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { DEFAULT_ALERTS, DEFAULT_MQTT, DEFAULT_SCHEDULE, type Group, type GroupRuntime, type ShowNight, type ShowRecord } from '../shared/types.js';
import { type AlertMessage, Alerts, findTelegramChats, postAlert } from '../server/alerts.js';
import { AutoBackup, type Backups } from '../server/backups.js';
import { minutes, ShowHistory, showReport } from '../server/history.js';
import { longBreaks, playedSec, showNights } from '../shared/report.js';
import { EventLog } from '../server/log.js';
import { Store } from '../server/store.js';
import { settingsPatch, volts } from '../server/validate.js';
import { atPowerLimit, energyTotals, fmtCost, fmtEnergy, fmtEnergyCost, watts } from '../shared/power.js';

const NOON = Date.UTC(2026, 11, 7, 17, 0, 0);
const MIN = 60_000;

class FakeEngine extends EventEmitter {
  rt: Record<string, GroupRuntime> = {};
  runtime() {
    return this.rt;
  }
  set(groupId: string, over: Partial<GroupRuntime>) {
    this.rt[groupId] = { ...runtime(), ...this.rt[groupId], ...over };
  }
}

const runtime = (): GroupRuntime => ({
  phase: 'off',
  windowStart: null,
  windowEnd: null,
  nextStart: null,
  nextStop: null,
  stepIndex: null,
  stepEndsAt: null,
  presetId: null,
  inSync: {},
  notes: {},
  hold: null,
  playingManually: false,
  inShow: false,
  problem: null,
  seasonId: null,
});

class FakeDevices extends EventEmitter {
  online = new Map<string, boolean>();
  /** WLED's current estimate (mA) per controller, if it reports one. */
  pwr = new Map<string, number>();
  get(id: string) {
    return this.online.has(id) ? { online: this.online.get(id)!, info: this.pwr.has(id) ? { pwr: this.pwr.get(id) } : null } : undefined;
  }
  nameOf(id: string) {
    return id === 'a' ? 'Tree' : id === 'b' ? 'Garage' : id;
  }
}

let dir: string;
let store: Store;
let engine: FakeEngine;
let devices: FakeDevices;
let log: EventLog;

function addGroup(over: Partial<Group> = {}): Group {
  const g: Group = {
    id: 'g1',
    name: 'Yard',
    controllerIds: ['a', 'b'],
    steps: [{ id: 's1', presetId: 1, duration: 60 }],
    schedule: { ...DEFAULT_SCHEDULE, mode: 'times' },
    offAction: { type: 'power-off' },
    brightness: null,
    checkInterval: 10,
    enabled: true,
    createdAt: '',
    presetMap: {},
    seasons: [],
    resumeAfterMin: null,
    setupDone: true,
    ...over,
  };
  store.data.groups.push(g);
  return g;
}

/** Move the clock forward and run the engine's tick, like the conductor does every second. */
async function tickFor(ms: number, step = 1000) {
  for (let t = 0; t < ms; t += step) {
    mock.timers.tick(step);
    engine.emit('tick', new Date());
    await new Promise((r) => setImmediate(r));
  }
}

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOON });
  dir = mkdtempSync(path.join(tmpdir(), 'wledc-'));
  store = new Store(dir);
  engine = new FakeEngine();
  devices = new FakeDevices();
  devices.online.set('a', true).set('b', true);
  log = new EventLog();
});

afterEach(async () => {
  mock.timers.reset();
  await store.flush().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- history

test('a show is recorded with offline time and re-syncs per controller', async () => {
  addGroup();
  const h = new ShowHistory(store, engine, devices);
  const ended: ShowRecord[] = [];
  h.on('ended', (r: ShowRecord) => ended.push(r));
  h.start();
  engine.set('g1', { phase: 'show' });
  await tickFor(60_000);
  assert.equal(store.data.history.length, 1);
  assert.equal(store.data.history[0].end, null);

  devices.online.set('b', false);
  await tickFor(3 * MIN);
  devices.online.set('b', true);
  engine.emit('resync', 'g1', 'a');
  engine.emit('resync', 'g1', 'a');
  await tickFor(MIN);

  engine.set('g1', { phase: 'off' });
  await tickFor(1000);
  const rec = store.data.history[0];
  assert.ok(rec.end);
  assert.equal(rec.endedBy, undefined);
  assert.equal(rec.controllers.a.resyncs, 2);
  assert.ok(Math.abs(rec.controllers.b.offlineSec - 180) <= 2, `offline ${rec.controllers.b.offlineSec}`);
  assert.equal(ended.length, 1);

  const report = showReport(rec, 'America/New_York');
  assert.match(report.message, /Garage: offline 3 min/);
  assert.match(report.message, /Tree: 2 re-syncs/);
  h.stop();
});

test('time out of step is counted, but not while offline or while a command settles', async () => {
  addGroup();
  const h = new ShowHistory(store, engine, devices);
  h.start();
  engine.set('g1', { phase: 'show', inSync: { a: true, b: true } });
  await tickFor(60_000);
  engine.set('g1', { inSync: { a: true, b: false } }); // e.g. Garage is missing the preset
  await tickFor(4 * MIN);
  engine.set('g1', { inSync: { a: true } }); // settling after a re-sync: unknown, not counted
  await tickFor(MIN);
  devices.online.set('b', false);
  engine.set('g1', { inSync: { a: true, b: false } }); // offline counts as offline, not out of step
  await tickFor(2 * MIN);
  devices.online.set('b', true);
  engine.set('g1', { phase: 'off', inSync: {} });
  await tickFor(1000);
  const rec = store.data.history[0];
  assert.ok(Math.abs(rec.controllers.b.outOfStepSec! - 240) <= 2, `out of step ${rec.controllers.b.outOfStepSec}`);
  assert.ok(Math.abs(rec.controllers.b.offlineSec - 120) <= 2, `offline ${rec.controllers.b.offlineSec}`);
  assert.equal(rec.controllers.a.outOfStepSec, 0);
  const report = showReport(rec, 'UTC');
  assert.match(report.message, /Garage: offline 2 min, out of step 4 min/);
  assert.ok(report.problems);
  h.stop();
});

test('no record while the show plays nothing (empty everyday steps, season with steps not in effect)', async () => {
  addGroup({ steps: [], seasons: [{ id: 'h', name: 'Halloween', dateFrom: '10-01', dateTo: '10-31', steps: [{ id: 'x', presetId: 1, duration: 60 }] }] });
  const h = new ShowHistory(store, engine, devices);
  h.start();
  engine.set('g1', { phase: 'show', seasonId: null });
  await tickFor(5000);
  assert.equal(store.data.history.length, 0);
  engine.set('g1', { seasonId: 'h' });
  await tickFor(1000);
  assert.equal(store.data.history.length, 1);
  h.stop();
});

test('a paused show ends with the reason, and the next one gets a new record', async () => {
  addGroup();
  const h = new ShowHistory(store, engine, devices);
  h.start();
  engine.set('g1', { phase: 'show' });
  await tickFor(5000);
  engine.set('g1', { phase: 'hold', hold: { since: new Date().toISOString(), reason: 'Stopped by user', resumesAt: null, endsAt: null, stopped: true, powerOff: false, endPreset: null } });
  await tickFor(1000);
  engine.set('g1', { phase: 'show', hold: null });
  await tickFor(1000);
  assert.equal(store.data.history.length, 2);
  assert.equal(store.data.history[0].endedBy, 'Stopped by user');
  assert.equal(store.data.history[1].end, null);
  h.stop();
});

test('a night that was paused is shown as one show, with its breaks', async () => {
  addGroup();
  const h = new ShowHistory(store, engine, devices);
  h.start();
  const windowStart = '2026-12-06T12:00:00.000Z';
  const hold = (reason: string) => ({ since: new Date().toISOString(), reason, resumesAt: null, endsAt: null, stopped: false, powerOff: false, endPreset: null });
  engine.set('g1', { phase: 'show', windowStart });
  await tickFor(10 * MIN);
  engine.emit('resync', 'g1', 'a');
  engine.set('g1', { phase: 'hold', hold: hold('Paused by user') });
  await tickFor(5 * MIN);
  engine.set('g1', { phase: 'show', hold: null });
  await tickFor(10 * MIN);
  engine.emit('resync', 'g1', 'a');
  // Stopped and started again right away: not worth a line.
  engine.set('g1', { phase: 'hold', hold: hold('Stopped by user') });
  await tickFor(5000);
  engine.set('g1', { phase: 'show', hold: null });
  await tickFor(10 * MIN);
  assert.equal(store.data.history.length, 3);

  let nights = showNights(store.data.history);
  assert.equal(nights.length, 1);
  assert.equal(nights[0].end, null, 'still running');
  assert.equal(nights[0].endedBy, undefined);
  assert.equal(nights[0].breaks.length, 2);
  assert.deepEqual(longBreaks(nights[0]), [{ from: store.data.history[0].end, to: store.data.history[1].start, reason: 'Paused by user' }]);
  assert.equal(nights[0].controllers.a.resyncs, 2);
  const recorded = store.data.history.reduce((sec, r) => sec + ((r.end ? Date.parse(r.end) : Date.now()) - Date.parse(r.start)) / 1000, 0);
  assert.equal(playedSec(nights[0], Date.now()), recorded, 'no pause counts, not even a short one');
  assert.equal(minutes(recorded), '30 min');
  assert.equal(store.data.history[0].controllers.a.resyncs, 1, 'the records themselves are left alone');

  // The next night is another show.
  engine.set('g1', { windowStart: '2026-12-07T12:00:00.000Z' });
  await tickFor(MIN);
  nights = showNights(store.data.history);
  assert.equal(nights.length, 2);
  assert.ok(nights[0].end);
  h.stop();
});

test('a pause does not end a show: one report when it is over, about the whole night', async () => {
  const g = addGroup();
  const night = '2026-12-07T16:00:00.000Z';
  let ended: ShowNight[] = [];
  const begin = () => {
    const h = new ShowHistory(store, engine, devices);
    h.on('ended', (n: ShowNight) => ended.push(n));
    h.start();
    return h;
  };
  /** The shows told about in the meantime. */
  const told = async (over: Partial<GroupRuntime>, ms = MIN) => {
    ended = [];
    engine.set('g1', over);
    await tickFor(ms);
    return ended;
  };
  const hold = (stopped = false) => ({ since: '', reason: stopped ? 'Stopped by user' : 'Paused by user', resumesAt: null, endsAt: null, stopped, powerOff: false, endPreset: null });
  const paused = { phase: 'hold' as const, hold: hold() };
  const playing = { phase: 'show' as const, hold: null };
  let h = begin();

  // Paused twice, once through a short restart, and over at its usual time.
  await told({ ...playing, windowStart: night }, 30 * MIN);
  assert.deepEqual(await told(paused, 10 * MIN), []);
  h.stop();
  h = begin();
  assert.deepEqual(await told({}, 5 * MIN), [], 'still paused after a restart');
  assert.deepEqual(await told(playing, 20 * MIN), []);
  assert.deepEqual(await told(paused, 5 * MIN), []);
  assert.deepEqual(await told({ phase: 'rehearsal' }), []);
  let [n, ...more] = await told({ phase: 'off', hold: null, windowStart: null });
  assert.equal(more.length, 0);
  assert.equal(n.start, store.data.history[0].start);
  assert.equal(n.endedBy, 'Paused by user');
  assert.equal(n.breaks.length, 1);
  assert.equal(minutes(playedSec(n)), '50 min');
  assert.ok(store.data.history.every((r) => !r.unfinished));
  assert.deepEqual(await told({}), [], 'told once');
  const text = showReport({ ...n, start: '2026-12-07T17:00:00Z', end: '2026-12-07T18:05:00Z', breaks: [{ from: '2026-12-07T17:30:00Z', to: '2026-12-07T17:45:00Z', reason: 'Paused by user' }] }, 'UTC').message;
  assert.match(text, /^5:00 PM – 6:05 PM \(played 50 min\)\.\nBreak: 5:30 PM – 5:45 PM \(Paused by user\)\.\nEnded early: Paused by user\.\n/);

  // Stop ends it. Started again, the report at the end is about the whole night.
  const next = '2026-12-08T16:00:00.000Z';
  await told({ ...playing, windowStart: next }, 10 * MIN);
  [n, ...more] = await told({ phase: 'hold', hold: hold(true) });
  assert.deepEqual([n.endedBy, n.breaks.length, more.length], ['Stopped by user', 0, 0]);
  assert.deepEqual(await told(playing, 10 * MIN), []);
  [n, ...more] = await told({ phase: 'off', windowStart: null });
  assert.deepEqual([n.endedBy, n.breaks.length, more.length], [undefined, 1, 0]);

  // Released from a pause by the next show, and that one runs on.
  await told({ ...playing, windowStart: '2026-12-09T16:00:00.000Z' });
  await told(paused);
  [n, ...more] = await told({ ...playing, windowStart: '2026-12-10T16:00:00.000Z' });
  assert.deepEqual([n.window, more.length], ['2026-12-09T16:00:00.000Z', 0]);
  assert.equal((await told({ phase: 'off', windowStart: null })).length, 1);

  // A show that is always on has no window: a pause doesn't end it, Stop does.
  await told(playing, 10 * MIN);
  assert.deepEqual(await told(paused), []);
  assert.deepEqual(await told(playing, 10 * MIN), []);
  [n, ...more] = await told({ phase: 'hold', hold: hold(true) });
  assert.deepEqual([n.breaks.length, more.length], [1, 0]);

  // Resumed without steps to play, it is still on. Paused and then stopped, it was stopped.
  await told({ ...playing, windowStart: '2026-12-11T16:00:00.000Z' });
  await told(paused);
  const steps = g.steps.splice(0);
  assert.deepEqual(await told(playing), []);
  g.steps.push(...steps);
  assert.deepEqual(await told(playing), []);
  assert.deepEqual(await told(paused), []);
  [n, ...more] = await told({ hold: hold(true) });
  assert.deepEqual([n.endedBy, n.breaks.length, more.length], ['Stopped by user', 1, 0]);

  // The clock is wrong after a restart, so no show seems to be on: still paused.
  await told({ ...playing, windowStart: '2026-12-12T16:00:00.000Z' });
  await told(paused);
  h.stop();
  h = begin();
  assert.deepEqual(await told({ windowStart: null, hold: { ...hold(), endsAt: new Date(Date.now() + 60 * MIN).toISOString() } }), []);
  // Over during a restart: told then, unless it is more than a day ago.
  h.stop();
  h = begin();
  assert.equal((await told({ phase: 'off', hold: null })).length, 1);
  await told({ ...playing, windowStart: '2026-12-13T16:00:00.000Z' });
  await told(paused);
  h.stop();
  mock.timers.tick(25 * 60 * MIN);
  h = begin();
  assert.deepEqual(await told({ phase: 'off', hold: null, windowStart: null }), []);

  // A group deleted while paused.
  await told({ ...playing, windowStart: '2026-12-14T16:00:00.000Z' });
  await told(paused);
  store.data.groups.splice(store.data.groups.indexOf(g), 1);
  assert.deepEqual(await told({}), []);
  assert.ok(store.data.history.every((r) => r.end && !r.unfinished));
  h.stop();
});

test('shows of other groups, or without a show window, are not put together', () => {
  const at = (min: number) => new Date(NOON + min * MIN).toISOString();
  const rec = (id: string, over: Partial<ShowRecord>): ShowRecord => ({ id, groupId: 'g1', group: 'Yard', start: at(0), end: at(10), manual: false, window: at(0), controllers: { a: { name: 'Tree', resyncs: 0, offlineSec: 60, wh: 5 } }, ...over });
  const history = [
    rec('1', { endedBy: 'Paused by user' }),
    rec('2', { groupId: 'g2', group: 'Roof' }),
    rec('3', { start: at(20), end: at(30), endedBy: 'Stopped by user', group: 'Front yard', controllers: { a: { name: 'Big tree', resyncs: 1, offlineSec: 30, wh: 7 }, b: { name: 'Garage', resyncs: 0, offlineSec: 0 } } }),
    rec('4', { window: null }), // always on
    rec('5', { window: null }),
    rec('6', { window: undefined }), // from an old version
    rec('7', { window: undefined }),
  ];
  const nights = showNights(history);
  assert.deepEqual(nights.map((n) => n.id), ['1', '2', '4', '5', '6', '7']);
  assert.equal(nights[0].group, 'Front yard');
  assert.equal(nights[0].end, at(30));
  assert.equal(nights[0].endedBy, 'Stopped by user');
  assert.deepEqual(nights[0].controllers, { a: { name: 'Big tree', resyncs: 1, offlineSec: 90, wh: 12 }, b: { name: 'Garage', resyncs: 0, offlineSec: 0 } });
  assert.equal(playedSec(nights[0]), 20 * 60);
});

test('a show left open by a long restart is closed when it was last seen', async () => {
  addGroup();
  const seen = new Date(NOON - 60 * MIN).toISOString();
  store.data.history.push({ id: 'old', groupId: 'g1', group: 'Yard', start: new Date(NOON - 5 * 60 * MIN).toISOString(), end: null, manual: false, seen, controllers: {} });
  const h = new ShowHistory(store, engine, devices);
  h.start();
  engine.set('g1', { phase: 'show' });
  await tickFor(1000);
  assert.equal(store.data.history[0].end, seen);
  assert.equal(store.data.history[0].endedBy, 'Conductor restarted');
  assert.equal(store.data.history[1].end, null, 'a new record for the show running now');
  h.stop();
});

// ---------------------------------------------------------------- alerts

function alerts(over: Partial<typeof DEFAULT_ALERTS> = {}) {
  store.data.settings.alerts = { ...DEFAULT_ALERTS, url: 'http://example.invalid/topic', ...over };
  const sent: AlertMessage[] = [];
  const history = new EventEmitter();
  const a = new Alerts(store, devices, engine, log, history, async (_cfg, m) => {
    sent.push(m);
  });
  a.start();
  return { a, sent, history };
}

test('alert after a controller is offline for the set time during a show, and when it is back', async () => {
  addGroup();
  const { a, sent } = alerts({ afterMinutes: 5 });
  engine.set('g1', { phase: 'show' });
  devices.online.set('b', false);
  await tickFor(4 * MIN);
  assert.equal(sent.length, 0);
  await tickFor(MIN + 1000);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].level, 'problem');
  assert.match(sent[0].message, /Garage has been offline for 5 minutes during the Yard show/);
  await tickFor(10 * MIN);
  assert.equal(sent.length, 1, 'only one alert per outage');
  devices.online.set('b', true);
  await tickFor(30_000);
  assert.equal(sent.length, 1, 'not "fixed" until it has stayed fixed for a minute');
  await tickFor(31_000);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].level, 'ok');
  assert.match(sent[1].title, /Garage is back online/);
  a.stop();
});

test('no alert for a controller that is offline outside show hours', async () => {
  addGroup();
  const { a, sent } = alerts({ afterMinutes: 1 });
  engine.set('g1', { phase: 'off' });
  devices.online.set('b', false);
  await tickFor(10 * MIN, 5000);
  assert.equal(sent.length, 0);
  a.stop();
});

test('out-of-step alert includes the reason; no "fixed" message when the show just ended', async () => {
  addGroup();
  const { a, sent } = alerts({ afterMinutes: 2 });
  engine.set('g1', { phase: 'show', inSync: { a: true, b: false }, notes: { b: 'Preset 4 is missing' } });
  await tickFor(2 * MIN + 1000);
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, /Garage hasn't been showing the Yard show for 2 minutes \(Preset 4 is missing\)/);
  engine.set('g1', { phase: 'off', inSync: {}, notes: {} });
  await tickFor(2 * MIN);
  assert.equal(sent.length, 1);
  a.stop();
});

test('a schedule that cannot run alerts right away, and again when fixed', async () => {
  addGroup({ schedule: { ...DEFAULT_SCHEDULE, mode: 'sun' } });
  const { a, sent } = alerts();
  engine.set('g1', { phase: 'off', problem: 'Set your location in Settings to use sunset/sunrise.' });
  await tickFor(3000);
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /Yard: the show can't run/); // no show now and none coming
  engine.set('g1', { problem: null });
  await tickFor(61_000);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].level, 'ok');
  a.stop();
});

test('errors in the log are alerted at most once an hour each', async () => {
  const { a, sent } = alerts();
  log.error('Could not save settings: disk full');
  log.error('Could not save settings: disk full');
  log.warn('just a warning');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].message, 'Could not save settings: disk full');
  mock.timers.tick(61 * MIN);
  log.error('Could not save settings: disk full');
  assert.equal(sent.length, 2);
  a.stop();
});

test('the end-of-show report is sent only when turned on', async () => {
  const rec: ShowRecord = { id: 'r', groupId: 'g1', group: 'Yard', start: new Date(NOON - 60 * MIN).toISOString(), end: new Date(NOON).toISOString(), manual: false, controllers: {} };
  const off = alerts({ summary: false });
  off.history.emit('ended', rec);
  assert.equal(off.sent.length, 0);
  off.a.stop();
  const on = alerts({ summary: true });
  on.history.emit('ended', rec);
  assert.equal(on.sent.length, 1);
  assert.equal(on.sent[0].title, 'Yard show report');
  assert.match(on.sent[0].message, /All controllers stayed in step/);
  on.a.stop();
});

test('alerts are off without an address, and a failing address warns once', async () => {
  addGroup();
  store.data.settings.alerts = { ...DEFAULT_ALERTS, url: null };
  let calls = 0;
  const a = new Alerts(store, devices, engine, log, new EventEmitter(), async () => {
    calls++;
    throw new Error('HTTP 500');
  });
  a.start();
  engine.set('g1', { phase: 'show' });
  devices.online.set('b', false);
  await tickFor(10 * MIN, 5000);
  assert.equal(calls, 0);

  store.data.settings.alerts.url = 'http://example.invalid/x';
  store.data.settings.alerts.afterMinutes = 1;
  devices.online.set('a', false);
  await tickFor(2 * MIN, 5000);
  assert.equal(calls, 2); // Tree and Garage
  const warnings = log.entries.filter((e) => e.level === 'warn' && /Could not send alert/.test(e.msg));
  assert.equal(warnings.length, 1);
  assert.ok(!log.entries.some((e) => e.level === 'error'), 'a failed alert must not log an error (it would alert again)');
  a.stop();
});

// ---------------------------------------------------------------- automatic backups

function fakeBackups(newestAt: string | null, fail = false) {
  const taken: string[] = [];
  const b = {
    async list() {
      return newestAt ? [{ id: 'x', controllerId: 'a', at: newestAt, kind: 'presets' as const, size: 1 }] : [];
    },
    async take(id: string) {
      taken.push(id);
      if (fail) throw new Error('timed out');
      return { saved: ['presets' as const] };
    },
  };
  return { b: b as unknown as Backups, taken };
}

const OPTS = { checkEveryMs: 60 * MIN, maxAgeMs: 24 * 60 * MIN, afterChangeMs: MIN, firstCheckMs: 2 * MIN, minChangeGapMs: 0 };

async function settle(ms: number) {
  for (let t = 0; t < ms; t += MIN) {
    mock.timers.tick(Math.min(MIN, ms - t));
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  }
}

test('daily backups: an old backup is refreshed, then not again for a day', async () => {
  store.data.controllers.push({ id: 'a', name: 'Tree', host: 'tree', addedAt: '' });
  const { b, taken } = fakeBackups(new Date(NOON - 2 * 24 * 60 * MIN).toISOString());
  const auto = new AutoBackup(b, store, devices, log, OPTS);
  auto.start();
  await settle(3 * MIN);
  assert.deepEqual(taken, ['a']);
  await settle(5 * 60 * MIN);
  assert.equal(taken.length, 1);
  await settle(20 * 60 * MIN);
  assert.equal(taken.length, 2);
  auto.stop();
});

test('a burst of preset changes makes one backup a minute later', async () => {
  store.data.controllers.push({ id: 'a', name: 'Tree', host: 'tree', addedAt: '' });
  const { b, taken } = fakeBackups(new Date(NOON).toISOString());
  const auto = new AutoBackup(b, store, devices, log, { ...OPTS, firstCheckMs: 10 * 60 * MIN });
  auto.start();
  devices.emit('presets', 'a');
  await settle(MIN / 2);
  devices.emit('presets', 'a');
  assert.equal(taken.length, 0);
  await settle(2 * MIN);
  assert.deepEqual(taken, ['a']);
  assert.ok(log.entries.some((e) => /Backed up Tree \(presets, presets changed\)/.test(e.msg)));
  auto.stop();
});

test('a failing automatic backup warns once and is retried at the next hourly check', async () => {
  store.data.controllers.push({ id: 'a', name: 'Tree', host: 'tree', addedAt: '' });
  const { b, taken } = fakeBackups(null, true);
  const auto = new AutoBackup(b, store, devices, log, OPTS);
  auto.start();
  await settle(3 * 60 * MIN);
  assert.ok(taken.length >= 3, `retried hourly (${taken.length})`);
  assert.equal(log.entries.filter((e) => /Automatic backup of Tree failed/.test(e.msg)).length, 1);
  auto.stop();
});

// ---------------------------------------------------------------- alert formats (real HTTP)

test('alert formats: ntfy, Discord and JSON', async () => {
  mock.timers.reset();
  const got: { headers: Record<string, string | string[] | undefined>; body: string }[] = [];
  let status = 200;
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push({ headers: req.headers, body });
      res.writeHead(status, status === 301 ? { location: 'https://elsewhere.example/api/webhook/s3cret?key=s3cret' } : {}).end(status === 200 ? 'ok' : 'nope');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/topic`;
  try {
    const m: AlertMessage = { title: 'Lichterkette ist offline', message: 'Garage has been offline.', level: 'problem' };
    await postAlert({ ...DEFAULT_ALERTS, url, format: 'ntfy' }, m);
    assert.equal(got[0].body, 'Garage has been offline.');
    assert.equal(got[0].headers.title, 'Lichterkette ist offline');
    assert.equal(got[0].headers.priority, 'high');

    await postAlert({ ...DEFAULT_ALERTS, url, format: 'ntfy' }, { ...m, title: 'Bäume offline' });
    assert.match(String(got[1].headers.title), /^=\?UTF-8\?B\?/);

    await postAlert({ ...DEFAULT_ALERTS, url, format: 'discord' }, m);
    assert.deepEqual(JSON.parse(got[2].body), { username: 'WLED Conductor', content: '**Lichterkette ist offline**\nGarage has been offline.' });

    await postAlert({ ...DEFAULT_ALERTS, url, format: 'json' }, m);
    const j = JSON.parse(got[3].body);
    assert.equal(j.title, m.title);
    assert.equal(j.level, 'problem');

    // User name and password in the address are sent as Basic auth (fetch refuses them in the URL).
    const authed = url.replace('http://', 'http://me:s%3Acret@');
    await postAlert({ ...DEFAULT_ALERTS, url: authed, format: 'ntfy' }, m);
    assert.equal(got[4].headers.authorization, `Basic ${Buffer.from('me:s:cret').toString('base64')}`);
    // A literal "%" in the password must not break sending.
    await postAlert({ ...DEFAULT_ALERTS, url: url.replace('http://', 'http://me:50%off@'), format: 'ntfy' }, m);
    assert.equal(got[5].headers.authorization, `Basic ${Buffer.from('me:50%off').toString('base64')}`);

    status = 403;
    await assert.rejects(postAlert({ ...DEFAULT_ALERTS, url, format: 'json' }, m), /HTTP 403/);
    status = 301;
    await assert.rejects(postAlert({ ...DEFAULT_ALERTS, url, format: 'json' }, m), (e: Error) => {
      // Shown in the UI and the activity log, so where it leads to but never the secret part.
      assert.match(e.message, /redirects to https:\/\/elsewhere\.example;/);
      assert.doesNotMatch(e.message, /s3cret/);
      return true;
    });
  } finally {
    server.close();
  }
});

// ---------------------------------------------------------------- Telegram

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

/** A stand-in for api.telegram.org: records each request and answers with `reply`; a string reply is sent as raw text. */
async function fakeTelegram(reply: (path: string) => { status: number; json: unknown }) {
  const got: { path: string; body: string }[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      got.push({ path: req.url ?? '', body });
      const r = reply(req.url ?? '');
      // A string is sent as it is (a page that isn't JSON).
      res.writeHead(r.status, { 'content-type': 'application/json' }).end(typeof r.json === 'string' ? r.json : JSON.stringify(r.json));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { got, server, api: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

test('Telegram alerts: sendMessage with the chat, an escaped bold title, and quiet "fixed" messages', async () => {
  mock.timers.reset();
  let fail: string | null = null;
  const t = await fakeTelegram(() => (fail ? { status: 400, json: { ok: false, error_code: 400, description: fail } } : { status: 200, json: { ok: true, result: {} } }));
  const cfg = { ...DEFAULT_ALERTS, format: 'telegram' as const, url: `${t.api}/bot${TOKEN}`, chatId: '-1001234567890' };
  try {
    await postAlert(cfg, { title: 'Tree <porch> & co', message: 'Tree has been offline for 5 minutes.', level: 'problem' });
    assert.equal(t.got[0].path, `/bot${TOKEN}/sendMessage`);
    const j = JSON.parse(t.got[0].body);
    assert.equal(j.chat_id, '-1001234567890');
    assert.equal(j.parse_mode, 'HTML');
    assert.equal(j.text, '⚠️ <b>Tree &lt;porch&gt; &amp; co</b>\nTree has been offline for 5 minutes.');
    assert.equal(j.disable_notification, false, 'problems make a sound');

    await postAlert(cfg, { title: 'Tree is back online', message: 'Tree is back online.', level: 'ok' });
    assert.equal(JSON.parse(t.got[1].body).disable_notification, true);
    // The test alert rings, so it shows that notifications work.
    await postAlert(cfg, { title: 'Test', message: 'Alerts are working.', level: 'info', sound: true });
    assert.equal(JSON.parse(t.got.at(-1)!.body).disable_notification, false);
    t.got.pop();

    // Long messages are cut to Telegram's 4096 characters, without splitting an emoji.
    await postAlert(cfg, { title: 'Report', message: 'x'.repeat(4083) + '🎄'.repeat(50), level: 'info' });
    const text: string = JSON.parse(t.got[2].body).text;
    const shown = text.replace('<b>', '').replace('</b>', '');
    assert.ok(shown.length <= 4096, `${shown.length}`);
    assert.ok(text.endsWith('…'));
    assert.ok(!/[\ud800-\udbff]…$/.test(text), 'no half emoji');

    // Telegram's own reason is passed on.
    fail = 'Bad Request: chat not found';
    await assert.rejects(postAlert(cfg, { title: 'x', message: 'y', level: 'info' }), /chat not found/);
  } finally {
    t.server.close();
  }
  // Unreachable: says so, instead of a bare "fetch failed".
  await assert.rejects(postAlert(cfg, { title: 'x', message: 'y', level: 'info' }), /Couldn't reach Telegram/);
});

test('Find chat ID: lists the chats a bot has heard from; a bad token or a webhook bot says why', async () => {
  mock.timers.reset();
  let mode: 'ok' | 'bad' | 'webhook' | 'poller' | 'junk' | 'null' | 'refused' = 'ok';
  const t = await fakeTelegram(() => {
    if (mode === 'bad') return { status: 401, json: { ok: false, description: 'Unauthorized' } };
    if (mode === 'webhook') return { status: 409, json: { ok: false, description: 'Conflict: can\'t use getUpdates method while webhook is active' } };
    if (mode === 'poller') return { status: 409, json: { ok: false, description: 'Conflict: terminated by other getUpdates request' } };
    if (mode === 'junk') return { status: 200, json: '<html>' };
    if (mode === 'null') return { status: 200, json: null };
    if (mode === 'refused') return { status: 200, json: { ok: false, description: 'Not today' } };
    return {
      status: 200,
      json: {
        ok: true,
        result: [
          { update_id: 1, message: { chat: { id: 42, type: 'private', first_name: 'Alex', last_name: 'P' } } },
          { update_id: 2, my_chat_member: { chat: { id: -1001, type: 'supergroup', title: 'Lights' } } },
          { update_id: 3, message: { chat: { id: 42, type: 'private', first_name: 'Alex' } } },
          { update_id: 4, channel_post: { chat: { id: -1002, type: 'channel', username: 'xmaslights' } } },
          { update_id: 5, poll: { id: 'x' } },
          // Added to a group and then removed again: not offered.
          { update_id: 6, my_chat_member: { chat: { id: -1003, type: 'group', title: 'Old' }, new_chat_member: { status: 'member' } } },
          { update_id: 7, my_chat_member: { chat: { id: -1003, type: 'group', title: 'Old' }, new_chat_member: { status: 'left' } } },
          // A group upgraded to a supergroup: only the new ID works.
          { update_id: 8, message: { chat: { id: -4001, type: 'group', title: 'Porch' } } },
          { update_id: 9, message: { chat: { id: -4001, type: 'group', title: 'Porch' }, migrate_to_chat_id: -1004 } },
          { update_id: 10, message: { chat: { id: -1004, type: 'supergroup', title: 'Porch' }, migrate_from_chat_id: -4001 } },
        ],
      },
    };
  });
  try {
    const chats = await findTelegramChats(TOKEN, t.api);
    assert.equal(t.got[0].path, `/bot${TOKEN}/getUpdates`);
    assert.deepEqual(chats, [
      { id: '42', name: 'Alex', type: 'private' },
      { id: '-1001', name: 'Lights', type: 'supergroup' },
      { id: '-1002', name: '@xmaslights', type: 'channel' },
      { id: '-1004', name: 'Porch', type: 'supergroup' },
    ]);
    mode = 'bad';
    await assert.rejects(findTelegramChats(TOKEN, t.api), /doesn’t know this bot token/);
    mode = 'webhook';
    await assert.rejects(findTelegramChats(TOKEN, t.api), /set up with a webhook/);
    mode = 'poller';
    await assert.rejects(findTelegramChats(TOKEN, t.api), /Another app is reading/);
    mode = 'junk';
    await assert.rejects(findTelegramChats(TOKEN, t.api), /couldn’t be read/);
    mode = 'null';
    await assert.rejects(findTelegramChats(TOKEN, t.api), /couldn’t be read/);
    mode = 'refused';
    await assert.rejects(findTelegramChats(TOKEN, t.api), /Not today/);
    // A malformed token never leaves the conductor.
    const before = t.got.length;
    await assert.rejects(findTelegramChats('123/../../evil', t.api), /not a Telegram bot token/);
    assert.equal(t.got.length, before);
  } finally {
    t.server.close();
  }
});

test('Telegram alert settings: only a bot token on api.telegram.org, and a chat ID is required', () => {
  const ok = settingsPatch({ alerts: { format: 'telegram', url: `https://api.telegram.org/bot${TOKEN}`, chatId: ' 123456789 ' } });
  assert.equal(ok.alerts?.url, `https://api.telegram.org/bot${TOKEN}`);
  assert.equal(ok.alerts?.chatId, '123456789');
  assert.equal(settingsPatch({ alerts: { format: 'telegram', url: `https://api.telegram.org/bot${TOKEN}`, chatId: '@xmaslights' } }).alerts?.chatId, '@xmaslights');
  // Off: no token needs no chat.
  assert.equal(settingsPatch({ alerts: { format: 'telegram', url: null, chatId: '' } }).alerts?.url, null);
  assert.throws(() => settingsPatch({ alerts: { format: 'telegram', url: `https://evil.example/bot${TOKEN}`, chatId: '1' } }), /not a Telegram bot token/);
  assert.throws(() => settingsPatch({ alerts: { format: 'telegram', url: 'https://api.telegram.org/botnope', chatId: '1' } }), /not a Telegram bot token/);
  assert.throws(() => settingsPatch({ alerts: { format: 'telegram', url: `https://api.telegram.org/bot${TOKEN}`, chatId: '' } }), /chat ID/);
  assert.throws(() => settingsPatch({ alerts: { format: 'telegram', url: `https://api.telegram.org/bot${TOKEN}`, chatId: 'me' } }), /chat ID/);
  assert.throws(() => settingsPatch({ alerts: { chatId: 5 } }), /chatId/);
  // A bot address under another format would fail every time.
  const tg = { ...DEFAULT_ALERTS, format: 'telegram' as const, url: `https://api.telegram.org/bot${TOKEN}`, chatId: '1' };
  assert.throws(() => settingsPatch({ alerts: { format: 'ntfy' } }, { latitude: null, longitude: null, timezone: null, alerts: tg, mqtt: DEFAULT_MQTT }), /choose the Telegram format/);
  assert.equal(settingsPatch({ alerts: { format: 'ntfy', url: 'https://ntfy.sh/x' } }, { latitude: null, longitude: null, timezone: null, alerts: tg, mqtt: DEFAULT_MQTT }).alerts?.url, 'https://ntfy.sh/x');
});

// ---------------------------------------------------------------- review follow-ups

test('a controller that keeps dropping out still alerts', async () => {
  addGroup();
  const { a, sent } = alerts({ afterMinutes: 2 });
  engine.set('g1', { phase: 'show' });
  for (let i = 0; i < 4; i++) {
    devices.online.set('b', false);
    await tickFor(40_000);
    devices.online.set('b', true);
    await tickFor(20_000);
  }
  assert.equal(sent.length, 1);
  assert.match(sent[0].title, /Garage is offline/);
  a.stop();
});

test('no "back in step" when an out-of-step controller goes offline instead', async () => {
  addGroup();
  const { a, sent } = alerts({ afterMinutes: 1 });
  engine.set('g1', { phase: 'show', inSync: { a: true, b: false } });
  await tickFor(61_000);
  assert.equal(sent.length, 1);
  devices.online.set('b', false);
  engine.set('g1', { inSync: { a: true, b: false } });
  await tickFor(3 * MIN, 5000);
  assert.ok(!sent.some((m) => /back in step/.test(m.title)), sent.map((m) => m.title).join(', '));
  a.stop();
});

test('no "schedule fixed" when the group is turned off instead', async () => {
  const g = addGroup({ schedule: { ...DEFAULT_SCHEDULE, mode: 'sun' } });
  const { a, sent } = alerts();
  engine.set('g1', { phase: 'off', problem: 'Set your location in Settings to use sunset/sunrise.' });
  await tickFor(2000);
  g.enabled = false;
  engine.set('g1', { phase: 'disabled' });
  await tickFor(2 * MIN, 5000);
  assert.equal(sent.length, 1);
  a.stop();
});

test('a problem alerted before a restart is not alerted again after it, but its fix is', async () => {
  addGroup();
  const first = alerts({ afterMinutes: 1 });
  engine.set('g1', { phase: 'show' });
  devices.online.set('b', false);
  await tickFor(61_000);
  assert.equal(first.sent.length, 1);
  first.a.stop();
  await store.flush();

  // Restart: a fresh store read from disk, and fresh alerts.
  store = new Store(dir);
  await store.load();
  const second = alerts({ afterMinutes: 1 });
  await tickFor(5 * MIN, 5000);
  assert.equal(second.sent.length, 0, 'still offline: no second alert');
  devices.online.set('b', true);
  await tickFor(61_000);
  assert.deepEqual(second.sent.map((m) => m.title), ['Garage is back online']);
  assert.deepEqual(store.data.alerted, {});
  second.a.stop();
});

test('a saved alert for a problem that cleared while stopped sends its fix once; turning alerts off forgets them', async () => {
  addGroup();
  store.data.alerted = { 'offline:b': { since: new Date(NOON - 3600_000).toISOString(), groupId: 'g1' }, 'sync:a': { since: 'not a date', groupId: 'g1' } };
  const { a, sent } = alerts({ afterMinutes: 1 });
  engine.set('g1', { phase: 'off' });
  await tickFor(2 * MIN, 5000);
  assert.deepEqual(sent.map((m) => m.title), ['Garage is back online']);
  a.stop();

  store.data.alerted = { 'offline:b': { since: new Date(NOON).toISOString(), groupId: 'g1' } };
  const off = alerts();
  store.data.settings.alerts.url = null;
  await tickFor(2000);
  assert.deepEqual(store.data.alerted, {});
  off.a.stop();
});

test('an alert that could not be delivered is not saved as sent, so it goes out after a restart', async () => {
  addGroup();
  store.data.settings.alerts = { ...DEFAULT_ALERTS, url: 'http://example.invalid/topic', afterMinutes: 1 };
  const failing = new Alerts(store, devices, engine, log, new EventEmitter(), async () => {
    throw new Error('network down');
  });
  failing.start();
  engine.set('g1', { phase: 'show' });
  devices.online.set('b', false);
  await tickFor(61_000);
  assert.deepEqual(store.data.alerted, {});
  failing.stop();

  const again = alerts({ afterMinutes: 1 });
  await tickFor(61_000);
  assert.deepEqual(again.sent.map((m) => m.title), ['Garage is offline']);
  assert.ok(store.data.alerted?.['offline:b']);
  again.a.stop();
});

test('a schedule problem while the show still runs is not called "can\'t run"', async () => {
  addGroup({ schedule: { ...DEFAULT_SCHEDULE, mode: 'times' } });
  const { a, sent } = alerts();
  engine.set('g1', { phase: 'off', nextStart: new Date(NOON + 3600_000).toISOString(), problem: "Eve: no show on the season's dates with these show times and days." });
  await tickFor(2000);
  assert.deepEqual(sent.map((m) => m.title), ['Yard: schedule problem']);
  a.stop();
});

test('re-syncs do not rewrite the saved setup each time', async () => {
  addGroup();
  const h = new ShowHistory(store, engine, devices);
  h.start();
  engine.set('g1', { phase: 'show' });
  await tickFor(2000);
  let saves = 0;
  const update = store.update.bind(store);
  store.update = (fn) => {
    saves++;
    return update(fn);
  };
  for (let i = 0; i < 30; i++) {
    engine.emit('resync', 'g1', 'a');
    await tickFor(10_000);
  }
  assert.ok(saves <= 2, `saved ${saves} times for 30 re-syncs in 5 minutes`);
  assert.equal(store.data.history[0].controllers.a.resyncs, 30);
  h.stop();
});

test('offline time so far is saved while the show runs, and a removed controller stops counting', async () => {
  addGroup();
  const h = new ShowHistory(store, engine, devices);
  h.start();
  engine.set('g1', { phase: 'show' });
  await tickFor(MIN);
  devices.online.set('b', false);
  await tickFor(6 * MIN, 5000);
  const live = store.data.history[0].controllers.b.offlineSec;
  assert.ok(live >= 4 * 60, `offline so far: ${live}`);
  store.data.groups[0].controllerIds = ['a'];
  await tickFor(5000);
  const atRemoval = store.data.history[0].controllers.b.offlineSec;
  await tickFor(10 * MIN, 5000);
  engine.set('g1', { phase: 'off' });
  await tickFor(1000);
  assert.ok(store.data.history[0].controllers.b.offlineSec - atRemoval <= 5, 'no offline time after it left the group');
  h.stop();
});

test('back-to-back windows (a 24 h set-time show) get one record each', async () => {
  addGroup();
  const h = new ShowHistory(store, engine, devices);
  h.start();
  engine.set('g1', { phase: 'show', windowStart: '2026-12-06T22:00:00.000Z' });
  await tickFor(2000);
  engine.set('g1', { windowStart: '2026-12-07T22:00:00.000Z' });
  await tickFor(2000);
  assert.equal(store.data.history.length, 2);
  assert.ok(store.data.history[0].end);
  assert.equal(store.data.history[1].end, null);
  h.stop();
});

test('change-triggered backups happen at most once an hour', async () => {
  store.data.controllers.push({ id: 'a', name: 'Tree', host: 'tree', addedAt: '' });
  const { b, taken } = fakeBackups(new Date(NOON).toISOString());
  const auto = new AutoBackup(b, store, devices, log, { ...OPTS, firstCheckMs: 10 * 60 * MIN, minChangeGapMs: 60 * MIN });
  auto.start();
  devices.emit('presets', 'a');
  await settle(2 * MIN);
  assert.equal(taken.length, 1);
  devices.emit('presets', 'a');
  await settle(30 * MIN);
  assert.equal(taken.length, 1);
  await settle(40 * MIN);
  assert.equal(taken.length, 2);
  auto.stop();
});

test('durations never read "1 h 60 min"', () => {
  assert.equal(minutes(7180), '2 h 0 min');
  assert.equal(minutes(3599), '1 h 0 min');
  assert.equal(minutes(59 * 60), '59 min');
});

// ---------------------------------------------------------------- energy

test('energy is added up per controller while a show runs, and is in the report', async () => {
  addGroup();
  store.data.controllers.push({ id: 'a', name: 'Tree', host: '10.0.0.1', addedAt: '', volts: 12 });
  store.data.controllers.push({ id: 'b', name: 'Garage', host: '10.0.0.2', addedAt: '' });
  devices.pwr.set('a', 5000); // 5 A at 12 V = 60 W
  const h = new ShowHistory(store, engine, devices);
  h.start();
  engine.set('g1', { phase: 'show' });
  await tickFor(30 * MIN, 5000);
  devices.online.set('a', false); // offline time uses no energy
  await tickFor(30 * MIN, 5000);
  engine.set('g1', { phase: 'off' });
  await tickFor(1000);
  const rec = store.data.history[0];
  assert.ok(Math.abs(rec.controllers.a.wh! - 30) < 0.5, `tree ${rec.controllers.a.wh}`);
  assert.equal(rec.controllers.b.wh, undefined, "Garage doesn't report power");
  assert.match(showReport(rec, 'UTC').message, /Energy: 30 Wh\./);
  assert.match(showReport(rec, 'UTC', { price: 0.2, currency: 'USD' }).message, /Energy: 30 Wh \(about \$0\.01\)/);
  h.stop();
});

test('a rehearsal during a show keeps its record open, without counting its time', async () => {
  addGroup();
  const h = new ShowHistory(store, engine, devices);
  h.start();
  engine.set('g1', { phase: 'show' });
  await tickFor(MIN);
  devices.online.set('b', false);
  await tickFor(MIN);
  engine.set('g1', { phase: 'rehearsal' });
  await tickFor(5 * MIN);
  assert.equal(store.data.history[0].end, null);
  devices.online.set('b', true);
  engine.set('g1', { phase: 'show' });
  await tickFor(MIN);
  assert.equal(store.data.history.length, 1);
  assert.equal(store.data.history[0].end, null);
  const off = store.data.history[0].controllers.b.offlineSec;
  assert.ok(Math.abs(off - 60) <= 2, `offline ${off}: the rehearsal's 5 minutes don't count`);
  h.stop();
});

test('energy totals cover every recorded show', () => {
  const now = Date.parse('2026-12-31T12:00:00Z');
  const rec = (daysAgo: number, wh: number): ShowRecord => ({ id: String(daysAgo), groupId: 'g', group: 'G', start: new Date(now - daysAgo * 86_400_000).toISOString(), end: null, manual: false, controllers: { a: { name: 'A', resyncs: 0, offlineSec: 0, wh } } });
  const t = energyTotals([rec(1, 100), rec(10, 200), rec(60, 400), { ...rec(2, 0), controllers: {} }], now);
  assert.deepEqual(t, { week: 100, month: 300, all: 700, since: new Date(now - 60 * 86_400_000).toISOString() });
});

test('power helpers: watts, power limit, costs', () => {
  assert.equal(watts({ pwr: 2000 }, undefined), 10);
  assert.equal(watts({ pwr: 2000 }, 12), 24);
  assert.equal(watts({ pwr: 0 }, 5), null, 'brightness limiter off');
  assert.equal(watts(null, 5), null);
  assert.equal(atPowerLimit({ pwr: 1960, maxpwr: 2000 }), true);
  assert.equal(atPowerLimit({ pwr: 1200, maxpwr: 2000 }), false);
  assert.equal(atPowerLimit({ pwr: 1200, maxpwr: 0 }), false);
  assert.equal(fmtEnergy(840), '840 Wh');
  assert.equal(fmtEnergy(1234), '1.23 kWh');
  assert.equal(fmtCost(1500, { price: 0.3, currency: 'EUR' }, 'en-US'), '€0.45');
  assert.equal(fmtCost(1500, { price: null, currency: 'EUR' }, 'en-US'), null);
  assert.equal(fmtEnergyCost(1500, { price: 0.3, currency: 'USD' }, 'en-US'), '1.50 kWh (about $0.45)');
});

test('energy settings and controller voltage are validated', () => {
  assert.deepEqual(settingsPatch({ energy: { price: 0.155, currency: 'eur' } }).energy, { price: 0.155, currency: 'EUR' });
  assert.deepEqual(settingsPatch({ energy: { price: null } }).energy, { price: null, currency: 'USD' });
  assert.throws(() => settingsPatch({ energy: { price: -1 } }), /price/);
  assert.throws(() => settingsPatch({ energy: { currency: 'dollars' } }), /currency code/);
  assert.equal(volts(12), 12);
  assert.throws(() => volts(0), /voltage/);
});
