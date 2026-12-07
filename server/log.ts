// In-memory event log shown in the UI (and echoed to stdout for `docker logs`).

import { EventEmitter } from 'node:events';
import type { LogEntry } from '../shared/types.js';

const MAX = 300;

export class EventLog extends EventEmitter {
  entries: LogEntry[] = [];

  add(level: LogEntry['level'], msg: string) {
    const entry: LogEntry = { at: new Date().toISOString(), level, msg };
    this.entries.push(entry);
    if (this.entries.length > MAX) this.entries.splice(0, this.entries.length - MAX);
    const line = `${new Date().toLocaleString()}  ${level === 'info' ? '' : level.toUpperCase() + ': '}${msg}`;
    (level === 'error' ? console.error : console.log)(line);
    this.emit('change');
  }

  info = (msg: string) => this.add('info', msg);
  warn = (msg: string) => this.add('warn', msg);
  error = (msg: string) => this.add('error', msg);
}
