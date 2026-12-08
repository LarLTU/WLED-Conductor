// Event log shown in the UI's Activity tab and echoed to stdout (`docker logs`).
// It is also appended to DATA_DIR/activity.jsonl so it survives restarts; that
// file is rotated to activity.1.jsonl when it passes about 1 MB.

import { EventEmitter } from 'node:events';
import { appendFile, readFile, rename, stat } from 'node:fs/promises';
import type { LogEntry } from '../shared/types.js';

const MAX = 300;
const ROTATE_BYTES = 1_000_000;

export class EventLog extends EventEmitter {
  entries: LogEntry[] = [];
  private size = 0;
  private writing: Promise<void> = Promise.resolve();
  /** Time zone for the timestamps printed to stdout; undefined = the server's. */
  timeZone: () => string | undefined = () => undefined;

  /** @param file JSONL file to persist to; omit to keep the log in memory only. */
  constructor(private file?: string) {
    super();
  }

  /** Load the most recent entries from the log file. */
  async load(): Promise<void> {
    if (!this.file) return;
    let text = '';
    try {
      text = await readFile(this.file, 'utf8');
      this.size = (await stat(this.file)).size;
    } catch {
      // no log yet
    }
    // Just after a rotation the current file is short; include the previous one.
    if (text.split('\n').length < MAX) {
      const prev = await readFile(this.rotated(), 'utf8').catch(() => '');
      text = prev + text;
    }
    for (const line of text.split('\n').slice(-MAX * 2)) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as LogEntry;
        if (typeof e.at === 'string' && typeof e.msg === 'string' && ['info', 'warn', 'error'].includes(e.level)) this.push(e);
      } catch {
        // a torn last line after a power cut; skip it
      }
    }
  }

  add(level: LogEntry['level'], msg: string) {
    const entry: LogEntry = { at: new Date().toISOString(), level, msg };
    this.push(entry);
    const line = `${new Date().toLocaleString([], { timeZone: this.timeZone() })}  ${level === 'info' ? '' : level.toUpperCase() + ': '}${msg}`;
    (level === 'error' ? console.error : console.log)(line);
    this.persist(entry);
    this.emit('entry', entry);
    this.emit('change');
  }

  info = (msg: string) => this.add('info', msg);
  warn = (msg: string) => this.add('warn', msg);
  error = (msg: string) => this.add('error', msg);

  /** Wait for pending writes to the log file. */
  flush(): Promise<void> {
    return this.writing;
  }

  /** Add to the in-memory list, folding an identical repeat of the last line into it. */
  private push(e: LogEntry) {
    const last = this.entries[this.entries.length - 1];
    if (last && last.level === e.level && last.msg === e.msg) {
      last.count = (last.count ?? 1) + (e.count ?? 1);
      last.at = e.at;
      return;
    }
    this.entries.push({ ...e });
    if (this.entries.length > MAX) this.entries.splice(0, this.entries.length - MAX);
  }

  private rotated() {
    return this.file!.replace(/\.jsonl$/, '.1.jsonl');
  }

  private persist(e: LogEntry) {
    const file = this.file;
    if (!file) return;
    const line = JSON.stringify(e) + '\n';
    this.writing = this.writing
      .then(async () => {
        if (this.size + line.length > ROTATE_BYTES) {
          await rename(file, this.rotated()).catch(() => {});
          this.size = 0;
        }
        await appendFile(file, line);
        this.size += Buffer.byteLength(line);
      })
      .catch(() => {});
  }
}
