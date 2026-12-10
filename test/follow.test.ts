// Following a controller to a new IP address by its MAC.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import type { Controller, DiscoveredDevice } from '../shared/types.js';
import { Follower, ipOf, normMac, scanAfter } from '../server/follow.js';
import { EventLog } from '../server/log.js';
import { Store } from '../server/store.js';
import { settingsPatch } from '../server/validate.js';

const MIN = 60_000;

class FakeDevices {
  conns = new Map<string, { online: boolean; info: { mac: string } | null }>();
  syncs = 0;
  get(id: string) {
    return this.conns.get(id) as never;
  }
  sync() {
    this.syncs++;
  }
}

class FakeDiscovery extends EventEmitter {
  scanning = false;
  scans: string[] = [];
  answers: DiscoveredDevice[] = [];
  async scanSubnet(prefix?: string) {
    this.scans.push(prefix ?? '');
    for (const d of this.answers) if (d.host.startsWith(`${prefix}.`)) this.emit('found', d);
    return this.answers.length;
  }
}

let dir: string;
let store: Store;
let devices: FakeDevices;
let discovery: FakeDiscovery;
let log: EventLog;
let follower: Follower;

function addController(id: string, host: string, mac: string | undefined, online: boolean, macThere = mac): Controller {
  const c: Controller = { id, name: id === 'a' ? 'Tree' : 'Garage', host, mac, addedAt: '' };
  store.data.controllers.push(c);
  devices.conns.set(id, { online, info: macThere ? { mac: macThere } : null });
  return c;
}

const dev = (host: string, mac: string): DiscoveredDevice => ({ host, name: 'WLED', mac, lastSeen: '' });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'wledc-'));
  store = new Store(dir);
  devices = new FakeDevices();
  discovery = new FakeDiscovery();
  log = new EventLog();
  follower = new Follower(store, devices, discovery as never, log);
  follower.start();
});

afterEach(async () => {
  follower.stop();
  await store.flush();
  rmSync(dir, { recursive: true, force: true });
});

test('normMac and ipOf', () => {
  assert.equal(normMac('AA:BB:CC:00:11:22'), 'aabbcc001122');
  assert.equal(normMac('aabbcc001122'), 'aabbcc001122');
  assert.equal(normMac('000000000000'), null);
  assert.equal(normMac(''), null);
  assert.equal(normMac(undefined), null);
  assert.equal(ipOf('192.168.1.50'), '192.168.1.50');
  assert.equal(ipOf('192.168.1.50:8080'), '192.168.1.50');
  assert.equal(ipOf('wled-tree.local'), null);
});

test('an offline controller moves to the address its MAC answers at', () => {
  const c = addController('a', '192.168.1.50', 'aabbcc001122', false);
  discovery.emit('found', dev('192.168.1.77', 'AA:BB:CC:00:11:22'));
  assert.equal(c.host, '192.168.1.77');
  assert.equal(devices.syncs, 1);
  assert.match(log.entries.at(-1)!.msg, /Tree moved from 192\.168\.1\.50 to 192\.168\.1\.77/);
});

test('an online controller, a hostname, an unknown MAC or the setting off: nothing moves', () => {
  const tree = addController('a', '192.168.1.50', 'aabbcc001122', true);
  const garage = addController('b', 'wled-garage.local', 'aabbcc003344', false);
  discovery.emit('found', dev('192.168.1.77', 'aabbcc001122'));
  discovery.emit('found', dev('192.168.1.78', 'aabbcc003344'));
  discovery.emit('found', dev('192.168.1.79', 'aabbcc009999'));
  assert.equal(tree.host, '192.168.1.50');
  assert.equal(garage.host, 'wled-garage.local');

  devices.conns.get('a')!.online = false;
  store.data.settings.followMac = false;
  discovery.emit('found', dev('192.168.1.77', 'aabbcc001122'));
  assert.equal(tree.host, '192.168.1.50');
  assert.equal(devices.syncs, 0);
});

test('swapped addresses: each controller follows its own MAC', () => {
  // After a router change the tree got the garage's old IP and the other way round. Both
  // "connect", but each finds the other's MAC at its address.
  const tree = addController('a', '192.168.1.50', 'aabbcc001122', true, 'aabbcc003344');
  const garage = addController('b', '192.168.1.51', 'aabbcc003344', true, 'aabbcc001122');
  discovery.emit('found', dev('192.168.1.51', 'aabbcc001122'));
  discovery.emit('found', dev('192.168.1.50', 'aabbcc003344'));
  assert.equal(tree.host, '192.168.1.51');
  assert.equal(garage.host, '192.168.1.50');
});

test("doesn't take an address another controller really has", () => {
  const tree = addController('a', '192.168.1.50', 'aabbcc001122', false);
  addController('b', '192.168.1.51', 'aabbcc003344', true);
  // A stale or wrong report of the tree's MAC at the garage's address.
  discovery.emit('found', dev('192.168.1.51', 'aabbcc001122'));
  assert.equal(tree.host, '192.168.1.50');
});

test("a missing controller's old subnet is scanned after 2 minutes, then less often", async () => {
  const c = addController('a', '192.168.1.50', 'aabbcc001122', false);
  addController('b', '10.0.0.9', 'aabbcc003344', false);
  addController('c', 'wled.local', 'aabbcc005566', false);
  const t0 = 1_000_000_000;
  await follower.check(t0);
  await follower.check(t0 + MIN);
  assert.deepEqual(discovery.scans, []);
  await follower.check(t0 + scanAfter[0]);
  assert.deepEqual(discovery.scans.sort(), ['10.0.0', '192.168.1']);
  discovery.scans = [];
  await follower.check(t0 + scanAfter[0] + 5 * MIN);
  assert.deepEqual(discovery.scans, [], 'the second scan waits longer');

  discovery.answers = [dev('192.168.1.80', 'aabbcc001122')];
  await follower.check(t0 + scanAfter[0] + scanAfter[1]);
  assert.equal(c.host, '192.168.1.80');
});

test('no scan while another scan is running or with the setting off', async () => {
  addController('a', '192.168.1.50', 'aabbcc001122', false);
  await follower.check(0);
  discovery.scanning = true;
  await follower.check(scanAfter[0]);
  assert.deepEqual(discovery.scans, []);
  discovery.scanning = false;
  store.data.settings.followMac = false;
  await follower.check(scanAfter[0] + 1);
  assert.deepEqual(discovery.scans, []);
});

test('followMac setting is validated', () => {
  assert.deepEqual(settingsPatch({ followMac: false }), { followMac: false });
  assert.throws(() => settingsPatch({ followMac: 'no' }), /followMac/);
});

test('a controller that takes the address of a missing one swaps addresses with it, so two never share one', () => {
  const tree = addController('a', '192.168.1.50', 'aabbcc000001', false);
  const garage = addController('b', '192.168.1.51', 'aabbcc000002', false);
  // The tree now answers at the garage's old address; the garage is unplugged.
  discovery.emit('found', dev('192.168.1.51', 'aabbcc000001'));
  assert.equal(tree.host, '192.168.1.51');
  assert.equal(garage.host, '192.168.1.50');
  assert.ok(log.entries.some((e) => /Garage is no longer at 192\.168\.1\.51/.test(e.msg)));
});

test("a controller online at its address without a known MAC isn't treated as missing", () => {
  const tree = addController('a', '192.168.1.50', 'aabbcc000001', false);
  addController('b', '192.168.1.51', undefined, true, 'aabbcc000002');
  discovery.emit('found', dev('192.168.1.51', 'aabbcc000001'));
  assert.equal(tree.host, '192.168.1.50');
});

test('scans stop for a controller missing over a week', async () => {
  addController('a', '192.168.1.50', 'aabbcc000001', false);
  const t0 = Date.now();
  await follower.check(t0);
  await follower.check(t0 + 3 * MIN);
  assert.equal(discovery.scans.length, 1);
  await follower.check(t0 + 8 * 86_400_000);
  assert.equal(discovery.scans.length, 1);
});
