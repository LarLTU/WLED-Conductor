// Compare one preset across controllers: what does each one actually show?
// Built from each controller's presets.json, so it works while a controller is
// showing something else.

export interface CompareSource {
  /** Controller name. */
  name: string;
  /** The preset number on this controller (after its numbering). */
  presetId: number;
  /** The preset as saved in presets.json, or null if the controller doesn't have it. */
  preset: Record<string, unknown> | null;
  /** Why it couldn't be read, if it couldn't. */
  error?: string;
  /** Shown under the name when it was read, e.g. that it's an older copy. */
  note?: string;
  effects: string[];
  palettes: string[];
}

export interface CompareRow {
  /** "Preset" or "Segment 1", "Segment 2"… */
  section: string;
  label: string;
  /** One per controller; "—" where it isn't set or the preset is missing. */
  values: string[];
  differs: boolean;
}

export interface CompareResult {
  columns: { name: string; presetId: number; status: 'ok' | 'missing' | 'unknown'; note?: string }[];
  rows: CompareRow[];
}

const NONE = '—';
type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => !!x && typeof x === 'object' && !Array.isArray(x);

const onOff = (v: unknown) => (v === true ? 'on' : v === false ? 'off' : NONE);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? String(v) : NONE);
const hex = (c: unknown) => {
  if (typeof c === 'string' && /^[0-9a-f]{6,8}$/i.test(c)) return `#${c.toLowerCase()}`;
  if (!Array.isArray(c) || c.length < 3) return NONE;
  const [r, g, b, w] = c.map((x) => Math.max(0, Math.min(255, Math.round(Number(x)) || 0)));
  const h = (n: number) => n.toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}${w ? ` w${w}` : ''}`;
};
const named = (list: string[], v: unknown) => {
  if (typeof v !== 'number') return NONE;
  const n = list[v];
  return n ? `${n} (${v})` : `#${v}`;
};

/** The segments a preset sets, without the "stop: 0" placeholders WLED saves for unused ids. */
function segments(p: Obj): Obj[] {
  const raw = Array.isArray(p.seg) ? p.seg : isObj(p.seg) ? [p.seg] : [];
  return raw.filter((s): s is Obj => isObj(s) && s.stop !== 0);
}

function playlist(p: Obj): string {
  const pl = p.playlist;
  if (!isObj(pl)) return NONE;
  const ps = Array.isArray(pl.ps) ? pl.ps : [];
  const dur = Array.isArray(pl.dur) ? pl.dur : typeof pl.dur === 'number' ? ps.map(() => pl.dur) : [];
  if (ps.length === 0) return NONE;
  return ps.map((x, i) => (typeof dur[i] === 'number' ? `${x} (${Number(dur[i]) / 10} s)` : String(x))).join(', ') + (pl.repeat ? ` · repeat ${pl.repeat}` : '');
}

const PRESET_FIELDS: [string, (p: Obj, src: CompareSource) => string][] = [
  ['Name', (p) => (typeof p.n === 'string' ? p.n : NONE)],
  ['Playlist', playlist],
  ['Power', (p) => onOff(p.on)],
  ['Brightness', (p) => num(p.bri)],
  ['Transition', (p) => (typeof p.transition === 'number' ? `${p.transition / 10} s` : NONE)],
  ['Segments', (p) => (p.playlist ? NONE : String(segments(p).length))],
];

const SEG_FIELDS: [string, (s: Obj, src: CompareSource) => string][] = [
  ['Name', (s) => (typeof s.n === 'string' && s.n ? s.n : NONE)],
  ['LEDs', (s) => (typeof s.start === 'number' && typeof s.stop === 'number' ? `${s.start}–${s.stop - 1}` : NONE)],
  ['Grouping / spacing', (s) => (typeof s.grp === 'number' || typeof s.spc === 'number' ? `${num(s.grp)} / ${num(s.spc)}` : NONE)],
  ['Power', (s) => onOff(s.on)],
  ['Brightness', (s) => num(s.bri)],
  ['Effect', (s, src) => named(src.effects, s.fx)],
  ['Speed', (s) => num(s.sx)],
  ['Intensity', (s) => num(s.ix)],
  ['Custom 1 / 2 / 3', (s) => (s.c1 === undefined && s.c2 === undefined && s.c3 === undefined ? NONE : `${num(s.c1)} / ${num(s.c2)} / ${num(s.c3)}`)],
  ['Options', (s) => (s.o1 === undefined && s.o2 === undefined && s.o3 === undefined ? NONE : [s.o1, s.o2, s.o3].map((o) => (o ? '✓' : '·')).join(' '))],
  ['Palette', (s, src) => named(src.palettes, s.pal)],
  ['Colors', (s) => (Array.isArray(s.col) && s.col.length ? s.col.map(hex).join(' ') : NONE)],
  ['Color temperature', (s) => num(s.cct)],
  ['Reverse', (s) => onOff(s.rev)],
  ['Mirror', (s) => onOff(s.mi)],
];

/** Effect and palette are compared by number, so a controller whose names couldn't be read doesn't look different. */
const BY_NUMBER: Record<string, string> = { Effect: 'fx', Palette: 'pal' };

/** Side-by-side values for each setting; rows where every controller is unset are left out. */
export function comparePreset(sources: CompareSource[]): CompareResult {
  const presets = sources.map((s) => s.preset);
  const rows: CompareRow[] = [];
  const add = (section: string, label: string, values: string[], keys: string[]) => {
    if (values.every((v) => v === NONE)) return;
    // A controller without the preset isn't a difference in a setting; the column says it's missing.
    const known = keys.filter((_, i) => presets[i]);
    rows.push({ section, label, values, differs: new Set(known).size > 1 });
  };
  for (const [label, read] of PRESET_FIELDS) {
    const values = sources.map((s, i) => (presets[i] ? read(presets[i]!, s) : NONE));
    add('Preset', label, values, values);
  }
  const segs = presets.map((p) => (p && !p.playlist ? segments(p) : []));
  const most = Math.max(0, ...segs.map((x) => x.length));
  for (let k = 0; k < most; k++) {
    for (const [label, read] of SEG_FIELDS) {
      const values = sources.map((s, i) => (segs[i][k] ? read(segs[i][k], s) : NONE));
      const field = BY_NUMBER[label];
      const keys = field ? segs.map((x) => (x[k] ? JSON.stringify(x[k][field] ?? null) : NONE)) : values;
      add(`Segment ${k + 1}`, label, values, keys);
    }
  }
  return {
    columns: sources.map((s) => ({
      name: s.name,
      presetId: s.presetId,
      status: s.preset ? 'ok' : s.error ? 'unknown' : 'missing',
      ...(s.error || s.note ? { note: s.error ?? s.note } : {}),
    })),
    rows,
  };
}
