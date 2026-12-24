// JSON-file persistence. Small data, so the whole document lives in memory
// and is written atomically (temp file + fsync + rename) shortly after each
// change. A copy is kept as conductor.json.bak and used if the main file is
// ever unreadable (e.g. damaged by a power cut or a failing disk).

import { EventEmitter } from 'node:events';
import { chmod, copyFile, mkdir, open, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_ENERGY } from '../shared/power.js';
import { DEFAULT_ALERTS, DEFAULT_MQTT, DEFAULT_SCHEDULE, type Controller, type Group, type NightException, type OffAction, type Settings, type ShowRecord } from '../shared/types.js';
import { exceptions as checkNights } from './validate.js';

/** Older files don't say whether a group is set up: one with steps is. (The file is not checked yet, so nothing is taken for granted.) */
const hadSteps = (g: { steps?: unknown; seasons?: unknown }): boolean =>
  (Array.isArray(g.steps) && g.steps.length > 0) || (Array.isArray(g.seasons) && g.seasons.some((s: { steps?: unknown } | null) => Array.isArray(s?.steps) && s.steps.length > 0));

export interface PersistedRuntime {
  /** windowKey is only present in files written by older versions. */
  /** lightsOff: keep sending "off" to members that come online (Stop pressed during show hours). */
  /** powerOff: with lightsOff, send "power off" rather than the group's end action ("Lights off" pressed). Absent in older files. */
  /** touched: the last pause or manual change, for the resume timer. */
  /** showEnd: when the paused show ends, and the pause with it. Absent when paused outside a show, and in older files. */
  /** offAction: with lightsOff, the end action Stop ran, so editing the group's later doesn't change what is on now. Absent in older files. */
  hold: { since: string; reason: string; lightsOff?: boolean; powerOff?: boolean; windowKey?: string | null; touched?: string; showEnd?: string; offAction?: OffAction } | null;
  /** until: when it ends if the night it would have run into was skipped. */
  forced: { start: string; sawScheduled: boolean; until?: string } | null;
  anchor: { at: string; windowKey: string } | null;
}

export interface Data {
  version: 1;
  controllers: Controller[];
  groups: Group[];
  settings: Settings;
  runtime: Record<string, PersistedRuntime>;
  /** Recent shows, oldest first. */
  history: ShowRecord[];
  /** Problems an alert was sent for and that haven't cleared yet, by watch key. */
  alerted?: Record<string, { since: string; groupId: string }>;
}

const EMPTY: Data = {
  version: 1,
  controllers: [],
  groups: [],
  settings: { latitude: null, longitude: null, timezone: null, alerts: DEFAULT_ALERTS, mqtt: DEFAULT_MQTT, followMac: true, energy: DEFAULT_ENERGY },
  runtime: {},
  history: [],
  alerted: {},
};

/** Drop damaged history records rather than let them break the show engine. */
function validRecord(r: unknown): r is ShowRecord {
  const x = r as ShowRecord;
  return (
    !!x &&
    typeof x === 'object' &&
    typeof x.id === 'string' &&
    typeof x.groupId === 'string' &&
    typeof x.start === 'string' &&
    (x.end === null || typeof x.end === 'string') &&
    !!x.controllers &&
    typeof x.controllers === 'object' &&
    Object.values(x.controllers).every((c) => !!c && typeof c.resyncs === 'number' && typeof c.offlineSec === 'number')
  );
}

function validAlerted(x: unknown): Data['alerted'] {
  const out: NonNullable<Data['alerted']> = {};
  if (!x || typeof x !== 'object' || Array.isArray(x)) return out;
  for (const [k, a] of Object.entries(x as Record<string, unknown>)) {
    const e = a as { since?: unknown; groupId?: unknown };
    if (k in Object.prototype || !e || typeof e.groupId !== 'string' || typeof e.since !== 'string' || !Number.isFinite(Date.parse(e.since))) continue;
    out[k] = { since: e.since, groupId: e.groupId };
  }
  return out;
}

/** Readable and writable by this user only, where the disk supports it (some network shares don't). */
const privately = (file: string) => chmod(file, 0o600).catch(() => {});

type ReadResult = { ok: true; data: Data } | { ok: false; missing: boolean; denied: boolean; error: string };

async function readData(file: string): Promise<ReadResult> {
  try {
    const raw = JSON.parse(await readFile(file, 'utf8')) as Partial<Data>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not a JSON object');
    return {
      ok: true,
      data: {
        ...structuredClone(EMPTY),
        ...raw,
        controllers: Array.isArray(raw.controllers) ? raw.controllers : [],
        // Fill in fields added in later versions.
        groups: Array.isArray(raw.groups) ? raw.groups.map((g: Group) => ({ ...g, schedule: { ...DEFAULT_SCHEDULE, ...g.schedule }, presetMap: g.presetMap ?? {}, seasons: Array.isArray(g.seasons) ? g.seasons : [], resumeAfterMin: g.resumeAfterMin ?? null, setupDone: typeof g.setupDone === 'boolean' ? g.setupDone : hadSteps(g), exceptions: savedNights(g.exceptions) })) : [],
        settings: { ...EMPTY.settings, ...raw.settings, alerts: { ...DEFAULT_ALERTS, ...raw.settings?.alerts }, mqtt: { ...DEFAULT_MQTT, ...raw.settings?.mqtt }, energy: { ...DEFAULT_ENERGY, ...raw.settings?.energy } },
        history: Array.isArray(raw.history) ? raw.history.filter(validRecord) : [],
        runtime: raw.runtime ?? {},
        alerted: validAlerted(raw.alerted),
      },
    };
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    return { ok: false, missing: code === 'ENOENT', denied: code === 'EACCES' || code === 'EPERM', error: (err as Error).message };
  }
}

export class Store extends EventEmitter {
  data: Data = structuredClone(EMPTY);
  /** Set when the saved setup was unreadable at startup; shown in the UI until dismissed. */
  loadProblem: string | null = null;
  private file: string;
  private bak: string;
  private saveTimer: NodeJS.Timeout | null = null;
  private saving: Promise<void> = Promise.resolve();

  constructor(private dataDir: string) {
    super();
    this.file = path.join(dataDir, 'conductor.json');
    this.bak = `${this.file}.bak`;
  }

  async load(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    await this.lockDown();
    const main = await readData(this.file);
    if (main.ok) {
      this.data = main.data;
      await copyFile(this.file, this.bak).catch(() => {});
      await privately(this.bak);
      return;
    }
    const bak = await readData(this.bak);
    // Nothing is wrong with the setup itself: don't set it aside and start empty.
    if (main.denied || (main.missing && !bak.ok && bak.denied)) {
      throw new Error(`The saved setup in ${this.dataDir} belongs to another user, so it can't be read. Make the user the conductor runs as its owner (chown) and start again. Nothing was changed.`);
    }
    if (main.missing) {
      if (!bak.ok) return; // first run
      // The main file is gone but the backup isn't: restore it rather than start empty.
      this.data = bak.data;
      this.loadProblem = 'conductor.json was missing, so the backup copy (conductor.json.bak) was restored. Check your groups and schedules.';
    } else {
      // Keep the unreadable file so nothing is lost, then fall back to the backup.
      const aside = `${this.file}.corrupt-${Date.now()}`;
      await rename(this.file, aside).catch(() => {});
      if (bak.ok) {
        this.data = bak.data;
        this.loadProblem = `The saved setup could not be read (${main.error}), so the backup copy (conductor.json.bak) was restored. Check your groups and schedules. The unreadable file was kept as ${path.basename(aside)}.`;
      } else {
        this.loadProblem = `The saved setup could not be read (${main.error}) and there was no usable backup, so the conductor started empty. The unreadable file was kept as ${path.basename(aside)}.`;
      }
    }
    console.error(this.loadProblem);
    // Write the recovered setup back right away so it is the main file again.
    if (bak.ok) await this.writeNow().catch((e) => console.error('Save failed:', e));
  }

  /** Setup files hold alert and MQTT secrets: make the ones older versions wrote readable by this user only. */
  private async lockDown() {
    const names = await readdir(this.dataDir).catch(() => []);
    for (const n of names) if (/^conductor\..*json/.test(n)) await privately(path.join(this.dataDir, n));
  }

  /** Apply a change, emit 'change', and schedule a save. */
  update<T>(fn: (d: Data) => T): T {
    const result = fn(this.data);
    this.emit('change');
    this.scheduleSave();
    return result;
  }

  /** Write the current setup to a side file in DATA_DIR (e.g. before an import); returns its name. */
  async saveCopy(label: string): Promise<string> {
    const name = `conductor.${label}-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')}.json`;
    await writeFile(path.join(this.dataDir, name), JSON.stringify(this.data, null, 2), { mode: 0o600 });
    return name;
  }

  runtimeFor(groupId: string): PersistedRuntime {
    if (!Object.hasOwn(this.data.runtime, groupId)) this.data.runtime[groupId] = { hold: null, forced: null, anchor: null };
    return this.data.runtime[groupId];
  }

  private scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saving = this.saving.then(() => this.writeNow()).catch((e) => this.saveFailed(e));
    }, 200);
  }

  private async writeNow() {
    const tmp = `${this.file}.tmp`;
    const fh = await open(tmp, 'w', 0o600);
    try {
      await fh.chmod(0o600).catch(() => {}); // a leftover .tmp keeps its old mode
      await fh.writeFile(JSON.stringify(this.data, null, 2));
      await fh.sync(); // make sure the bytes are on disk before the rename makes them live
    } finally {
      await fh.close();
    }
    await rename(tmp, this.file);
    // Second copy of the version just written, used if conductor.json is ever unreadable.
    await copyFile(this.file, this.bak).catch(() => {});
    await privately(this.bak);
  }

  private saveFailed(e: unknown) {
    const msg = `Could not save settings: ${(e as Error).message}`;
    console.error(msg);
    // Shown in the activity log (wired up in index.ts) so a full or read-only disk is noticed.
    this.emit('save-error', msg);
  }

  async flush(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.saving = this.saving.then(() => this.writeNow());
    }
    await this.saving;
  }
}

/** Saved one-off dates, each checked like a new one; a bad one (edited by hand, say) is dropped rather than breaking the schedule. */
function savedNights(list: unknown): NightException[] | undefined {
  if (!Array.isArray(list)) return undefined;
  const out = new Map<string, NightException>();
  for (const e of list) {
    try {
      const [ok] = checkNights([e]);
      if (ok && !out.has(ok.date)) out.set(ok.date, ok);
    } catch {
      // dropped
    }
  }
  return [...out.values()].sort((a, b) => a.date.localeCompare(b.date));
}
