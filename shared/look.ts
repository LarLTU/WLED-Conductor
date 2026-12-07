// Pure helpers for converting between WLED JSON state and the conductor's Look.
// Used by both the server and the web UI.

import type { Color, Look, LookPatch } from './types.js';

export const DEFAULT_LOOK: Look = {
  on: true,
  bri: 128,
  fx: 0,
  sx: 128,
  ix: 128,
  c1: 128,
  c2: 128,
  c3: 16,
  o1: false,
  o2: false,
  o3: false,
  pal: 0,
  col: [
    [255, 160, 0],
    [0, 0, 0],
    [0, 0, 0],
  ],
};

const BYTE_KEYS = ['bri', 'sx', 'ix', 'c1', 'c2'] as const;
const BOOL_KEYS = ['on', 'o1', 'o2', 'o3'] as const;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));

/** Turn whatever WLED reports for a color (array or hex string) into a number array. */
export function normalizeColor(c: unknown): Color {
  if (Array.isArray(c)) {
    const nums = c.slice(0, 4).map((v) => clamp(Number(v) || 0, 0, 255));
    while (nums.length < 3) nums.push(0);
    return nums;
  }
  if (typeof c === 'string' && /^#?[0-9a-f]{6}([0-9a-f]{2})?$/i.test(c)) {
    const hex = c.replace('#', '');
    const out: number[] = [];
    for (let i = 0; i < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16));
    return out;
  }
  return [0, 0, 0];
}

/** Build a Look from WLED global state plus one segment object. */
export function lookFromWled(state: { on?: unknown; bri?: unknown }, seg: Record<string, unknown> | undefined): Look {
  const s = seg ?? {};
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  const cols = Array.isArray(s.col) ? s.col : [];
  return {
    on: bool(state.on, false),
    bri: num(state.bri, DEFAULT_LOOK.bri),
    fx: num(s.fx, 0),
    sx: num(s.sx, DEFAULT_LOOK.sx),
    ix: num(s.ix, DEFAULT_LOOK.ix),
    c1: num(s.c1, DEFAULT_LOOK.c1),
    c2: num(s.c2, DEFAULT_LOOK.c2),
    c3: num(s.c3, DEFAULT_LOOK.c3),
    o1: bool(s.o1, false),
    o2: bool(s.o2, false),
    o3: bool(s.o3, false),
    pal: num(s.pal, 0),
    col: [normalizeColor(cols[0]), normalizeColor(cols[1]), normalizeColor(cols[2])],
  };
}

/**
 * Validate untrusted input (e.g. from the HTTP API) into a LookPatch.
 * Unknown keys are dropped and numbers are clamped to WLED's ranges.
 */
export function sanitizePatch(input: unknown): LookPatch {
  const out: LookPatch = {};
  if (!input || typeof input !== 'object') return out;
  const src = input as Record<string, unknown>;
  for (const k of BOOL_KEYS) if (typeof src[k] === 'boolean') out[k] = src[k] as boolean;
  for (const k of BYTE_KEYS) if (typeof src[k] === 'number' && Number.isFinite(src[k])) out[k] = clamp(src[k] as number, 0, 255);
  if (typeof src.c3 === 'number' && Number.isFinite(src.c3)) out.c3 = clamp(src.c3, 0, 31);
  if (typeof src.fx === 'number' && Number.isFinite(src.fx)) out.fx = clamp(src.fx, 0, 255);
  if (typeof src.pal === 'number' && Number.isFinite(src.pal)) out.pal = clamp(src.pal, 0, 255);
  if (Array.isArray(src.col)) {
    const cols = src.col.slice(0, 3).map(normalizeColor);
    while (cols.length < 3) cols.push([0, 0, 0]);
    out.col = cols as [Color, Color, Color];
  }
  if (out.bri === 0) out.bri = 1; // WLED uses on:false for "off"; bri 0 is not a stable state
  return out;
}

/** Fill a patch with defaults so it becomes a complete Look. */
export function completeLook(patch: LookPatch, base: Look = DEFAULT_LOOK): Look {
  return { ...base, ...patch, col: (patch.col ?? base.col).map((c) => [...c]) as Look['col'] };
}

export interface PayloadOptions {
  /** Segment ids on the target controller. Empty means "send one segment object without id". */
  segIds: number[];
  /** Transition in 100 ms units. */
  transition?: number;
  /** Ask WLED to realign the effect clock so members start effects in step. */
  alignEffects?: boolean;
}

/** Build the body for POST /json/state that applies a look (or part of one). */
export function buildStatePayload(patch: LookPatch, opts: PayloadOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    // Don't let the controller rebroadcast this change over WLED UDP sync;
    // the conductor is already telling every member directly.
    udpn: { nn: true },
  };
  if (patch.on !== undefined) body.on = patch.on;
  if (patch.bri !== undefined) body.bri = patch.bri;
  if (opts.transition !== undefined) body.transition = opts.transition;
  if (opts.alignEffects) body.tb = 0; // best effort: ignored by firmware without timebase support

  const seg: Record<string, unknown> = {};
  for (const k of ['fx', 'sx', 'ix', 'c1', 'c2', 'c3', 'o1', 'o2', 'o3', 'pal'] as const) {
    if (patch[k] !== undefined) seg[k] = patch[k];
  }
  if (patch.col) seg.col = patch.col.map((c) => [...c]);
  if (Object.keys(seg).length > 0) {
    body.seg = opts.segIds.length > 0 ? opts.segIds.map((id) => ({ id, ...seg })) : [{ ...seg }];
  }
  return body;
}

// ---------- Effect metadata (/json/fxdata) ----------

export type SliderKey = 'sx' | 'ix' | 'c1' | 'c2' | 'c3';
export type OptionKey = 'o1' | 'o2' | 'o3';

export interface FxMeta {
  sliders: { key: SliderKey; label: string }[];
  options: { key: OptionKey; label: string }[];
  colors: { index: 0 | 1 | 2; label: string }[];
  palette: boolean;
}

const SLIDER_KEYS: SliderKey[] = ['sx', 'ix', 'c1', 'c2', 'c3'];
const SLIDER_DEFAULTS = ['Speed', 'Intensity', 'Custom 1', 'Custom 2', 'Custom 3'];
const OPTION_KEYS: OptionKey[] = ['o1', 'o2', 'o3'];
const COLOR_DEFAULTS = ['Fx', 'Bg', 'Cs'];

const DEFAULT_FX_META: FxMeta = {
  sliders: [
    { key: 'sx', label: 'Speed' },
    { key: 'ix', label: 'Intensity' },
  ],
  options: [],
  colors: COLOR_DEFAULTS.map((label, i) => ({ index: i as 0 | 1 | 2, label })),
  palette: true,
};

/**
 * Parse one WLED effect metadata string, e.g. "@Speed,Intensity,,,Blur;!,!;!;1".
 * Sections: sliders+checkboxes ; colors ; palette ; flags. "!" means "use default label",
 * an empty entry hides the control.
 */
export function parseFxData(raw: string | undefined, fxIndex: number): FxMeta {
  let s = raw ?? '';
  const at = s.indexOf('@');
  if (at >= 0) s = s.slice(at + 1);
  if (s === '') {
    // Solid has no metadata and only uses the primary color.
    if (fxIndex === 0) return { sliders: [], options: [], colors: [{ index: 0, label: 'Fx' }], palette: false };
    return DEFAULT_FX_META;
  }
  const parts = s.split(';');
  const controls = parts[0] ? parts[0].split(',') : [];
  const sliders: FxMeta['sliders'] = [];
  SLIDER_KEYS.forEach((key, i) => {
    const l = controls[i]?.trim();
    if (l) sliders.push({ key, label: l === '!' ? SLIDER_DEFAULTS[i] : l });
  });
  const options: FxMeta['options'] = [];
  OPTION_KEYS.forEach((key, i) => {
    const l = controls[5 + i]?.trim();
    if (l) options.push({ key, label: l === '!' ? `Option ${i + 1}` : l });
  });
  let colors: FxMeta['colors'];
  if (parts.length < 2) colors = DEFAULT_FX_META.colors;
  else {
    const c = parts[1] ? parts[1].split(',') : [];
    colors = [];
    for (let i = 0; i < 3; i++) {
      const l = c[i]?.trim();
      if (l) colors.push({ index: i as 0 | 1 | 2, label: l === '!' ? COLOR_DEFAULTS[i] : l });
    }
  }
  const palette = parts.length < 3 ? true : parts[2].trim() !== '';
  return { sliders, options, colors, palette };
}

/** WLED marks unused effect slots as "RSVD" or "-". */
export const isReservedName = (name: string) => name === 'RSVD' || name === '-' || name === '';

export const colorToHex = (c: Color) =>
  '#' + c.slice(0, 3).map((v) => clamp(v, 0, 255).toString(16).padStart(2, '0')).join('');

export const hexToColor = (hex: string, w?: number): Color => {
  const c = normalizeColor(hex).slice(0, 3);
  if (w !== undefined) c.push(w);
  return c;
};
