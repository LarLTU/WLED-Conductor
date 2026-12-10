// Controller health: hourly figures, restarts and weak Wi-Fi.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { AlertMessage } from '../server/alerts.js';
import { Health } from '../server/health.js';
import { EventLog } from '../server/log.js';
import { Store } from '../server/store.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 10, 18, 0);

type Info = { signal?: number; fps?: number; uptime?: number; pwr?: number };
let dir: string;
let store: Store;
let conns: Map<string, { online: boolean; info: Info | null }>;
let alerts: AlertMessage[];
let log: EventLog;
let health: Health;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'wledc-health-'));
  store = new Store(dir);
  store.data.controllers.push({ id: 'g', name: 'Garage', host: '192.168.1.76', addedAt: '', volts: 12 });
  conns = new Map([['g', { online: true, info: { signal: 80, fps: 40, uptime: 100, pwr: 1000 } }]]);
  alerts = [];
  log = new EventLog();
  health = new Health(store, { get: (id) => conns.get(id), nameOf: () => 'Garage' }, log, path.join(dir, 'health.json'), (m) => alerts.push(m));
});

afterEach(async () => {
  await store.flush().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

/** Sample every minute for `minutes`, from `from`, calling `each` first. */
function run(from: number, minutes: number, each?: (i: number) => void) {
  for (let i = 0; i < minutes; i++) {
    each?.(i);
    health.sample(from + i * MIN);
  }
}

test('hourly figures: signal, fps, watts and time online', () => {
  run(T0, 60, (i) => {
    const c = conns.get('g')!;
    c.online = i < 45;
    c.info!.signal = i < 30 ? 80 : 60;
    c.info!.uptime = 100 + i * 60;
  });
  const [h] = health.trends(T0 + HOUR).g;
  assert.equal(h.t, new Date(T0).toISOString());
  assert.equal(h.online, 0.75);
  assert.equal(h.signal, 73); // 30 at 80, 15 at 60
  assert.equal(h.signalMin, 60);
  assert.equal(h.fps, 40);
  assert.equal(h.watts, 12);
  assert.equal(h.restarts, 0);
});

test('restarts are counted from uptime going back, even across an outage; ones the conductor asked for are not', () => {
  run(T0, 3, (i) => (conns.get('g')!.info!.uptime = 1000 + i * 60));
  // A power cut: offline for 5 minutes, back with a fresh uptime.
  conns.get('g')!.online = false;
  run(T0 + 3 * MIN, 5);
  conns.get('g')!.online = true;
  conns.get('g')!.info!.uptime = 20;
  health.sample(T0 + 8 * MIN);
  assert.equal(health.trends(T0 + 9 * MIN).g[0].restarts, 1);
  // A settings fix restarts it: not counted.
  health.expectRestart('g', T0 + 9 * MIN);
  conns.get('g')!.info!.uptime = 5;
  health.sample(T0 + 10 * MIN);
  assert.equal(health.trends(T0 + 11 * MIN).g[0].restarts, 1);
  assert.equal(health.summary(T0 + 11 * MIN).g.restarts24h, 1);
});

test('three restarts in 12 hours raise one alert', () => {
  let up = 1000;
  for (let k = 0; k < 4; k++) {
    health.sample(T0 + k * HOUR);
    up = 10;
    conns.get('g')!.info!.uptime = up;
    health.sample(T0 + k * HOUR + MIN);
    conns.get('g')!.info!.uptime = 5000;
  }
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].title, /Garage keeps restarting/);
  assert.match(alerts[0].message, /restarted 3 times in the last 12 hours/);
  assert.ok(log.entries.some((e) => e.level === 'warn' && /restarted 3 times/.test(e.msg)));
});

test('a weak signal for 30 minutes is reported once, and again when it is good', () => {
  run(T0, 29, () => (conns.get('g')!.info!.signal = 20));
  assert.equal(alerts.length, 0);
  run(T0 + 29 * MIN, 5, () => (conns.get('g')!.info!.signal = 22));
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].message, /weak \(22%\) for 30 minutes/);
  assert.equal(health.summary(T0 + HOUR).g.weakSignal, true);
  run(T0 + HOUR, 9, () => (conns.get('g')!.info!.signal = 70));
  assert.equal(alerts.length, 1);
  health.sample(T0 + HOUR + 9 * MIN);
  assert.equal(alerts.length, 2);
  assert.equal(alerts[1].level, 'ok');
  assert.equal(health.summary(T0 + 2 * HOUR).g.weakSignal, false);
});

test('figures are kept for 7 days and survive a restart', async () => {
  run(T0, 2);
  health.sample(T0 + 8 * 24 * HOUR);
  assert.equal(health.trends(T0 + 8 * 24 * HOUR).g.length, 1, 'older hours dropped');
  await health.save();
  const again = new Health(store, { get: (id) => conns.get(id), nameOf: () => 'Garage' }, log, path.join(dir, 'health.json'));
  await again.load(T0 + 8 * 24 * HOUR);
  assert.deepEqual(again.trends(T0 + 8 * 24 * HOUR), health.trends(T0 + 8 * 24 * HOUR));
  // A controller that was removed is dropped.
  store.data.controllers = [];
  again.sample(T0 + 8 * 24 * HOUR + MIN);
  assert.deepEqual(again.trends(T0 + 8 * 24 * HOUR), {});
});

test('restarts are counted from the boot time: a fast restart loop, and one hidden by an outage', () => {
  const c = conns.get('g')!;
  c.info!.uptime = 100;
  health.sample(T0);
  // Uptime 100 s, ten minutes off, back with uptime 200 s: uptime never went down, but it restarted.
  c.online = false;
  run(T0 + MIN, 10);
  c.online = true;
  c.info!.uptime = 200;
  health.sample(T0 + 11 * MIN);
  assert.equal(health.summary(T0 + 12 * MIN).g.restarts24h, 1);
  // A loop restarting every 45 s: each restart the connection reports is counted, not one a minute.
  const events: ((id: string) => void)[] = [];
  const looping = new Health(store, { get: (id) => conns.get(id), nameOf: () => 'Garage', on: (_e, fn) => events.push(fn), off: () => {} }, log, null);
  c.info!.uptime = 40;
  looping.sample(T0);
  looping.start();
  looping['observe']('g', T0); // what the 'rebooted' handler does, without waiting for setImmediate
  for (let k = 1; k <= 8; k++) {
    c.info!.uptime = 5;
    looping['observe']('g', T0 + k * 45_000);
  }
  void looping.stop();
  assert.equal(events.length, 1);
  assert.equal(looping.summary(T0 + HOUR).g.restarts24h, 8);
});

test('a planned restart that takes minutes to come back is still not counted', () => {
  conns.get('g')!.info!.uptime = 1000;
  health.sample(T0);
  health.expectRestart('g', T0);
  conns.get('g')!.online = false;
  run(T0 + MIN, 4);
  conns.get('g')!.online = true;
  conns.get('g')!.info!.uptime = 10;
  health.sample(T0 + 5 * MIN);
  assert.equal(health.summary(T0 + 6 * MIN).g.restarts24h, 0);
});

test('the clock set back or far ahead keeps the hours in order and the file small; a broken file loads', async () => {
  health.sample(T0 + 2 * HOUR);
  health.sample(T0); // set back
  health.sample(T0 + 2 * HOUR + MIN);
  const hours = health.trends(T0 + 3 * HOUR).g.map((h) => h.t);
  assert.deepEqual(hours, [new Date(T0).toISOString(), new Date(T0 + 2 * HOUR).toISOString()]);
  // A moment far in the future, then back: that hour doesn't stay and block the pruning.
  health.sample(T0 + 400 * 24 * HOUR);
  health.sample(T0 + 3 * HOUR);
  assert.ok(health.trends(T0 + 400 * 24 * HOUR).g.length <= 1);
  // A file with missing figures and junk.
  const { writeFileSync } = await import('node:fs');
  writeFileSync(path.join(dir, 'health.json'), JSON.stringify({ g: { hours: [{ h: T0 }, null, { h: 'x' }], reboots: ['a', T0], weak: 'yes' } }));
  const again = new Health(store, { get: (id) => conns.get(id), nameOf: () => 'Garage' }, log, path.join(dir, 'health.json'));
  await again.load(T0 + HOUR);
  const [h] = again.trends(T0 + HOUR).g;
  assert.equal(h.online, null);
  assert.equal(h.restarts, 0);
  assert.equal(again.summary(T0 + HOUR).g.weakSignal, false);
});

test('a weak signal is not reported for a controller that is offline', () => {
  run(T0, 31, () => (conns.get('g')!.info!.signal = 20));
  assert.equal(health.summary(T0 + HOUR).g.weakSignal, true);
  conns.get('g')!.online = false;
  assert.equal(health.summary(T0 + HOUR).g.weakSignal, false);
});

test('a controller on Ethernet has no weak signal; a replaced controller starts afresh', () => {
  run(T0, 31, (i) => Object.assign(conns.get('g')!.info!, { signal: 20, uptime: 100 + i * 60 }));
  assert.equal(health.summary(T0 + HOUR).g.weakSignal, true);
  delete conns.get('g')!.info!.signal;
  conns.get('g')!.info!.uptime = 100 + 32 * 60;
  health.sample(T0 + 32 * MIN);
  assert.equal(health.summary(T0 + HOUR).g.weakSignal, false);
  // A replacement with a lower uptime isn't a restart.
  health.resetController('g');
  conns.get('g')!.info!.uptime = 3;
  health.sample(T0 + 33 * MIN);
  assert.equal(health.summary(T0 + HOUR).g.restarts24h, 0);
});
