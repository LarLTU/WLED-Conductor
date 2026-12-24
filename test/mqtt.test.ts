// MQTT bridge against a real (in-process) broker.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { Aedes } from 'aedes';
import mqtt from 'mqtt';
import { DEFAULT_MQTT, DEFAULT_SCHEDULE, type Group, type GroupRuntime } from '../shared/types.js';
import { EventLog } from '../server/log.js';
import { MqttBridge } from '../server/mqtt.js';
import { Store } from '../server/store.js';

class FakeShows extends EventEmitter {
  calls: string[] = [];
  rt: Record<string, GroupRuntime> = {};
  runtime() {
    return this.rt;
  }
  startNow(id: string) {
    this.calls.push(`start ${id}`);
  }
  stopNow(id: string) {
    this.calls.push(`stop ${id}`);
  }
  lightsOff(id: string) {
    this.calls.push(`lights-off ${id}`);
  }
  hold(id: string, reason: string) {
    this.calls.push(`hold ${id} ${reason}`);
  }
  resume(id: string) {
    this.calls.push(`resume ${id}`);
  }
  skip(id: string, o: { delta?: number }) {
    if (this.rt[id]?.phase !== 'show') throw new Error('The show is not running');
    this.calls.push(`skip ${id} ${o.delta}`);
  }
}

const devices = {
  get: (id: string) => ({ online: id === 'a', presets: [{ id: 3, name: 'Candy cane' }] }),
};

let broker: Awaited<ReturnType<typeof Aedes.createBroker>>;
let server: Server;
let url: string;
let dir: string;
let store: Store;
let shows: FakeShows;
let log: EventLog;
let bridge: MqttBridge;
let watcher: mqtt.MqttClient;
const got = new Map<string, string>();

const wait = async (cond: () => boolean, what: string, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

const group = (over: Partial<Group> = {}): Group => ({
  id: 'g1',
  name: 'Front Yard',
  controllerIds: ['a', 'b'],
  steps: [{ id: 's', presetId: 3, duration: 60 }],
  schedule: DEFAULT_SCHEDULE,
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
});

const runtime = (over: Partial<GroupRuntime> = {}): GroupRuntime => ({
  phase: 'show',
  windowStart: null,
  windowEnd: null,
  nextStart: null,
  nextStop: null,
  stepIndex: 0,
  stepEndsAt: null,
  presetId: 3,
  inSync: {},
  notes: {},
  hold: null,
  playingManually: false,
  inShow: (over.phase ?? 'show') === 'show',
  problem: null,
  seasonId: null,
  ...over,
});

beforeEach(async () => {
  broker = await Aedes.createBroker();
  server = createServer(broker.handle);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `mqtt://127.0.0.1:${(server.address() as { port: number }).port}`;
  dir = mkdtempSync(path.join(tmpdir(), 'wledc-mqtt-'));
  store = new Store(dir);
  shows = new FakeShows();
  log = new EventLog();
  got.clear();
  watcher = await mqtt.connectAsync(url);
  watcher.on('message', (t, p) => got.set(t, p.toString()));
  await watcher.subscribeAsync(['#']);
});

afterEach(async () => {
  await bridge?.stop();
  await watcher.endAsync();
  await new Promise<void>((r) => broker.close(() => r()));
  await new Promise<void>((r) => server.close(() => r()));
  await store.flush().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
});

function startBridge() {
  store.data.groups.push(group());
  shows.rt.g1 = runtime();
  store.data.settings.mqtt = { ...DEFAULT_MQTT, url };
  bridge = new MqttBridge(store, shows, devices, log);
  bridge.start();
}

test('publishes status, state and Home Assistant discovery', async () => {
  startBridge();
  await wait(() => bridge.connected, 'connect');
  await wait(() => got.has('wled-conductor/status') && got.has('homeassistant/switch/wledc_g1/show/config') && got.has('homeassistant/button/wledc_g1/lights_off/config'), 'discovery');
  assert.equal(JSON.parse(got.get('homeassistant/button/wledc_g1/lights_off/config')!).payload_press, 'lights-off');
  assert.equal(got.get('wled-conductor/status'), 'online');
  const sw = JSON.parse(got.get('homeassistant/switch/wledc_g1/show/config')!);
  assert.equal(sw.command_topic, 'wled-conductor/g1/set');
  assert.equal(sw.state_topic, 'wled-conductor/g1/state');
  assert.equal(sw.device.name, 'Front Yard lights');
  assert.equal(sw.unique_id, 'wledc_g1_show');

  shows.emit('tick', new Date());
  await wait(() => got.has('wled-conductor/g1/state'), 'state');
  const st = JSON.parse(got.get('wled-conductor/g1/state')!);
  assert.equal(st.showing, true);
  assert.equal(st.preset_name, 'Candy cane');
  assert.equal(st.online, 1);
  assert.equal(st.controllers, 2);
});

test('commands from MQTT run the show controls', async () => {
  startBridge();
  await wait(() => bridge.connected, 'connect');
  await new Promise((r) => setTimeout(r, 100));
  for (const cmd of ['stop', 'start', 'pause', 'resume', 'next', '{"action":"prev"}', 'ON', 'lights-off']) await watcher.publishAsync('wled-conductor/g1/set', cmd);
  await wait(() => shows.calls.length >= 8, 'commands');
  assert.deepEqual(shows.calls, ['stop g1', 'start g1', 'hold g1 Paused from MQTT', 'resume g1', 'skip g1 1', 'skip g1 -1', 'start g1', 'lights-off g1']);

  shows.rt.g1 = runtime({ phase: 'off' });
  await watcher.publishAsync('wled-conductor/g1/set', 'next');
  await watcher.publishAsync('wled-conductor/g1/set', 'explode');
  await wait(() => log.entries.filter((e) => e.level === 'warn').length >= 2, 'warnings');
  assert.ok(log.entries.some((e) => /MQTT next failed: The show is not running/.test(e.msg)));
  assert.ok(log.entries.some((e) => /unknown command "explode"/.test(e.msg)));
});

test('a deleted group is removed from Home Assistant; turning MQTT off says offline', async () => {
  startBridge();
  await wait(() => got.has('homeassistant/switch/wledc_g1/show/config'), 'discovery');
  store.update((d) => (d.groups = []));
  await wait(() => got.get('homeassistant/switch/wledc_g1/show/config') === '', 'removal');
  store.update((d) => (d.settings.mqtt = { ...d.settings.mqtt, url: null }));
  await wait(() => got.get('wled-conductor/status') === 'offline', 'offline');
  assert.equal(bridge.connected, false);
});

test('a broker that refuses the login shows an error', async () => {
  broker.authenticate = (_c, _u, _p, done) => {
    const err = Object.assign(new Error('Bad user name or password'), { returnCode: 4 });
    done(err as never, false);
  };
  startBridge();
  await wait(() => !!bridge.error, 'error');
  assert.equal(bridge.connected, false);
  assert.equal(bridge.error, 'The broker needs a user name and password.');
  assert.ok(log.entries.filter((e) => e.msg.startsWith('MQTT:')).length <= 1, 'warned once');
});

test('a password without a user name is sent, and a broker that is not there shows an error', async () => {
  const logins: [string | undefined, string][] = [];
  broker.authenticate = (_c, user, password, done) => {
    if (password) logins.push([user as string | undefined, password.toString()]);
    done(null, true);
  };
  store.data.settings.mqtt = { ...DEFAULT_MQTT, url, username: '', password: 'secret' };
  bridge = new MqttBridge(store, shows, devices, log);
  bridge.start();
  await wait(() => bridge.connected, 'connect');
  assert.deepEqual(logins.map(([user, password]) => [user ?? '', password]), [['', 'secret']]);

  // A port that was free a moment ago, by address and by a name that can have two addresses.
  const free = createServer();
  await new Promise<void>((r) => free.listen(0, '127.0.0.1', r));
  const port = (free.address() as { port: number }).port;
  await new Promise<void>((r) => free.close(() => r()));
  for (const host of ['127.0.0.1', 'localhost']) {
    await bridge.stop();
    store.data.settings.mqtt = { ...DEFAULT_MQTT, url: `mqtt://${host}:${port}` };
    bridge = new MqttBridge(store, shows, devices, log);
    bridge.start();
    await wait(() => !!bridge.error, `error for ${host}`);
    assert.match(bridge.error!, /^Can't connect to the broker\./);
    assert.equal(bridge.connected, false);
  }
});

test('a refused login is tried again, and the reason follows what is wrong now', async () => {
  let tries = 0;
  broker.authenticate = (_c, _u, password, done) => {
    if (!password) return done(null, true);
    if (++tries === 1) return done(Object.assign(new Error('Not authorized'), { returnCode: 5 }) as never, false);
    if (tries === 2) return (_c as unknown as { conn: { destroy(): void } }).conn.destroy();
    done(null, true);
  };
  store.data.settings.mqtt = { ...DEFAULT_MQTT, url, username: 'lights', password: 'secret' };
  bridge = new MqttBridge(store, shows, devices, log, (u, o) => mqtt.connect(u, { ...o, reconnectPeriod: 100 }));
  bridge.start();
  await wait(() => bridge.error === 'The broker refused the user name or password.', 'refused');
  await wait(() => /^Can't connect/.test(bridge.error ?? ''), 'closed without a word');
  await wait(() => bridge.connected, 'connect');
  assert.equal(bridge.error, null);
});

test('a broker that closes the connection without a word shows an error', async () => {
  const rude = createServer((s) => s.destroy());
  await new Promise<void>((r) => rude.listen(0, '127.0.0.1', r));
  store.data.settings.mqtt = { ...DEFAULT_MQTT, url: `mqtt://127.0.0.1:${(rude.address() as { port: number }).port}` };
  bridge = new MqttBridge(store, shows, devices, log);
  bridge.start();
  await wait(() => !!bridge.error, 'error');
  assert.match(bridge.error!, /^Can't connect to the broker\./);
  await bridge.stop();
  await new Promise<void>((r) => rude.close(() => r()));
});

test('two quick setting changes leave one connection, and a command runs once', async () => {
  startBridge();
  await wait(() => bridge.connected, 'connect');
  store.update((d) => (d.settings.mqtt = { ...d.settings.mqtt, prefix: 'p1' }));
  store.update((d) => (d.settings.mqtt = { ...d.settings.mqtt, prefix: 'p2' }));
  await wait(() => bridge.connected, 'reconnect');
  await new Promise((r) => setTimeout(r, 300));
  const bridgeClients = Object.keys((broker as unknown as { clients: Record<string, unknown> }).clients).filter((id) => id.startsWith('wled-conductor-'));
  assert.equal(bridgeClients.length, 1);
  await watcher.publishAsync('p2/g1/set', 'next');
  await wait(() => shows.calls.length >= 1, 'command');
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(shows.calls, ['skip g1 1']);
});

test('turning discovery off removes the Home Assistant devices but keeps the state topic', async () => {
  startBridge();
  await wait(() => got.has('wled-conductor/g1/state') && got.has('homeassistant/switch/wledc_g1/show/config'), 'discovery');
  store.update((d) => (d.settings.mqtt = { ...d.settings.mqtt, homeAssistant: false }));
  await wait(() => got.get('homeassistant/switch/wledc_g1/show/config') === '', 'removal');
  await new Promise((r) => setTimeout(r, 150));
  assert.notEqual(got.get('wled-conductor/g1/state'), '');
  // A group deleted while discovery is off still loses its state.
  store.update((d) => (d.groups = []));
  await wait(() => got.get('wled-conductor/g1/state') === '', 'state cleared');
});

test('a broker that stops answering does not hold up switching MQTT off', async () => {
  class StuckClient extends EventEmitter {
    forced = false;
    publish(_t: string, _p: string, _o: unknown, _cb?: () => void) {} // never acknowledged
    subscribe() {}
    end(force: boolean, _o: unknown, cb: () => void) {
      if (force) {
        this.forced = true;
        cb();
      }
    }
  }
  const stuck = new StuckClient();
  store.data.groups.push(group());
  shows.rt.g1 = runtime();
  store.data.settings.mqtt = { ...DEFAULT_MQTT, url: 'mqtt://127.0.0.1:1' };
  bridge = new MqttBridge(store, shows, devices, log, () => stuck as unknown as mqtt.MqttClient);
  bridge.start();
  await new Promise((r) => setImmediate(r)); // connect() attaches its handlers asynchronously
  stuck.emit('connect');
  assert.equal(bridge.connected, true);
  const t = Date.now();
  await bridge.stop();
  assert.ok(Date.now() - t < 3500, 'gave up waiting');
  assert.ok(stuck.forced, 'dropped the connection');
});

test('the log line on connecting leaves out the user name, password and query of the address', async () => {
  store.data.settings.mqtt = { ...DEFAULT_MQTT, url: `${url.replace('mqtt://', 'mqtt://ha:s3cret@')}/?token=s3cret` };
  bridge = new MqttBridge(store, shows, devices, log);
  bridge.start();
  await wait(() => bridge.connected, 'connect');
  const line = log.entries.find((e) => e.msg.startsWith('Connected to the MQTT broker'))?.msg;
  assert.ok(line?.includes('127.0.0.1'), line);
  assert.doesNotMatch(line!, /s3cret|ha:/);
});
