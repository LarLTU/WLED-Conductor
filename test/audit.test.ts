// WLED settings check: what upsets the show, and the fixes.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_SCHEDULE, type Group } from '../shared/types.js';
import { checksFor, fixedCfg, receives, sends } from '../server/audit.js';

const group = (over: Partial<Group> = {}): Group => ({
  id: 'g',
  name: 'Yard',
  controllerIds: ['a'],
  steps: [],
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
// A 0.15 controller with sync off: receiving is off by its group (0), sending by its master switch.
const quiet = { if: { sync: { recv: { bri: true, col: true, fx: true, pal: true, grp: 0 }, send: { en: false, dir: true, grp: 1 } } }, def: { ps: 0, on: false }, timers: { ins: [] } };
const read = (cfg: object, state: object = {}, info: object = {}) => ({ cfg: cfg as Record<string, unknown>, state, info });
const ids = (checks: { id: string }[]) => checks.map((c) => c.id).sort();

test('a quiet controller has nothing to check', () => {
  assert.deepEqual(checksFor('a', read(quiet), [], group()), []);
});

test('UDP sync on each firmware: 0.15 master switch and groups; before it, each sender and apply box', () => {
  // Sending: 0.15 needs the switch and something that sends; older firmware sends from any of dir, btn, va, hue.
  assert.equal(sends({ if: { sync: { send: { en: true, dir: true } } } }), true);
  assert.equal(sends({ if: { sync: { send: { en: true, dir: false, btn: false, va: false, hue: false } } } }), false);
  assert.equal(sends({ if: { sync: { send: { en: true, dir: true, grp: 0 } } } }), false);
  assert.equal(sends({ if: { sync: { send: { en: false, dir: true } } } }), false);
  assert.equal(sends({ if: { sync: { send: { dir: false, btn: true } } } }), true);
  assert.equal(sends({}), false);
  // Receiving: on 0.15 (it has "pal") only group 0 turns it off, even with every apply box unticked.
  assert.equal(receives({ if: { sync: { recv: { bri: false, col: false, fx: false, pal: false, grp: 1 } } } }), true);
  assert.equal(receives({ if: { sync: { recv: { bri: true, col: true, fx: true, pal: true, grp: 0 } } } }), false);
  // Before 0.15: a ticked box (segments too) turns it on.
  assert.equal(receives({ if: { sync: { recv: { bri: false, col: false, fx: false, seg: true } } } }), true);
  assert.equal(receives({ if: { sync: { recv: { bri: false, col: false, fx: false } } } }), false);
  assert.equal(receives(quiet), false);
  // The fix turns receiving off on both.
  for (const recv of [{ bri: true, col: true, fx: true, pal: true, grp: 1 }, { bri: true, seg: true }]) {
    assert.equal(receives(fixedCfg({ if: { sync: { recv } } }, new Set(['udp-recv']), null)), false);
  }
});

test('the Sync button in the WLED app (sending until it restarts) is fixed without a restart', () => {
  const checks = checksFor('a', read(quiet, { udpn: { send: true } }), [], undefined);
  assert.equal(checks[0].id, 'udp-send');
  assert.equal(checks[0].restart, undefined);
  assert.match(checks[0].detail, /Sync button/);
});

test('receiving is a warning when another controller sends to its sync group, a tip otherwise', () => {
  const recv = { ...quiet, if: { sync: { recv: { bri: true, grp: 1 }, send: { en: false } } } };
  const alone = checksFor('a', read(recv), [], group());
  assert.equal(alone[0].id, 'udp-recv');
  assert.equal(alone[0].level, 'info');
  const sender = { name: 'Garage', cfg: { if: { sync: { send: { en: true, dir: true, grp: 1 } } } } };
  const fought = checksFor('a', read(recv), [sender], group());
  assert.equal(fought[0].level, 'warn');
  assert.match(fought[0].detail, /Garage sends to it/);
  // Another sync group doesn't reach it.
  const elsewhere = { name: 'Garage', cfg: { if: { sync: { send: { en: true, dir: true, grp: 2 } } } } };
  assert.equal(checksFor('a', read(recv), [elsewhere], group())[0].level, 'info');
});

test('timers, nightlight, realtime data and the boot preset', () => {
  const cfg = {
    ...quiet,
    timers: { ins: [{ en: 1, hour: 7, min: 30, macro: 4, dow: 127 }, { en: 0, hour: 8, min: 0, macro: 5, dow: 127 }, { en: 1, hour: 255, min: 0, macro: 2, dow: 127 }, { en: 1, hour: 9, min: 0, macro: 6, dow: 0 }] },
    def: { ps: 3, on: true },
  };
  const checks = checksFor('a', read(cfg, { nl: { on: true, rem: 600, tbri: 0 } }, { live: true, lip: '192.168.1.9' }), [], group());
  assert.deepEqual(ids(checks), ['boot', 'live', 'nightlight', 'timers']);
  const timers = checks.find((c) => c.id === 'timers')!;
  assert.match(timers.detail, /preset 4 at 07:30 and preset 2 at sunrise\./);
  assert.match(checksFor('a', read({ ...quiet, timers: { ins: [{ en: 1, hour: 24, min: 5, macro: 3, dow: 127 }] } }), [], undefined)[0].detail, /preset 3 every hour at :05/);
  assert.equal(checks.find((c) => c.id === 'live')!.fix, null);
  assert.match(checks.find((c) => c.id === 'nightlight')!.detail, /to off in about 10 min/);
  // With an off preset (numbered +10 on this controller), booting with it is right.
  const offPreset = group({ offAction: { type: 'preset', presetId: 8 }, presetMap: { a: { offset: 10, overrides: {} } } });
  assert.match(checksFor('a', read(cfg), [], offPreset).find((c) => c.id === 'boot')!.fix!, /preset 18/);
  assert.equal(checksFor('a', read({ ...quiet, def: { ps: 18, on: true } }), [], offPreset).length, 0);
  // Not in a group: the boot setting isn't judged.
  assert.equal(checksFor('a', read({ ...quiet, def: { ps: 3, on: true } }), [], undefined).length, 0);
});

test('fixes change only what they are for, and keep the rest of cfg.json', () => {
  const cfg = {
    id: { name: 'Tree' },
    nw: { ins: [{ ssid: 'home' }] },
    if: { sync: { port0: 21324, recv: { bri: true, col: true, fx: true, grp: 1 }, send: { en: true, dir: true, btn: true, grp: 1 } } },
    timers: { ins: [{ en: 1, hour: 7, min: 30, macro: 4, dow: 127 }] },
    def: { ps: 3, on: true, bri: 128 },
  };
  const out = fixedCfg(cfg, new Set(['udp-send', 'timers']), null);
  assert.equal(out.if.sync.send.en, false);
  assert.equal(out.if.sync.send.btn, true, "0.15's master switch is enough; the senders stay ticked for later");
  assert.equal(fixedCfg({ if: { sync: { send: { dir: true, btn: true } } } }, new Set(['udp-send']), null).if.sync.send.btn, false, 'older firmware: each sender');
  assert.equal(out.if.sync.recv.bri, true, 'receiving untouched');
  assert.equal(out.timers.ins[0].en, 0);
  assert.equal(out.timers.ins[0].dow, 127);
  assert.deepEqual(out.nw, cfg.nw);
  assert.equal(cfg.if.sync.send.en, true, 'the original is not changed');
  assert.deepEqual(fixedCfg(cfg, new Set(['boot']), null).def, { ps: 0, on: false, bri: 128 });
  assert.deepEqual(fixedCfg(cfg, new Set(['boot']), 18).def, { ps: 18, on: true, bri: 128 });
  assert.equal(fixedCfg(cfg, new Set(['udp-recv']), null).if.sync.recv.grp, 0);
});
