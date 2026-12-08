// Comparing one preset across controllers.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { comparePreset, type CompareSource } from '../shared/compare.js';

const src = (name: string, preset: Record<string, unknown> | null, over: Partial<CompareSource> = {}): CompareSource => ({
  name,
  presetId: 4,
  preset,
  effects: ['Solid', 'Blink', 'Breathe'],
  palettes: ['Default', 'Party'],
  ...over,
});
const row = (r: ReturnType<typeof comparePreset>, section: string, label: string) => r.rows.find((x) => x.section === section && x.label === label);

test('differences in effect, palette and colors are marked; equal settings are not', () => {
  const tree = { n: 'Candy cane', on: true, bri: 180, transition: 7, seg: [{ id: 0, start: 0, stop: 300, fx: 1, sx: 128, pal: 1, col: [[255, 0, 0], [255, 255, 255, 20], [0, 0, 0]] }] };
  const garage = { n: 'Candy cane', on: true, bri: 180, transition: 7, seg: [{ id: 0, start: 0, stop: 120, fx: 2, sx: 128, pal: 1, col: [[255, 0, 0], [255, 255, 255], [0, 0, 0]] }, { stop: 0 }] };
  const r = comparePreset([src('Tree', tree), src('Garage', garage)]);
  assert.equal(row(r, 'Preset', 'Name')?.differs, false);
  assert.deepEqual(row(r, 'Preset', 'Transition')?.values, ['0.7 s', '0.7 s']);
  assert.deepEqual(row(r, 'Preset', 'Segments')?.values, ['1', '1'], 'stop: 0 placeholders are not segments');
  assert.deepEqual(row(r, 'Segment 1', 'Effect')?.values, ['Blink (1)', 'Breathe (2)']);
  assert.equal(row(r, 'Segment 1', 'Effect')?.differs, true);
  assert.equal(row(r, 'Segment 1', 'Palette')?.differs, false);
  assert.deepEqual(row(r, 'Segment 1', 'Colors')?.values, ['#ff0000 #ffffff w20 #000000', '#ff0000 #ffffff #000000']);
  assert.equal(row(r, 'Segment 1', 'LEDs')?.values[0], '0–299');
  assert.equal(row(r, 'Segment 1', 'Intensity'), undefined, 'settings neither preset has are left out');
  assert.deepEqual(r.columns.map((c) => c.status), ['ok', 'ok']);
});

test('a missing preset is a column status, not a difference in every row', () => {
  const r = comparePreset([src('Tree', { n: 'Red', seg: [{ fx: 0 }] }), src('Garage', null), src('Porch', null, { error: 'Offline' })]);
  assert.deepEqual(r.columns.map((c) => c.status), ['ok', 'missing', 'unknown']);
  assert.equal(r.columns[2].note, 'Offline');
  assert.equal(row(r, 'Preset', 'Name')?.differs, false);
  assert.deepEqual(row(r, 'Segment 1', 'Effect')?.values, ['Solid (0)', '—', '—']);
});

test('an extra segment, unknown effect numbers, playlists and a single segment object', () => {
  const a = { seg: [{ fx: 1 }, { fx: 9 }] };
  const b = { seg: { fx: 1 } };
  const r = comparePreset([src('A', a), src('B', b, { effects: [] })]);
  assert.deepEqual(row(r, 'Segment 1', 'Effect')?.values, ['Blink (1)', '#1']);
  assert.equal(row(r, 'Segment 1', 'Effect')?.differs, false, 'same number; only the name is unknown on B');
  assert.deepEqual(row(r, 'Segment 2', 'Effect')?.values, ['#9', '—']);
  assert.equal(row(r, 'Segment 2', 'Effect')?.differs, true);

  const p = comparePreset([src('A', { playlist: { ps: [1, 2], dur: [300, 150], repeat: 0 } }), src('B', { playlist: { ps: [1, 2], dur: 300 } })]);
  assert.deepEqual(row(p, 'Preset', 'Playlist')?.values, ['1 (30 s), 2 (15 s)', '1 (30 s), 2 (30 s)']);
  assert.equal(p.rows.some((x) => x.section.startsWith('Segment')), false);
});

test('empty colors and playlists are left out, and odd color values still give valid hex', () => {
  const r = comparePreset([src('A', { playlist: { ps: [] } }), src('B', { seg: [{ col: [] }, { col: [[254.6, -3, 300]] }] })]);
  assert.equal(row(r, 'Preset', 'Playlist'), undefined);
  assert.equal(row(r, 'Segment 1', 'Colors'), undefined);
  assert.deepEqual(row(r, 'Segment 2', 'Colors')?.values, ['—', '#ff00ff']);
});
