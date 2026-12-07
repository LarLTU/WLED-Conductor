import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildStatePayload, parseFxData, sanitizePatch } from '../shared/look.js';
import { normalizeHost, playlistToSteps, summarizePresets } from '../server/wled/client.js';

test('normalizeHost accepts common inputs', () => {
  assert.equal(normalizeHost('192.168.1.50'), '192.168.1.50');
  assert.equal(normalizeHost(' http://192.168.1.50/ '), '192.168.1.50');
  assert.equal(normalizeHost('http://192.168.1.50:80/settings'), '192.168.1.50');
  assert.equal(normalizeHost('WLED-Tree.local:8080'), 'wled-tree.local:8080');
  assert.equal(normalizeHost(''), null);
  assert.equal(normalizeHost('not a host!'), null);
});

test('playlist preset becomes steps in seconds', () => {
  const steps = playlistToSteps({
    n: 'Christmas Show',
    playlist: { ps: [1, 7, 2, 3, 4, 7, 5], dur: [900, 300, 900, 600, 900, 300, 600], repeat: 0, end: 0 },
  });
  assert.deepEqual(
    steps?.map((s) => [s.presetId, s.duration]),
    [[1, 90], [7, 30], [2, 90], [3, 60], [4, 90], [7, 30], [5, 60]],
  );
  assert.equal(playlistToSteps({ n: 'Peppermint', on: true }), null);
  // a single dur value applies to every entry
  assert.deepEqual(playlistToSteps({ playlist: { ps: [1, 2], dur: 150 } })?.map((s) => s.duration), [15, 15]);
});

test('summarizePresets skips the empty slot and flags playlists', () => {
  const list = summarizePresets({ '0': {}, '8': { n: 'Off', on: false }, '1': { n: 'Peppermint' }, '6': { n: 'Show', playlist: { ps: [1] } }, '3': {} });
  assert.deepEqual(list, [
    { id: 1, name: 'Peppermint', playlist: false },
    { id: 6, name: 'Show', playlist: true },
    { id: 8, name: 'Off', playlist: false },
  ]);
});

test('fxdata parsing', () => {
  const solid = parseFxData('', 0);
  assert.equal(solid.sliders.length, 0);
  assert.equal(solid.palette, false);
  const running = parseFxData('!,Wave width;!,!;!', 15);
  assert.deepEqual(running.sliders.map((s) => s.label), ['Speed', 'Wave width']);
  assert.deepEqual(running.colors.map((c) => c.label), ['Fx', 'Bg']);
  assert.equal(running.palette, true);
  const hidden = parseFxData('Running@,,Blur,,;;', 99);
  assert.deepEqual(hidden.sliders.map((s) => s.key), ['c1']);
  assert.equal(hidden.colors.length, 0);
  assert.equal(hidden.palette, false);
});

test('state payload targets every segment and suppresses UDP rebroadcast', () => {
  const body = buildStatePayload({ fx: 9, pal: 6, on: true }, { segIds: [0, 1, 3], alignEffects: true });
  assert.deepEqual(body.udpn, { nn: true });
  assert.equal(body.on, true);
  assert.equal(body.tb, 0);
  assert.deepEqual(body.seg, [
    { id: 0, fx: 9, pal: 6 },
    { id: 1, fx: 9, pal: 6 },
    { id: 3, fx: 9, pal: 6 },
  ]);
  assert.equal(buildStatePayload({ bri: 50 }, { segIds: [0] }).seg, undefined);
});

test('sanitizePatch drops junk and clamps', () => {
  assert.deepEqual(sanitizePatch({ bri: 999, fx: -3, c3: 100, evil: 'x', on: 'yes', col: [['#ff0000'], '#00ff00'] }), {
    bri: 255,
    fx: 0,
    c3: 31,
    col: [[0, 0, 0], [0, 255, 0], [0, 0, 0]],
  });
  assert.equal(sanitizePatch({ bri: 0 }).bri, 1);
});
