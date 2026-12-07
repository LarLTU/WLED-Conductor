// JSON-file persistence. Small data, so the whole document lives in memory
// and is written atomically (temp file + rename) shortly after each change.

import { EventEmitter } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Controller, Group, Settings } from '../shared/types.js';

export interface PersistedRuntime {
  hold: { since: string; reason: string; windowKey: string | null } | null;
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
  settings: { latitude: null, longitude: null },
  runtime: {},
};

export class Store extends EventEmitter {
  data: Data = structuredClone(EMPTY);
  private file: string;
  private saveTimer: NodeJS.Timeout | null = null;
  private saving: Promise<void> = Promise.resolve();

  constructor(private dataDir: string) {
    super();
    this.file = path.join(dataDir, 'conductor.json');
  }

  async load(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Partial<Data>;
      this.data = {
        ...structuredClone(EMPTY),
        ...raw,
        settings: { ...EMPTY.settings, ...raw.settings },
        runtime: raw.runtime ?? {},
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Keep the unreadable file so nothing is lost, and start fresh.
        const backup = `${this.file}.corrupt-${Date.now()}`;
        await rename(this.file, backup).catch(() => {});
        console.error(`Could not read ${this.file} (${(err as Error).message}); moved it to ${backup}`);
      }
    }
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
      this.saving = this.saving.then(() => this.writeNow()).catch((e) => console.error('Save failed:', e));
    }, 200);
  }

  private async writeNow() {
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, JSON.stringify(this.data, null, 2));
    await rename(tmp, this.file);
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
