// Show-engine tests with fake controllers and a mocked clock.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { DEFAULT_SCHEDULE, type Group, type Season, type ShowStep } from '../shared/types.js';
import { Conductor } from '../server/conductor.js';
import type { Devices } from '../server/devices.js';
import { EventLog } from '../server/log.js';
import { Store } from '../server/store.js';

type Body = Record<string, unknown>;

const PRESETS: Record<string, Body> = {
  '0': {},
  '1': { n: 'Red', on: true },
  '2': { n: 'Green', on: true },
  '3': { n: 'Blue', on: true },
  '6': { n: 'Show', on: true, playlist: { ps: [1, 2], dur: [100, 100] } },
  '8': { n: 'Off', on: false },
};

/** Behaves like a WLED controller for the parts the conductor uses. */
class FakeConn {
  online = true;
  stateAt = 0;
  segIds = [0];
  rawPresets: Record<string, Body> | null = PRESETS;
  presets = Object.entries(PRESETS)
    .filter(([k]) => k !== '0')
    .map(([k, v]) => ({ id: Number(k), name: String(v.n), playlist: !!v.playlist }));
  state = { on: false, bri: 128, ps: -1, pl: -1, segCount: 1, look: {} as never };
  sent: Body[] = [];
  constructor(private devices: FakeDevices) {}

  async send(body: Body) {
    if (!this.online) throw new Error('offline');
    this.sent.push(body);
    const s = this.state;
    if (typeof body.on === 'boolean') s.on = body.on;
    if (typeof body.bri === 'number') {
      s.bri = body.bri;
      if (body.bri > 0 && body.on === undefined) s.on = true; // WLED: a bare brightness turns the lights on
    }
    if (typeof body.ps === 'number') {
      const p = PRESETS[String(body.ps)];
      if (p) {
        const pl = p.playlist as { ps: number[] } | undefined;
        s.pl = pl ? body.ps : -1;
        s.ps = pl ? pl.ps[0] : body.ps;
        if (p.on === false) s.on = false;
      }
    }
    this.stateAt = Date.now();
    this.devices.emit('state');
  }

  /** Someone changes it in the WLED app. */
  tamper(change: Partial<FakeConn['state']>) {
    Object.assign(this.state, change);
    this.stateAt = Date.now();
  }
}

class FakeDevices extends EventEmitter {
  conns = new Map<string, FakeConn>();
  add(id: string, online = true) {
    const c = new FakeConn(this);
    c.online = online;
    this.conns.set(id, c);
    return c;
  }
  get(id: string) {
    return this.conns.get(id);
  }
  nameOf(id: string) {
    return id;
  }
  setOnline(id: string, online: boolean) {
    this.conns.get(id)!.online = online;
    this.emit(online ? 'online' : 'offline', id);
  }
}

// 12:00 local time on a December day.
const NOON = new Date(2026, 11, 7, 12, 0, 0).getTime();

let store: Store;
let dataDir: string;
let devices: FakeDevices;
let conductor: Conductor;

const steps = (...list: [number, number][]): ShowStep[] => list.map(([presetId, duration], i) => ({ id: `s${i}`, presetId, duration }));

function addGroup(over: Partial<Group>): Group {
  const g: Group = {
    id: 'g1',
    name: 'Test',
    controllerIds: [...devices.conns.keys()],
    steps: steps([1, 60], [2, 60], [3, 60]),
    schedule: { ...DEFAULT_SCHEDULE, mode: 'times', startTime: '11:00', stopTime: '23:00', startOffsetMin: 0, stopOffsetMin: 0 },
    offAction: { type: 'preset', presetId: 8 },
    brightness: null,
    checkInterval: 10,
    enabled: true,
    createdAt: new Date().toISOString(),
    presetMap: {},
    seasons: [],
    resumeAfterMin: null,
    setupDone: true,
    ...over,
  };
  store.data.groups.push(g);
  return g;
}

/** Advance the mocked clock in small slices, letting promises settle in between. */
async function advance(ms: number) {
  for (let t = 0; t < ms; t += 50) {
    mock.timers.tick(Math.min(50, ms - t));
    await new Promise((r) => setImmediate(r));
  }
}

const rt = () => conductor.runtime().g1;

beforeEach(() => {
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: NOON });
  dataDir = mkdtempSync(path.join(tmpdir(), 'wledc-'));
  store = new Store(dataDir);
  devices = new FakeDevices();
  conductor = new Conductor(store, devices as unknown as Devices, new EventLog());
});

afterEach(async () => {
  conductor.stop();
  mock.timers.reset();
  await store.flush().catch(() => {});
  rmSync(dataDir, { recursive: true, force: true });
});

test('off command reaches controllers that were offline when the show ended, and ones that reboot later', async () => {
  const a = devices.add('a');
  const b = devices.add('b', false);
  addGroup({ schedule: { ...DEFAULT_SCHEDULE, mode: 'times', startTime: '20:00', stopTime: '21:00', startOffsetMin: 0, stopOffsetMin: 0 } });
  conductor.start();
  await advance(100);
  assert.deepEqual(a.sent, [{ ps: 8, udpn: { nn: true } }]);
  assert.equal(b.sent.length, 0);

  devices.setOnline('b', true);
  await advance(300);
  assert.deepEqual(b.sent, [{ ps: 8, udpn: { nn: true } }]);

  // Not repeated while it stays online...
  await advance(5000);
  assert.equal(a.sent.length, 1);
  assert.equal(b.sent.length, 1);

  // ...but sent again after it reboots.
  devices.setOnline('b', false);
  devices.setOnline('b', true);
  await advance(300);
  assert.equal(b.sent.length, 2);
});

test('master brightness is not sent after the show is stopped', async () => {
  const a = devices.add('a');
  addGroup({ brightness: 100, schedule: { ...DEFAULT_SCHEDULE, mode: 'manual', startTime: '11:00', stopTime: '23:00', startOffsetMin: 0, stopOffsetMin: 0 } });
  conductor.start();
  await advance(100);
  conductor.startNow('g1');
  await advance(200);
  conductor.stopNow('g1');
  await advance(2000);
  assert.equal(rt().phase, 'off');
  assert.equal(a.state.on, false, 'lights stay off');
  const offAt = a.sent.findIndex((b) => b.ps === 8);
  assert.ok(offAt >= 0, 'off was sent');
  assert.ok(!a.sent.slice(offAt).some((b) => b.bri !== undefined), 'no brightness after the off');
});

test('a preset that turns the lights off is not combined with on:true or brightness', async () => {
  const a = devices.add('a');
  addGroup({ brightness: 100, steps: steps([8, 60]) });
  conductor.start();
  await advance(30_000);
  assert.ok(a.sent.every((b) => b.on === undefined && b.bri === undefined), JSON.stringify(a.sent));
  assert.equal(a.sent.length, 1, 'no re-sync loop');
});

test('a hold placed during "Start show now" is released when the scheduled show starts', async () => {
  devices.add('a');
  addGroup({ schedule: { ...DEFAULT_SCHEDULE, mode: 'times', startTime: '12:01', stopTime: '23:00', startOffsetMin: 0, stopOffsetMin: 0 } });
  conductor.start();
  await advance(100);
  conductor.startNow('g1');
  conductor.manual('g1', { type: 'preset', presetId: 3 });
  assert.equal(rt().phase, 'hold');
  await advance(70_000);
  assert.equal(rt().phase, 'show');
  assert.equal(rt().hold, null);
  assert.equal(rt().playingManually, false, 'the scheduled show takes over');
});

test('a hold placed during a scheduled show survives schedule edits and is released the next night', async () => {
  devices.add('a');
  const g = addGroup({});
  conductor.start();
  await advance(100);
  conductor.hold('g1', 'Paused by user');
  store.update(() => (g.schedule = { ...g.schedule, startTime: '11:30' }));
  await advance(2000);
  assert.equal(rt().phase, 'hold');
  // Next day, just after the show starts
  mock.timers.setTime(new Date(2026, 11, 8, 11, 30, 5).getTime());
  await advance(1100);
  assert.equal(rt().phase, 'show');
});

test('playlist steps are verified and re-synced', async () => {
  const a = devices.add('a');
  addGroup({ steps: steps([6, 600]) });
  conductor.start();
  await advance(5000);
  assert.equal(rt().inSync.a, true);
  const before = a.sent.length;
  a.tamper({ ps: 2, pl: -1 });
  await advance(12_000);
  assert.ok(a.sent.length > before, 'playlist re-sent');
  assert.equal(a.state.pl, 6);
});

test('Stop on a manually started show that is on hold runs the end action', async () => {
  const a = devices.add('a');
  addGroup({ schedule: { ...DEFAULT_SCHEDULE, mode: 'manual', startTime: '11:00', stopTime: '23:00', startOffsetMin: 0, stopOffsetMin: 0 } });
  conductor.start();
  await advance(100);
  conductor.startNow('g1');
  conductor.manual('g1', { type: 'preset', presetId: 3 });
  await advance(100);
  conductor.stopNow('g1');
  await advance(500);
  assert.equal(rt().phase, 'off');
  assert.equal(a.state.ps, 8);
  assert.equal(a.state.on, false);
});

test('"Lights off" turns the power off even when the show ends with a preset that has the lights on', async () => {
  const a = devices.add('a');
  const b = devices.add('b');
  addGroup({ offAction: { type: 'preset', presetId: 1 } }); // like a "Daytime" preset with the lights on
  conductor.start();
  await advance(500);
  conductor.hold('g1', 'Paused by user');
  const before = a.sent.length;
  conductor.lightsOff('g1');
  await advance(500);
  assert.equal(rt().phase, 'hold');
  assert.equal(rt().hold?.reason, 'Lights off');
  assert.equal(rt().hold?.powerOff, true);
  assert.equal(rt().hold?.resumesAt, null);
  for (const c of [a, b]) assert.equal(c.state.on, false);
  assert.deepEqual(a.sent.slice(before), [{ on: false, udpn: { nn: true } }], 'power off, not the end preset');

  // A controller that reboots is turned off too, not given the end preset.
  const bBefore = b.sent.length;
  devices.setOnline('b', false);
  b.tamper({ on: true });
  devices.setOnline('b', true);
  await advance(1000);
  assert.equal(b.state.on, false);
  assert.deepEqual(b.sent.slice(bBefore), [{ on: false, udpn: { nn: true } }]);
});

test('the setup list is done once the conductor is on with everything in place, and stays done', async () => {
  devices.add('a');
  store.data.settings = { ...store.data.settings, latitude: null, longitude: null };
  const g = addGroup({ setupDone: false, schedule: { ...DEFAULT_SCHEDULE, mode: 'sun' } });
  conductor.start();
  await advance(1500);
  assert.equal(g.setupDone, false, 'sunset needs a location');
  store.update(() => (g.schedule = { ...DEFAULT_SCHEDULE, mode: 'manual' }));
  await advance(1500);
  assert.equal(g.setupDone, true);
  store.update(() => Object.assign(g, { enabled: false, controllerIds: [] }));
  await advance(1500);
  assert.equal(g.setupDone, true);
});

test('Stop runs the end preset; "Lights off" afterwards switches to power off', async () => {
  const a = devices.add('a');
  addGroup({ offAction: { type: 'preset', presetId: 1 } });
  conductor.start();
  await advance(500);
  conductor.stopNow('g1');
  await advance(500);
  assert.equal(rt().hold?.reason, 'Stopped by user');
  assert.equal(rt().hold?.stopped, true);
  assert.equal(rt().hold?.powerOff, false);
  assert.deepEqual(a.sent.at(-1), { ps: 1, udpn: { nn: true } });
  assert.equal(a.state.on, true, 'the end preset keeps the lights on');
  assert.equal(rt().hold?.endPreset, 1);
  // Editing the end action afterwards changes nothing on the lights, so the card keeps naming what is on.
  store.update((d) => (d.groups[0].offAction = { type: 'power-off' }));
  await advance(500);
  assert.equal(rt().hold?.endPreset, 1);
  assert.equal(a.state.on, true);
  conductor.lightsOff('g1');
  await advance(500);
  assert.equal(rt().hold?.endPreset, null);
  assert.deepEqual(a.sent.at(-1), { on: false, udpn: { nn: true } });
  assert.equal(a.state.on, false);
});

test('"Lights off" outside show hours keeps the lights off until the next show starts', async () => {
  const a = devices.add('a');
  addGroup({ offAction: { type: 'preset', presetId: 1 }, schedule: { ...DEFAULT_SCHEDULE, mode: 'times', startTime: '12:02', stopTime: '23:00', startOffsetMin: 0, stopOffsetMin: 0 } });
  conductor.start();
  await advance(500);
  assert.equal(rt().phase, 'off');
  assert.deepEqual(a.sent, [{ ps: 1, udpn: { nn: true } }]);
  conductor.lightsOff('g1');
  await advance(60_000);
  assert.equal(rt().phase, 'hold');
  assert.equal(a.state.on, false);
  assert.ok(!a.sent.slice(1).some((x) => x.ps === 1), 'the end preset is not sent again');
  await advance(70_000); // past 12:02
  assert.equal(rt().phase, 'show');
  assert.equal(rt().hold, null);
  assert.equal(a.state.on, true);
});

test('Resume after "Lights off" hands the lights back to the show', async () => {
  const a = devices.add('a');
  addGroup({});
  conductor.start();
  await advance(500);
  conductor.lightsOff('g1');
  await advance(500);
  assert.equal(a.state.on, false);
  conductor.resume('g1');
  await advance(500);
  assert.equal(rt().phase, 'show');
  assert.equal(a.state.on, true);
});

test('"Lights off" on a group whose conductor is off turns the power off and leaves its pause alone', async () => {
  const a = devices.add('a');
  a.state.on = true;
  const g = addGroup({ offAction: { type: 'preset', presetId: 1 } });
  conductor.start();
  await advance(500);
  conductor.hold('g1', 'Paused by user');
  store.update(() => (g.enabled = false));
  await advance(1100);
  const sent = a.sent.length;
  conductor.lightsOff('g1');
  await advance(500);
  assert.equal(rt().hold?.reason, 'Paused by user');
  assert.deepEqual(a.sent.slice(sent), [{ on: false, udpn: { nn: true } }]);
});

test('Stop after "Lights off" keeps the lights off', async () => {
  const a = devices.add('a');
  addGroup({ offAction: { type: 'preset', presetId: 1 }, schedule: { ...DEFAULT_SCHEDULE, mode: 'manual' } });
  conductor.start();
  conductor.startNow('g1');
  await advance(500);
  conductor.lightsOff('g1');
  await advance(500);
  const sent = a.sent.length;
  conductor.stopNow('g1');
  await advance(2000);
  assert.equal(rt().hold?.reason, 'Lights off');
  assert.equal(a.state.on, false);
  assert.equal(a.sent.length, sent, 'the end preset is not sent');
  // Start show now still works from here.
  conductor.startNow('g1');
  await advance(500);
  assert.equal(rt().phase, 'show');
  assert.equal(a.state.on, true);
});

test('turning the power off by hand after Stop keeps a rebooted controller off too', async () => {
  const a = devices.add('a');
  addGroup({ offAction: { type: 'preset', presetId: 1 } });
  conductor.start();
  await advance(500);
  conductor.stopNow('g1');
  await advance(500);
  conductor.manual('g1', { type: 'power', on: false });
  await advance(500);
  assert.equal(rt().hold?.powerOff, true);
  const sent = a.sent.length;
  devices.setOnline('a', false);
  a.tamper({ on: true });
  devices.setOnline('a', true);
  await advance(1000);
  assert.deepEqual(a.sent.slice(sent), [{ on: false, udpn: { nn: true } }]);
});

test('"Lights off" is kept after a restart; Pause changes nothing; a preset by hand ends it', async () => {
  const a = devices.add('a');
  addGroup({ offAction: { type: 'preset', presetId: 1 } });
  conductor.start();
  await advance(500);
  conductor.lightsOff('g1');
  await advance(500);
  conductor.stop();
  a.tamper({ on: true }); // switched on while the conductor was down
  const sent = a.sent.length;
  // A restart: a new engine on the same saved state.
  conductor = new Conductor(store, devices as unknown as Devices, new EventLog());
  conductor.start();
  await advance(500);
  assert.equal(rt().hold?.powerOff, true);
  assert.deepEqual(a.sent.slice(sent), [{ on: false, udpn: { nn: true } }]);

  conductor.hold('g1', 'Paused by user');
  assert.equal(rt().hold?.reason, 'Lights off');

  conductor.manual('g1', { type: 'preset', presetId: 2 });
  await advance(30_000);
  assert.equal(rt().hold?.reason, 'Manual control');
  assert.equal(rt().hold?.powerOff, false);
  assert.equal(a.state.on, true, 'the conductor leaves the preset set by hand alone');
  assert.equal(a.state.ps, 2);
});

test('a rehearsal during "Lights off" ends with the power off, not the end preset', async () => {
  const a = devices.add('a');
  addGroup({ offAction: { type: 'preset', presetId: 1 } });
  conductor.start();
  await advance(500);
  conductor.lightsOff('g1');
  await advance(500);
  conductor.rehearse('g1', { stepSec: 5 });
  await advance(16_000);
  assert.equal(rt().phase, 'hold');
  assert.equal(rt().hold?.reason, 'Lights off');
  assert.equal(a.state.on, false);
  assert.deepEqual(a.sent.at(-1), { on: false, udpn: { nn: true } });
});

test('pressing "Lights off" again keeps its start time, so the next show still releases it', async () => {
  devices.add('a');
  addGroup({ schedule: { ...DEFAULT_SCHEDULE, mode: 'times', startTime: '13:00', stopTime: '23:00', startOffsetMin: 0, stopOffsetMin: 0 } });
  conductor.start();
  conductor.lightsOff('g1');
  const since = rt().hold?.since;
  await advance(60_000);
  conductor.lightsOff('g1');
  assert.equal(rt().hold?.since, since);
});

test('Start show now from a pause or "Lights off" during show hours plays the scheduled show, not one started by hand', async () => {
  for (const [mode, how] of [['times', 'lights off'], ['always', 'lights off'], ['times', 'pause']] as const) {
    const a = devices.add('a');
    const g = addGroup({ schedule: { ...DEFAULT_SCHEDULE, mode, startTime: '11:00', stopTime: '23:00', startOffsetMin: 0, stopOffsetMin: 0 } });
    conductor.start();
    await advance(70_000); // on step 2
    if (how === 'pause') conductor.hold('g1', 'Paused by user');
    else conductor.lightsOff('g1');
    await advance(500);
    conductor.startNow('g1');
    await advance(500);
    assert.equal(rt().phase, 'show', `${mode} ${how}`);
    assert.equal(rt().playingManually, false, `${mode} ${how}`);
    assert.equal(rt().stepIndex, 0, `${mode} ${how}`);
    assert.equal(a.state.on, true, `${mode} ${how}`);
    conductor.stop();
    store.data.groups = store.data.groups.filter((x) => x !== g);
    delete store.data.runtime.g1;
    devices.conns.clear();
    conductor = new Conductor(store, devices as unknown as Devices, new EventLog());
  }
});

test('turning the conductor off during a rehearsal from "Lights off" turns the power off', async () => {
  const a = devices.add('a');
  const g = addGroup({ offAction: { type: 'preset', presetId: 1 } });
  conductor.start();
  await advance(500);
  conductor.lightsOff('g1');
  await advance(500);
  conductor.rehearse('g1', { stepSec: 10 });
  await advance(500);
  assert.equal(a.state.on, true);
  store.update(() => (g.enabled = false));
  await advance(1500);
  assert.equal(rt().phase, 'disabled');
  assert.equal(a.state.on, false);
  assert.deepEqual(a.sent.at(-1), { on: false, udpn: { nn: true } });
});

test('a preset missing on one controller is not re-sent over and over', async () => {
  const a = devices.add('a');
  addGroup({ steps: steps([5, 600]) });
  conductor.start();
  await advance(60_000);
  assert.equal(a.sent.length, 1);
  assert.equal(rt().inSync.a, false);
  assert.match(rt().notes.a, /missing/);
});

test('a controller that comes back mid-show is re-synced right away', async () => {
  const a = devices.add('a');
  addGroup({});
  conductor.start();
  await advance(5000);
  a.tamper({ on: false });
  await advance(1000); // re-synced (first time, so no interval to wait for)
  assert.equal(a.state.on, true);
  // Reboots 1 s later: within the 10 s re-sync interval, but it must be fixed anyway.
  devices.setOnline('a', false);
  a.tamper({ on: false, ps: 8 });
  await advance(500);
  devices.setOnline('a', true);
  await advance(3500); // settle time only
  assert.equal(a.state.on, true);
  assert.equal(a.state.ps, 1);
});

test('editing step durations keeps the current step playing without re-sending it', async () => {
  const a = devices.add('a');
  const g = addGroup({ schedule: { ...DEFAULT_SCHEDULE, mode: 'manual', startTime: '11:00', stopTime: '23:00', startOffsetMin: 0, stopOffsetMin: 0 } });
  conductor.start();
  conductor.startNow('g1');
  await advance(70_000); // on step 2
  assert.equal(rt().stepIndex, 1);
  const sent = a.sent.length;
  const ref = conductor.currentStepRef('g1');
  store.update(() => (g.steps = [{ ...g.steps[0], duration: 300 }, g.steps[1], g.steps[2]]));
  conductor.stepsEdited('g1', ref);
  await advance(2000);
  assert.equal(rt().stepIndex, 1);
  assert.equal(a.sent.length, sent);
});

test('skip when the show is not running is a 400, not a server error', () => {
  devices.add('a');
  addGroup({ enabled: false });
  conductor.start();
  assert.throws(() => conductor.skip('g1', { delta: 1 }), (e: Error & { statusCode?: number }) => e.statusCode === 400);
});

test('a schedule edit that moves the start past the hold does not release it', async () => {
  devices.add('a');
  const g = addGroup({});
  conductor.start();
  await advance(100);
  conductor.hold('g1', 'Paused by user');
  await advance(10 * 60_000); // 12:10
  store.update(() => (g.schedule = { ...g.schedule, startTime: '12:05' }));
  conductor.scheduleEdited(['g1']);
  await advance(2000);
  assert.equal(rt().phase, 'hold');
});

test('Stop during show hours keeps late-arriving controllers off', async () => {
  const a = devices.add('a');
  const b = devices.add('b', false);
  addGroup({});
  conductor.start();
  await advance(5000);
  conductor.stopNow('g1');
  await advance(500);
  assert.equal(rt().phase, 'hold');
  assert.equal(a.state.ps, 8);
  b.tamper({ on: true, ps: 3 }); // boots into something
  devices.setOnline('b', true);
  await advance(500);
  assert.equal(b.state.ps, 8);
  assert.equal(b.state.on, false);
});

test('a controller that reboots quickly during the day gets the off command again', async () => {
  const a = devices.add('a');
  addGroup({ schedule: { ...DEFAULT_SCHEDULE, mode: 'times', startTime: '20:00', stopTime: '21:00', startOffsetMin: 0, stopOffsetMin: 0 } });
  conductor.start();
  await advance(500);
  assert.equal(a.sent.length, 1);
  a.tamper({ on: true, ps: -1 }); // boot state; never counted as offline
  devices.emit('rebooted', 'a');
  await advance(500);
  assert.equal(a.sent.length, 2);
  assert.equal(a.state.on, false);
});

test('an error in a tick listener (history, alerts) never stops the show', async () => {
  const a = devices.add('a');
  addGroup({});
  const log = (conductor as unknown as { log: EventLog }).log;
  conductor.on('tick', () => {
    throw new Error('boom');
  });
  conductor.start();
  await advance(100);
  assert.deepEqual(a.sent[0], { on: true, ps: 1, udpn: { nn: true } });
  await advance(61_000);
  assert.deepEqual(a.sent.at(-1), { on: true, ps: 2, udpn: { nn: true } }, 'steps keep changing');
  assert.equal(log.entries.filter((e) => e.level === 'error').length, 1, 'logged once, not every second');
});

test('one failing tick listener does not stop the others', async () => {
  devices.add('a');
  addGroup({});
  let calls = 0;
  conductor.on('tick', () => {
    throw new Error('history broke');
  });
  conductor.on('tick', () => calls++);
  conductor.start();
  await advance(5000);
  assert.ok(calls >= 5, `second listener ran ${calls} times`);
});

test('preset numbering per controller: overrides and offsets are sent, checked and used for the off preset', async () => {
  const a = devices.add('a');
  const b = devices.add('b');
  const g = addGroup({ presetMap: { b: { offset: 0, overrides: { '1': 3, '8': 8 } } } });
  conductor.start();
  await advance(100);
  assert.deepEqual(a.sent[0], { on: true, ps: 1, udpn: { nn: true } });
  assert.deepEqual(b.sent[0], { on: true, ps: 3, udpn: { nn: true } }, 'Garage loads its own preset 3 for show preset 1');
  await advance(15_000);
  assert.equal(b.sent.length, 1, 'preset 3 counts as in step, so no re-sync');
  assert.equal(rt().inSync.b, true);

  // An offset that points at a preset the controller doesn't have: noted, not resent.
  g.presetMap = { b: { offset: 10, overrides: {} } };
  conductor.reapply('g1');
  await advance(15_000);
  assert.deepEqual(b.sent.at(-1), { on: true, ps: 11, udpn: { nn: true } });
  assert.equal(rt().notes.b, 'Preset 11 is missing');

  // The off preset is mapped too.
  g.presetMap = { b: { offset: 0, overrides: { '8': 2 } } };
  conductor.stopNow('g1');
  await advance(100);
  assert.deepEqual(a.sent.at(-1), { ps: 8, udpn: { nn: true } });
  assert.deepEqual(b.sent.at(-1), { ps: 2, udpn: { nn: true } });
});

// ------------------------------------------------------------------ seasons

const xmas = (over: Partial<Season> = {}): Season => ({ id: 'xmas', name: 'Christmas', dateFrom: '12-01', dateTo: '12-31', steps: [{ id: 'x0', presetId: 3, duration: 60 }, { id: 'x1', presetId: 2, duration: 60 }], ...over });

test('a season plays its own steps on its dates, the everyday steps on other dates', async () => {
  const a = devices.add('a');
  const g = addGroup({ seasons: [xmas()] });
  conductor.start();
  await advance(500);
  // 11:00 → 12:00 is 60 steps of 60 s: an even number, so step 1 of the season.
  assert.equal(rt().seasonId, 'xmas');
  assert.equal(rt().presetId, 3);
  assert.equal(a.state.ps, 3);

  store.update(() => (g.seasons = [xmas({ dateFrom: '10-01', dateTo: '10-31' })]));
  conductor.stepsEdited('g1', conductor.currentStepRef('g1'));
  await advance(500);
  assert.equal(rt().seasonId, null);
  assert.equal(rt().presetId, 1); // everyday: 60 steps into a 3-step loop → step 1
  assert.equal(a.state.ps, 1);
});

test('a season with no steps is skipped; overlapping seasons: the first in the list wins', async () => {
  devices.add('a');
  addGroup({ seasons: [xmas({ id: 'empty', name: 'Empty', steps: [] }), xmas({ id: 'late', name: 'Late Dec', dateFrom: '12-05', dateTo: '12-24' }), xmas()] });
  conductor.start();
  await advance(500);
  assert.equal(rt().seasonId, 'late');
});

test('a season with its own show times runs the show on its dates, with the everyday steps if it has none', async () => {
  const a = devices.add('a');
  const g = addGroup({
    schedule: { ...DEFAULT_SCHEDULE, mode: 'times', startTime: '13:00', stopTime: '23:00', startOffsetMin: 0, stopOffsetMin: 0 },
    seasons: [xmas({ id: 'early', name: 'Early December', dateFrom: '12-01', dateTo: '12-10', steps: [], schedule: { ...DEFAULT_SCHEDULE, mode: 'times', startTime: '11:00', stopTime: '23:00' } })],
  });
  conductor.start();
  await advance(500);
  assert.equal(rt().phase, 'show');
  assert.equal(rt().seasonId, 'early');
  assert.equal(rt().presetId, 1); // the everyday steps: 60 steps into a 3-step loop
  assert.equal(a.state.ps, 1);

  // Moved to later in the month: today is back to the usual 13:00 start.
  store.update(() => (g.seasons[0].dateFrom = '12-20'));
  store.update(() => (g.seasons[0].dateTo = '12-31'));
  conductor.tick();
  await advance(500);
  assert.equal(rt().phase, 'off');
  assert.equal(rt().nextStart, new Date(2026, 11, 7, 13, 0).toISOString());
});

test('next/prev and jump use the season steps', async () => {
  devices.add('a');
  addGroup({ seasons: [xmas()] });
  conductor.start();
  await advance(500);
  conductor.skip('g1', { index: 1 });
  await advance(200);
  assert.equal(rt().stepIndex, 1);
  assert.equal(rt().presetId, 2);
  // The everyday show has 3 steps, but this season has 2.
  assert.throws(() => conductor.skip('g1', { index: 2 }), (e: Error & { statusCode?: number }) => e.statusCode === 400 && /Unknown step/.test(e.message));
  conductor.skip('g1', { delta: 1 });
  await advance(200);
  assert.equal(rt().stepIndex, 0); // wrapped
});

test('editing a season step keeps it playing without re-sending', async () => {
  const a = devices.add('a');
  const g = addGroup({ seasons: [xmas()], schedule: { ...DEFAULT_SCHEDULE, mode: 'manual', startTime: '11:00', stopTime: '23:00', startOffsetMin: 0, stopOffsetMin: 0 } });
  conductor.start();
  conductor.startNow('g1');
  await advance(70_000);
  assert.equal(rt().stepIndex, 1);
  const sent = a.sent.length;
  const ref = conductor.currentStepRef('g1');
  store.update(() => (g.seasons[0].steps = [{ ...g.seasons[0].steps[0], duration: 300 }, g.seasons[0].steps[1]]));
  conductor.stepsEdited('g1', ref);
  await advance(2000);
  assert.equal(rt().stepIndex, 1);
  assert.equal(a.sent.length, sent);
});

test('a show that runs past midnight keeps the season it started with', async () => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 31, 23, 59, 0).getTime() });
  devices.add('a');
  addGroup({ seasons: [xmas()], schedule: { ...DEFAULT_SCHEDULE, mode: 'times', startTime: '17:00', stopTime: '02:00', startOffsetMin: 0, stopOffsetMin: 0 } });
  conductor.start();
  await advance(500);
  assert.equal(rt().seasonId, 'xmas');
  await advance(120_000); // 00:01 on January 1st
  assert.equal(new Date().getDate(), 1);
  assert.equal(rt().phase, 'show');
  assert.equal(rt().seasonId, 'xmas');
});

// ------------------------------------------------------------- resume timer

test('the resume timer ends a pause, counted from the last manual change', async () => {
  const a = devices.add('a');
  addGroup({ resumeAfterMin: 15, schedule: { ...DEFAULT_SCHEDULE, mode: 'always' } });
  conductor.start();
  await advance(500);
  conductor.hold('g1', 'Paused by user');
  await advance(10 * 60_000);
  conductor.manual('g1', { type: 'preset', presetId: 2 }); // restarts the timer
  assert.equal(rt().phase, 'hold');
  const resumesAt = Date.parse(rt().hold!.resumesAt!);
  assert.ok(Math.abs(resumesAt - (Date.now() + 15 * 60_000)) < 1000, 'resumes 15 min after the manual change');
  await advance(14 * 60_000);
  assert.equal(rt().phase, 'hold');
  const before = a.sent.length;
  await advance(70_000);
  assert.equal(rt().phase, 'show');
  assert.ok(a.sent.slice(before).some((b) => b.ps === rt().presetId), 'the show sent its own preset again');
});

test('the resume timer does not restart a stopped show, and is off by default', async () => {
  devices.add('a');
  const g = addGroup({ resumeAfterMin: 15, schedule: { ...DEFAULT_SCHEDULE, mode: 'always' } });
  conductor.start();
  await advance(500);
  conductor.stopNow('g1');
  assert.equal(rt().hold?.resumesAt, null);
  await advance(20 * 60_000);
  assert.equal(rt().phase, 'hold');

  conductor.resume('g1');
  store.update(() => (g.resumeAfterMin = null));
  conductor.hold('g1', 'Paused by user');
  assert.equal(rt().hold?.resumesAt, null);
  await advance(20 * 60_000);
  assert.equal(rt().phase, 'hold');
});

// ------------------------------------------------------------- a pause ends with its show

const UNTIL_1210 = { ...DEFAULT_SCHEDULE, mode: 'times' as const, startTime: '11:00', stopTime: '12:10', startOffsetMin: 0, stopOffsetMin: 0 };

test('a paused show ends at its usual time and the lights go off', async () => {
  for (const how of ['pause', 'manual'] as const) {
    store.data.groups = [];
    store.data.runtime = {};
    mock.timers.setTime(NOON);
    const a = devices.add('a');
    addGroup({ schedule: UNTIL_1210 });
    conductor.start();
    await advance(500);
    if (how === 'pause') conductor.hold('g1', 'Paused by user');
    else conductor.manual('g1', { type: 'preset', presetId: 3 });
    await advance(100);
    assert.equal(rt().hold?.endsAt, new Date(2026, 11, 7, 12, 10).toISOString());
    await advance(9 * 60_000);
    assert.equal(rt().phase, 'hold', 'still paused before closing time');
    assert.equal(a.state.on, true);
    await advance(62_000);
    assert.equal(rt().phase, 'off', how);
    assert.equal(rt().hold, null);
    assert.equal(a.state.on, false, 'lights off');
    conductor.stop();
  }
});

test('a pause ends with its show after a restart that missed the end', async () => {
  const a = devices.add('a');
  addGroup({ schedule: UNTIL_1210 });
  conductor.start();
  await advance(500);
  conductor.hold('g1', 'Paused by user');
  await advance(100);
  conductor.stop();
  mock.timers.setTime(new Date(2026, 11, 7, 13, 0).getTime());
  conductor = new Conductor(store, devices as unknown as Devices, new EventLog());
  conductor.start();
  await advance(500);
  assert.equal(rt().phase, 'off');
  assert.equal(a.state.on, false);
});

test('a change made by hand outside show hours stays until the next show', async () => {
  const a = devices.add('a');
  addGroup({ schedule: { ...UNTIL_1210, startTime: '13:00', stopTime: '14:00' } });
  conductor.start();
  await advance(500);
  conductor.manual('g1', { type: 'preset', presetId: 3 });
  assert.equal(rt().hold?.endsAt, null);
  await advance(20 * 60_000);
  assert.equal(rt().phase, 'hold');
  assert.equal(a.state.ps, 3);
});

test('editing the schedule or skipping the night does not end a pause early, but it still ends when the show would have', async () => {
  const a = devices.add('a');
  const g = addGroup({ schedule: UNTIL_1210 });
  conductor.start();
  await advance(500);
  conductor.hold('g1', 'Paused by user');
  await advance(100);
  store.update(() => (g.schedule = { ...UNTIL_1210, startTime: '20:00', stopTime: '21:00' }));
  conductor.scheduleEdited(['g1']);
  await advance(2000);
  assert.equal(rt().phase, 'hold');
  assert.equal(a.state.on, true);
  await advance(10 * 60_000);
  assert.equal(rt().phase, 'off');
  assert.equal(a.state.on, false);
});

test('a clock that is wrong at startup does not end a pause', async () => {
  devices.add('a');
  addGroup({ schedule: UNTIL_1210 });
  conductor.start();
  await advance(500);
  conductor.hold('g1', 'Paused by user');
  await advance(100);
  conductor.stop();
  // Back up with the clock an hour or more behind, before the show; then the time is set right.
  mock.timers.setTime(new Date(2026, 11, 7, 10, 30).getTime());
  conductor = new Conductor(store, devices as unknown as Devices, new EventLog());
  conductor.start();
  await advance(2000);
  assert.equal(rt().phase, 'hold');
  mock.timers.setTime(NOON + 60_000);
  await advance(2000);
  assert.equal(rt().phase, 'hold');
});

test('lights switched off by hand stay off at closing time instead of the end preset turning them on', async () => {
  const a = devices.add('a');
  addGroup({ schedule: UNTIL_1210, offAction: { type: 'preset', presetId: 3 } }); // a preset with lights on
  conductor.start();
  await advance(500);
  conductor.manual('g1', { type: 'power', on: false });
  await advance(11 * 60_000);
  assert.equal(a.state.on, false);
  assert.equal(rt().phase, 'hold');
  // Turned on in the WLED app later: still left alone.
  a.tamper({ on: true });
  await advance(60_000);
  assert.equal(rt().phase, 'hold');
  assert.equal(a.state.on, true);
});

test('Stop and "Lights off" still last past the end of the show', async () => {
  devices.add('a');
  addGroup({ schedule: UNTIL_1210 });
  conductor.start();
  await advance(500);
  conductor.stopNow('g1');
  assert.equal(rt().hold?.endsAt, null);
  await advance(11 * 60_000);
  assert.equal(rt().hold?.reason, 'Stopped by user');
});

// ------------------------------------------------------------- would saving a location start a show?

test('startsWith lists only the shows that new settings would start now', () => {
  mock.timers.setTime(Date.UTC(2026, 11, 7, 23, 0)); // evening in New York, midnight in Vilnius
  store.data.settings = { ...store.data.settings, latitude: null, longitude: null, timezone: 'UTC' };
  devices.add('a');
  const NYC = { latitude: 40.71, longitude: -74.01 };
  const g = addGroup({ schedule: { ...DEFAULT_SCHEDULE, mode: 'sun' } });
  const names = (patch: Parameters<Conductor['startsWith']>[0]) => conductor.startsWith(patch).map((x) => x.name);

  assert.deepEqual(names(NYC), ['Test']);
  assert.equal(store.data.settings.latitude, null, 'nothing is saved');
  assert.deepEqual(names({ latitude: 0, longitude: 180 }), [], 'daytime there');
  assert.deepEqual(names({ latitude: null, longitude: null }), []);

  for (const over of [{ enabled: false }, { controllerIds: [] }, { steps: [] }] as Partial<Group>[]) {
    const was = { ...g };
    Object.assign(g, over);
    assert.deepEqual(names(NYC), [], JSON.stringify(over));
    Object.assign(g, was);
  }

  conductor.hold('g1', 'Paused by user');
  assert.deepEqual(names(NYC), [], 'on hold it stays on hold');
  store.runtimeFor('g1').hold = null;

  Object.assign(store.data.settings, NYC);
  assert.deepEqual(names({ latitude: 40.8 }), [], 'the show is already on');

  // Set times follow the time zone.
  g.schedule = { ...DEFAULT_SCHEDULE, mode: 'times', startTime: '18:00', stopTime: '22:00', startOffsetMin: 0, stopOffsetMin: 0 };
  assert.deepEqual(names({ timezone: 'America/New_York' }), ['Test']);
  assert.deepEqual(names({ timezone: 'Europe/Vilnius' }), []);

  // "Always on", but steps only in a season: a zone where the season has begun starts it.
  g.schedule = { ...DEFAULT_SCHEDULE, mode: 'always' };
  g.seasons = [{ id: 'x', name: 'From the 8th', dateFrom: '12-08', dateTo: '12-25', steps: g.steps, schedule: null }];
  g.steps = [];
  assert.deepEqual(names({ timezone: 'Europe/Vilnius' }), ['Test'], 'already the 8th there');
  assert.deepEqual(names({ timezone: 'America/New_York' }), []);
});

// ------------------------------------------------------------- review fixes

test('Pause after Stop keeps it stopped; a manual change after Stop ends "lights off" and starts the timer', async () => {
  const a = devices.add('a');
  addGroup({ resumeAfterMin: 15, schedule: { ...DEFAULT_SCHEDULE, mode: 'always' } });
  conductor.start();
  await advance(500);
  conductor.stopNow('g1');
  conductor.hold('g1', 'Paused from MQTT');
  assert.equal(rt().hold?.reason, 'Stopped by user');
  assert.equal(rt().hold?.resumesAt, null);
  await advance(20 * 60_000);
  assert.equal(rt().phase, 'hold', 'not restarted by a timer');

  conductor.manual('g1', { type: 'preset', presetId: 2 });
  await advance(200);
  assert.equal(rt().hold?.reason, 'Manual control');
  assert.ok(rt().hold?.resumesAt);
  // A controller that reconnects is not switched off on top of the manual change.
  devices.setOnline('a', false);
  devices.setOnline('a', true);
  const sent = a.sent.length;
  await advance(2000);
  assert.ok(!a.sent.slice(sent).some((b) => b.on === false || b.ps === 8), 'no off command');
});

test('a show started by hand with no end follows today\'s season', async () => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 5, 23, 59, 0).getTime() });
  devices.add('a');
  addGroup({ seasons: [xmas({ dateFrom: '12-06', dateTo: '12-31' })], schedule: { ...DEFAULT_SCHEDULE, mode: 'manual' } });
  conductor.start();
  conductor.startNow('g1');
  await advance(500);
  assert.equal(rt().seasonId, null);
  await advance(120_000); // past midnight: December 6th
  assert.equal(rt().seasonId, 'xmas');
});

test('a numbering offset that leaves 1-250 is not sent; the off preset falls back to "off"', async () => {
  const a = devices.add('a');
  addGroup({ presetMap: { a: { offset: 248, overrides: {} } } }); // preset 1 → 249 (missing), 3 → 251 (out of range)
  conductor.start();
  await advance(500);
  conductor.skip('g1', { index: 2 });
  await advance(15_000);
  assert.ok(!a.sent.some((b) => b.ps === 251), 'never sent 251');
  assert.match(rt().notes.a ?? '', /out of range/);
  conductor.stopNow('g1'); // hold with lights off, using the off preset 8 → 256
  await advance(500);
  devices.setOnline('a', false);
  devices.setOnline('a', true);
  await advance(1000);
  assert.ok(!a.sent.some((b) => b.ps === 256));
  assert.ok(a.sent.some((b) => b.on === false));
});

test('a hand-started show that runs into a scheduled show plays that show\'s season', async () => {
  mock.timers.reset();
  mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: new Date(2026, 11, 6, 23, 30, 0).getTime() });
  devices.add('a');
  addGroup({ seasons: [xmas({ dateFrom: '12-07', dateTo: '12-31' })], schedule: { ...DEFAULT_SCHEDULE, mode: 'times', startTime: '00:10', stopTime: '23:00' } });
  conductor.start();
  conductor.startNow('g1');
  await advance(500);
  assert.equal(rt().seasonId, null); // Dec 6, open-ended
  await advance(41 * 60_000); // 00:11 on Dec 7, inside the scheduled show
  assert.equal(rt().playingManually, true);
  assert.equal(rt().seasonId, 'xmas');
});

test('turning the lights off by hand after Stop keeps it stopped and untimed', async () => {
  devices.add('a');
  addGroup({ resumeAfterMin: 15, schedule: { ...DEFAULT_SCHEDULE, mode: 'always' } });
  conductor.start();
  await advance(500);
  conductor.stopNow('g1');
  conductor.manual('g1', { type: 'power', on: false });
  assert.equal(rt().hold?.reason, 'Stopped by user');
  assert.equal(rt().hold?.resumesAt, null);
  await advance(20 * 60_000);
  assert.equal(rt().phase, 'hold');
});

// ---------------------------------------------------------------- rehearsal

const OFF_HOURS = { ...DEFAULT_SCHEDULE, mode: 'times' as const, startTime: '20:00', stopTime: '21:00', startOffsetMin: 0, stopOffsetMin: 0 };
const sentPresets = (c: FakeConn) => c.sent.filter((b) => typeof b.ps === 'number').map((b) => b.ps);

test('a rehearsal plays every step for a few seconds, then turns the lights off outside show hours', async () => {
  const a = devices.add('a');
  addGroup({ schedule: OFF_HOURS });
  conductor.start();
  await advance(100);
  assert.deepEqual(sentPresets(a), [8]);

  conductor.rehearse('g1', { stepSec: 10 });
  assert.equal(rt().phase, 'rehearsal');
  assert.equal(rt().stepIndex, 0);
  assert.equal(rt().rehearsal?.stepSec, 10);
  assert.equal(rt().rehearsal?.endsAt, new Date(Date.now() + 30_000).toISOString());
  await advance(10_100);
  assert.equal(rt().stepIndex, 1);
  await advance(20_000);
  assert.equal(rt().phase, 'off');
  assert.equal(rt().rehearsal, null);
  assert.deepEqual(sentPresets(a), [8, 1, 2, 3, 8], 'each step once, then the off preset');
});

test('a rehearsal during the show: the show carries on where its clock is afterwards', async () => {
  const a = devices.add('a');
  addGroup({}); // show 11:00–23:00, steps of 60 s
  conductor.start();
  await advance(100);
  assert.equal(rt().stepIndex, 0); // 12:00 is a whole number of 3-minute loops after 11:00
  conductor.rehearse('g1', { stepSec: 5 });
  await advance(15_100);
  // The show's position comes from its own start, untouched by the rehearsal: still step 1.
  assert.equal(rt().phase, 'show');
  assert.equal(rt().stepIndex, 0);
  assert.deepEqual(sentPresets(a), [1, 1, 2, 3, 1]);
});

test('Prev/Next move through a rehearsal; ending it early or pausing hands back control', async () => {
  const a = devices.add('a');
  addGroup({ schedule: OFF_HOURS });
  conductor.start();
  await advance(100);
  conductor.rehearse('g1', { stepSec: 30 });
  conductor.skip('g1', { delta: 1 });
  assert.equal(rt().stepIndex, 1);
  conductor.skip('g1', { index: 2 });
  assert.equal(rt().stepIndex, 2);
  conductor.skip('g1', { delta: -5 });
  assert.equal(rt().stepIndex, 0, 'Prev stops at the first step');
  conductor.skip('g1', { index: 0 });
  assert.equal(rt().stepIndex, 0);
  await advance(100);
  conductor.endRehearsalNow('g1');
  await advance(100);
  assert.equal(rt().phase, 'off');
  assert.equal(a.state.ps, 8);

  conductor.rehearse('g1', {});
  await advance(100);
  conductor.manual('g1', { type: 'preset', presetId: 2 });
  await advance(100);
  assert.equal(rt().phase, 'hold');
  assert.equal(a.state.ps, 2, "a manual change isn't turned off");
  assert.equal(a.state.on, true);
});

test('a rehearsal of a paused group turns the lights off at the end', async () => {
  const a = devices.add('a');
  addGroup({});
  conductor.start();
  await advance(100);
  conductor.hold('g1', 'Paused by user');
  conductor.rehearse('g1', { stepSec: 5 });
  await advance(15_100);
  assert.equal(rt().phase, 'hold');
  assert.equal(a.state.on, false);
});

test('rehearsal picks the season, and needs steps, controllers and the conductor on', async () => {
  const a = devices.add('a');
  const xmas: Season = { id: 'x', name: 'Christmas', dateFrom: '12-01', dateTo: '12-31', steps: steps([3, 60]) } as Season;
  const g = addGroup({ schedule: OFF_HOURS, seasons: [xmas] });
  conductor.start();
  await advance(100);
  conductor.rehearse('g1', {});
  assert.equal(rt().seasonId, 'x', 'the season of the next show');
  await advance(100);
  assert.equal(a.state.ps, 3);
  conductor.rehearse('g1', { seasonId: null });
  assert.equal(rt().seasonId, null);
  assert.throws(() => conductor.rehearse('g1', { seasonId: 'nope' }), /Unknown season/);
  conductor.endRehearsalNow('g1');

  g.enabled = false;
  assert.throws(() => conductor.rehearse('g1', {}), /Turn the conductor on/);
  g.enabled = true;
  g.steps = [];
  assert.throws(() => conductor.rehearse('g1', { seasonId: null }), /no steps/);
});

// ---------------------------------------------------------------- one-off dates

const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

test('skipping tonight stops the running show and turns the lights off; undoing it brings the show back', async () => {
  const a = devices.add('a');
  addGroup({});
  conductor.start();
  await advance(100);
  assert.equal(rt().phase, 'show');
  assert.equal(conductor.skipNight('g1'), todayIso());
  await advance(100);
  assert.equal(rt().phase, 'off');
  assert.equal(sentPresets(a).at(-1), 8);
  assert.deepEqual(store.data.groups[0].exceptions, [{ date: todayIso(), off: true }]);
  store.data.groups[0].exceptions = [];
  conductor.tick();
  await advance(100);
  assert.equal(rt().phase, 'show');
});

test('extending tonight moves the end of the running show without restarting it', async () => {
  devices.add('a');
  addGroup({});
  conductor.start();
  await advance(100);
  const before = rt().windowEnd!;
  const step = rt().stepIndex;
  const until = conductor.extendTonight('g1', 30);
  assert.equal(until.toISOString(), new Date(Date.parse(before) + 30 * 60_000).toISOString());
  assert.equal(rt().windowEnd, until.toISOString());
  assert.equal(rt().stepIndex, step);
  conductor.extendTonight('g1', 60);
  assert.equal(rt().windowEnd, new Date(Date.parse(before) + 90 * 60_000).toISOString());
  assert.deepEqual(store.data.groups[0].exceptions, [{ date: todayIso(), stop: '00:30' }]);
});

test('skip and extend need a schedule; past one-off dates are dropped', async () => {
  devices.add('a');
  addGroup({ schedule: { ...OFF_HOURS }, exceptions: [{ date: '2020-01-01', off: true }] });
  conductor.start();
  await advance(100);
  assert.deepEqual(store.data.groups[0].exceptions, []);
  assert.throws(() => conductor.extendTonight('g1', 30), /not running/);
  store.data.groups[0].schedule = { ...OFF_HOURS, mode: 'manual' };
  assert.throws(() => conductor.skipNight('g1'), /schedule/);
});

test("extending into the repeated hour when the clocks go back is refused, not turned into an early stop", async () => {
  devices.add('a');
  store.data.settings.timezone = 'America/New_York';
  // 01:30 EDT on Nov 1 2026, half an hour before the clocks go back; the show runs 17:00 → 01:45.
  mock.timers.setTime(Date.UTC(2026, 10, 1, 5, 30));
  addGroup({ schedule: { ...DEFAULT_SCHEDULE, mode: 'times', startTime: '17:00', stopTime: '01:45', startOffsetMin: 0, stopOffsetMin: 0 } });
  conductor.start();
  await advance(100);
  assert.equal(rt().phase, 'show');
  assert.throws(() => conductor.extendTonight('g1', 30), /clocks change/);
  assert.equal(rt().phase, 'show');
  assert.equal(store.data.groups[0].exceptions, undefined);
  // 10 minutes still fits before the repeated hour.
  conductor.extendTonight('g1', 10);
  assert.equal(rt().windowEnd, new Date(Date.UTC(2026, 10, 1, 5, 55)).toISOString());
});

test('Next on the last rehearsal step ends it; edited steps play from there', async () => {
  const a = devices.add('a');
  const g = addGroup({ schedule: OFF_HOURS });
  conductor.start();
  await advance(100);
  conductor.rehearse('g1', { stepSec: 10 });
  // Two of the three steps are deleted while it plays: it plays what is left, and the hero's list matches.
  g.steps = g.steps.slice(0, 1);
  conductor.stepsEdited('g1', null);
  await advance(100);
  assert.equal(rt().phase, 'rehearsal');
  assert.equal(rt().stepIndex, 0);
  conductor.skip('g1', { delta: 1 });
  await advance(100);
  assert.equal(rt().phase, 'off');
  assert.equal(sentPresets(a).at(-1), 8);
});

const AFTERNOON = { ...DEFAULT_SCHEDULE, mode: 'times' as const, startTime: '13:00', stopTime: '14:00', startOffsetMin: 0, stopOffsetMin: 0 };

test('undoing a skip after the start time releases a pause placed before the show, as it would have been', async () => {
  devices.add('a');
  addGroup({ schedule: AFTERNOON });
  conductor.start();
  await advance(100);
  conductor.hold('g1', 'Paused by user');
  conductor.skipNight('g1');
  mock.timers.setTime(new Date(2026, 11, 7, 13, 1).getTime());
  conductor.setNight('g1', todayIso(), null);
  await advance(100);
  assert.equal(rt().phase, 'show');
  assert.equal(rt().hold, null);
});

test('skipping the night a hand-started show was running into ends it when that show would have', async () => {
  devices.add('a');
  addGroup({ schedule: AFTERNOON });
  conductor.start();
  await advance(100);
  conductor.startNow('g1');
  await advance(100);
  conductor.skipNight('g1');
  await advance(100);
  assert.equal(rt().phase, 'show');
  assert.equal(rt().windowEnd, new Date(2026, 11, 7, 14, 0).toISOString());
  mock.timers.setTime(new Date(2026, 11, 7, 14, 0, 1).getTime());
  await advance(1100);
  assert.equal(rt().phase, 'off');
  assert.equal(rt().playingManually, false);
});

test('extend needs the show to be playing; skipping twice skips one night', async () => {
  devices.add('a');
  addGroup({});
  conductor.start();
  await advance(100);
  conductor.hold('g1', 'Paused by user');
  assert.throws(() => conductor.extendTonight('g1', 30), /not running/);
  conductor.resume('g1');
  const next = conductor.runtime().g1.windowStart!;
  conductor.skipNight('g1', undefined, new Date(next));
  conductor.skipNight('g1', undefined, new Date(next));
  assert.deepEqual(store.data.groups[0].exceptions, [{ date: todayIso(), off: true }]);
});

test('"a show at the usual times" on a usual night saves nothing', async () => {
  devices.add('a');
  addGroup({});
  conductor.start();
  conductor.setNight('g1', todayIso(), { date: todayIso() });
  assert.deepEqual(store.data.groups[0].exceptions, []);
});

test('editing another step during a rehearsal keeps the playing step without re-sending it', async () => {
  const a = devices.add('a');
  const g = addGroup({ schedule: OFF_HOURS });
  conductor.start();
  await advance(100);
  conductor.rehearse('g1', { stepSec: 10 });
  await advance(10_100);
  assert.equal(rt().stepIndex, 1);
  const sent = sentPresets(a).length;
  // The step already played is deleted: the playing one (preset 2) carries on, now first.
  g.steps = g.steps.slice(1);
  conductor.stepsEdited('g1', null);
  await advance(100);
  assert.equal(rt().stepIndex, 0);
  assert.equal(rt().presetId, 2);
  assert.equal(sentPresets(a).length, sent);
  await advance(10_000);
  assert.equal(rt().presetId, 3);
});
