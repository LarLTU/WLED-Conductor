// Event log shown in the UI's Activity tab and echoed to stdout (`docker logs`).
// It is also appended to DATA_DIR/activity.jsonl so it survives restarts; that
// file is rotated to activity.1.jsonl when it passes about 1 MB.

import { EventEmitter } from 'node:events';
import { appendFile, readFile, rename, stat } from 'node:fs/promises';
import type { LogEntry } from '../shared/types.js';

const MAX = 300;
/** Warnings and errors are kept longer: a busy show fills the list above in a few hours. */
const MAX_PROBLEMS = 200;
const ROTATE_BYTES = 1_000_000;

export class EventLog extends EventEmitter {
  entries: LogEntry[] = [];
  /** The latest warnings and errors, also the ones that have dropped out of `entries`. */
  problems: LogEntry[] = [];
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
    // The previous file too: the current one is short just after a rotation, and problems can be far back.
    // The line break keeps a torn last line in it from spoiling the next one.
    let text = (await readFile(this.rotated(), 'utf8').catch(() => '')) + '\n';
    try {
      text += await readFile(this.file, 'utf8');
      this.size = (await stat(this.file)).size;
    } catch {
      // no log yet
    }
    for (const line of text.split('\n')) {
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
    const entry = { ...e };
    this.entries.push(entry);
    if (this.entries.length > MAX) this.entries.splice(0, this.entries.length - MAX);
    if (entry.level === 'info') return;
    this.problems.push(entry); // the same object, so a repeat counts in both lists
    if (this.problems.length > MAX_PROBLEMS) this.problems.splice(0, this.problems.length - MAX_PROBLEMS);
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
