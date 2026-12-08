// JSON-file persistence. Small data, so the whole document lives in memory
// and is written atomically (temp file + fsync + rename) shortly after each
// change. A copy is kept as conductor.json.bak and used if the main file is
// ever unreadable (e.g. damaged by a power cut or a failing disk).

import { EventEmitter } from 'node:events';
import { copyFile, mkdir, open, readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import type { Controller, Group, Settings } from '../shared/types.js';

export interface PersistedRuntime {
  /** windowKey is only present in files written by older versions. */
  /** lightsOff: keep sending "off" to members that come online (Stop pressed during show hours). */
  hold: { since: string; reason: string; lightsOff?: boolean; windowKey?: string | null } | null;
  forced: { start: string; sawScheduled: boolean } | null;
  anchor: { at: string; windowKey: string } | null;
}

export interface Data {
  version: 1;
  controllers: Controller[];
  groups: Group[];
  settings: Settings;
  runtime: Record<string, PersistedRuntime>;
}

const EMPTY: Data = {
  version: 1,
  controllers: [],
  groups: [],
  settings: { latitude: null, longitude: null, timezone: null },
  runtime: {},
};

type ReadResult = { ok: true; data: Data } | { ok: false; missing: boolean; error: string };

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
        groups: Array.isArray(raw.groups) ? raw.groups : [],
        settings: { ...EMPTY.settings, ...raw.settings },
        runtime: raw.runtime ?? {},
      },
    };
  } catch (err) {
    return { ok: false, missing: (err as NodeJS.ErrnoException).code === 'ENOENT', error: (err as Error).message };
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
    const main = await readData(this.file);
    if (main.ok) {
      this.data = main.data;
      await copyFile(this.file, this.bak).catch(() => {});
      return;
    }
    const bak = await readData(this.bak);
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

  /** Apply a change, emit 'change', and schedule a save. */
  update<T>(fn: (d: Data) => T): T {
    const result = fn(this.data);
    this.emit('change');
    this.scheduleSave();
    return result;
  }

  runtimeFor(groupId: string): PersistedRuntime {
    return (this.data.runtime[groupId] ??= { hold: null, forced: null, anchor: null });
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
    const fh = await open(tmp, 'w');
    try {
      await fh.writeFile(JSON.stringify(this.data, null, 2));
      await fh.sync(); // make sure the bytes are on disk before the rename makes them live
    } finally {
      await fh.close();
    }
    await rename(tmp, this.file);
    // Second copy of the version just written, used if conductor.json is ever unreadable.
    await copyFile(this.file, this.bak).catch(() => {});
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
