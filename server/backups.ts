// Copies of each controller's presets.json and cfg.json, kept on the conductor
// so a bad restore or a factory reset is never the end of a show.

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { EventEmitter } from 'node:events';
import type { BackupEntry } from '../shared/types.js';
import type { EventLog } from './log.js';
import type { Store } from './store.js';
import { getText } from './wled/client.js';

const KEEP_PER_KIND = 30;
const NAME_RE = /^(\d{8}T\d{6}Z)-(presets|cfg)\.json$/;

const stamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const unstamp = (s: string) =>
  `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

export class Backups {
  constructor(private dir: string) {}

  private dirFor(controllerId: string) {
    if (!/^[a-z0-9-]+$/i.test(controllerId)) throw new Error('bad controller id');
    return path.join(this.dir, controllerId);
  }

  async list(controllerId: string): Promise<BackupEntry[]> {
    let names: string[];
    try {
      names = await readdir(this.dirFor(controllerId));
    } catch {
      return [];
    }
    const out: BackupEntry[] = [];
    for (const n of names) {
      const m = NAME_RE.exec(n);
      if (!m) continue;
      // A file pruned by a backup running at the same time is simply skipped.
      const st = await stat(path.join(this.dirFor(controllerId), n)).catch(() => null);
      if (!st) continue;
      out.push({ id: n.replace(/\.json$/, ''), controllerId, at: unstamp(m[1]), kind: m[2] as BackupEntry['kind'], size: st.size });
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }

  async read(controllerId: string, backupId: string): Promise<string> {
    if (!NAME_RE.test(`${backupId}.json`)) throw new Error('Unknown backup');
    return readFile(path.join(this.dirFor(controllerId), `${backupId}.json`), 'utf8');
  }

  /**
   * Download presets.json and cfg.json from the controller and store them,
   * skipping a file when it is identical to the newest stored copy.
   */
  async take(controllerId: string, host: string): Promise<{ saved: BackupEntry['kind'][] }> {
    const dir = this.dirFor(controllerId);
    await mkdir(dir, { recursive: true });
    const existing = await this.list(controllerId);
    const saved: BackupEntry['kind'][] = [];
    const ts = stamp();
    for (const kind of ['presets', 'cfg'] as const) {
      const text = await getText(host, `/${kind}.json`, 8000);
      JSON.parse(text); // refuse to store something that isn't JSON
      const latest = existing.find((e) => e.kind === kind);
      if (latest && hash(await this.read(controllerId, latest.id)) === hash(text)) continue;
      await writeFile(path.join(dir, `${ts}-${kind}.json`), text);
      saved.push(kind);
    }
    await this.prune(controllerId);
    return { saved };
  }

  async removeAll(controllerId: string) {
    await rm(this.dirFor(controllerId), { recursive: true, force: true });
  }

  private async prune(controllerId: string) {
    const all = await this.list(controllerId);
    for (const kind of ['presets', 'cfg'] as const) {
      for (const old of all.filter((e) => e.kind === kind).slice(KEEP_PER_KIND)) {
        await rm(path.join(this.dirFor(controllerId), `${old.id}.json`), { force: true });
      }
    }
  }
}

interface DeviceSource extends EventEmitter {
  get(id: string): { online: boolean; wrongDevice?: string | null } | undefined;
}

/**
 * Takes a backup of each controller once a day and soon after its presets
 * change. Unchanged files aren't stored again, so this costs no space when
 * nothing changed.
 */
export class AutoBackup {
  private timer: NodeJS.Timeout | null = null;
  private firstRun: NodeJS.Timeout | null = null;
  private pending = new Map<string, NodeJS.Timeout>();
  private lastRun = new Map<string, number>();
  private running = new Map<string, Promise<void>>();
  /** Last backup made because presets changed, per controller. */
  private lastChange = new Map<string, number>();
  private failing = new Set<string>();

  constructor(
    private backups: Backups,
    private store: Store,
    private devices: DeviceSource,
    private log: EventLog,
    private opts = { checkEveryMs: 3_600_000, maxAgeMs: 86_400_000, afterChangeMs: 60_000, firstCheckMs: 120_000, minChangeGapMs: 3_600_000 },
  ) {}

  /** Online and the controller it was added as: never back up another device under its name. */
  private usable(id: string) {
    const conn = this.devices.get(id);
    return !!conn?.online && !conn.wrongDevice;
  }

  start() {
    this.devices.on('presets', this.onPresets);
    const check = () => void this.checkAll().catch((err) => this.log.warn(`Automatic backup check failed: ${(err as Error).message}`));
    this.timer = setInterval(check, this.opts.checkEveryMs);
    this.firstRun = setTimeout(check, this.opts.firstCheckMs);
  }

  stop() {
    this.devices.off('presets', this.onPresets);
    if (this.timer) clearInterval(this.timer);
    if (this.firstRun) clearTimeout(this.firstRun);
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
  }

  /**
   * Presets changed: back up a minute later, so a burst of edits makes one
   * backup, and at most once an hour, so an evening of editing doesn't push
   * older (known-good) backups out of the 30 kept.
   */
  private onPresets = (id: string) => {
    if (this.pending.has(id)) return;
    const gap = (this.lastChange.get(id) ?? -Infinity) + this.opts.minChangeGapMs - Date.now();
    this.pending.set(
      id,
      setTimeout(
        () => {
          this.pending.delete(id);
          this.lastChange.set(id, Date.now());
          void this.run(id, 'presets changed');
        },
        Math.max(this.opts.afterChangeMs, gap),
      ),
    );
  };

  /** Back up every online controller whose last backup is a day old or more. */
  async checkAll() {
    const now = Date.now();
    for (const c of this.store.data.controllers) {
      if (!this.usable(c.id)) continue;
      let last = this.lastRun.get(c.id);
      if (last === undefined) {
        const newest = (await this.backups.list(c.id))[0];
        last = newest ? Date.parse(newest.at) : 0;
      }
      if (now - last >= this.opts.maxAgeMs) await this.run(c.id, 'daily');
    }
  }

  private run(id: string, why: string): Promise<void> {
    const busy = this.running.get(id);
    if (busy) return busy;
    const p = this.take(id, why).finally(() => this.running.delete(id));
    this.running.set(id, p);
    return p;
  }

  private async take(id: string, why: string) {
    const c = this.store.data.controllers.find((x) => x.id === id);
    if (!c || !this.usable(id)) return;
    this.lastRun.set(id, Date.now());
    try {
      const { saved } = await this.backups.take(c.id, c.host);
      if (saved.length) this.log.info(`Backed up ${c.name} (${saved.join(' and ')}, ${why})`);
      if (this.failing.delete(id)) this.log.info(`Automatic backups of ${c.name} are working again`);
    } catch (err) {
      // Warn once until it works again, not every hour.
      if (!this.failing.has(id)) this.log.warn(`Automatic backup of ${c.name} failed: ${(err as Error).message}`);
      this.failing.add(id);
      this.lastRun.delete(id); // try again at the next hourly check
    }
  }
}
