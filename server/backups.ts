// Copies of each controller's presets.json and cfg.json, kept on the conductor
// so a bad restore or a factory reset is never the end of a show.

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BackupEntry } from '../shared/types.js';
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
      const st = await stat(path.join(this.dirFor(controllerId), n));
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
