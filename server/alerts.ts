// Failure alerts: post to ntfy, Discord or any JSON webhook (Home Assistant and
// others) when something goes wrong during a show, and again when it's fixed.
//
//   - a controller offline for N minutes during a show
//   - a controller online but not showing the show for N minutes
//   - a group whose schedule can't run (no location, bad times)
//   - anything logged as an error (save failures and the like)
//   - optionally, a short report when each show ends

import type { EventEmitter } from 'node:events';
import type { AlertSettings, Group, LogEntry, ShowRecord } from '../shared/types.js';
import type { EngineSource } from './history.js';
import { showReport } from './history.js';
import type { EventLog } from './log.js';
import { appZone } from './schedule.js';
import type { Store } from './store.js';

export interface AlertMessage {
  title: string;
  message: string;
  /** problem = something needs attention, ok = it's fixed, info = test or report */
  level: 'problem' | 'ok' | 'info';
}

export type AlertSender = (cfg: AlertSettings, m: AlertMessage) => Promise<void>;

/** The same error alert is sent at most this often. */
const ERROR_COOLDOWN_MS = 60 * 60_000;
/** A problem must stay gone this long before it counts as fixed, so a flapping controller still alerts. */
const CLEAR_AFTER_MS = 60_000;

interface DeviceSource {
  get(id: string): { online: boolean } | undefined;
  nameOf(id: string): string;
}

interface Watch {
  since: number;
  alerted: boolean;
  /** When the problem was last seen gone (it is cleared after CLEAR_AFTER_MS). */
  goodSince?: number;
  /** Sent when the problem clears, if the alert went out. Null = clear silently. */
  recovery: () => AlertMessage | null;
}

export class Alerts {
  private watch = new Map<string, Watch>();
  private errorSentAt = new Map<string, number>();
  private failing = false;

  constructor(
    private store: Store,
    private devices: DeviceSource,
    private engine: EngineSource,
    private log: EventLog,
    private history: EventEmitter,
    private sender: AlertSender = postAlert,
  ) {}

  start() {
    this.engine.on('tick', this.onTick);
    this.log.on('entry', this.onEntry);
    this.history.on('ended', this.onEnded);
  }

  stop() {
    this.engine.off('tick', this.onTick);
    this.log.off('entry', this.onEntry);
    this.history.off('ended', this.onEnded);
  }

  private get cfg(): AlertSettings {
    return this.store.data.settings.alerts;
  }

  private onTick = (now: Date) => {
    if (!this.cfg.url) {
      this.watch.clear();
      return;
    }
    const t = now.getTime();
    const limit = this.cfg.afterMinutes * 60_000;
    const mins = `${this.cfg.afterMinutes} minute${this.cfg.afterMinutes === 1 ? '' : 's'}`;
    const rt = this.engine.runtime();
    const seen = new Set<string>();
    const bad = (key: string, after: number, msg: AlertMessage, recovery: Watch['recovery']) => {
      seen.add(key);
      let w = this.watch.get(key);
      if (!w) this.watch.set(key, (w = { since: t, alerted: false, recovery }));
      w.recovery = recovery;
      w.goodSince = undefined;
      if (!w.alerted && t - w.since >= after) {
        w.alerted = true;
        this.send(msg);
      }
    };

    for (const g of this.store.data.groups) {
      const r = rt[g.id];
      if (!r) continue;
      if (g.enabled && r.problem && (g.schedule.mode === 'sun' || g.schedule.mode === 'times')) {
        bad(`problem:${g.id}`, 0, { title: `${g.name}: the show can't run`, message: r.problem, level: 'problem' }, () => {
          // Only "fixed" if the group still runs on a schedule; not when it was turned off or deleted.
          const now = this.store.data.groups.find((x) => x.id === g.id);
          const ok = now && now.enabled && (now.schedule.mode === 'sun' || now.schedule.mode === 'times') && !this.engine.runtime()[g.id]?.problem;
          return ok ? { title: `${g.name}: schedule fixed`, message: 'The show can run again.', level: 'ok' } : null;
        });
      }
      if (r.phase !== 'show') continue;
      for (const id of g.controllerIds) {
        const name = this.devices.nameOf(id);
        if (!this.devices.get(id)?.online) {
          bad(`offline:${id}`, limit, { title: `${name} is offline`, message: `${name} has been offline for ${mins} during the ${g.name} show.`, level: 'problem' }, () =>
            this.devices.get(id)?.online ? { title: `${name} is back online`, message: `${name} is back online.`, level: 'ok' } : null,
          );
        } else if (r.inSync[id] === false) {
          const note = r.notes[id] ? ` (${r.notes[id]})` : '';
          bad(
            `sync:${id}`,
            limit,
            { title: `${name} is out of step`, message: `${name} hasn't been showing the ${g.name} show for ${mins}${note}.`, level: 'problem' },
            () => (this.inStep(g.id, id) ? { title: `${name} is back in step`, message: `${name} is showing the ${g.name} show again.`, level: 'ok' } : null),
          );
        }
      }
    }

    for (const [key, w] of this.watch) {
      if (seen.has(key)) continue;
      w.goodSince ??= t;
      if (t - w.goodSince < CLEAR_AFTER_MS) continue;
      this.watch.delete(key);
      const msg = w.alerted ? w.recovery() : null;
      if (msg) this.send(msg);
    }
  };

  /** Whether a controller is online, in the group and showing its show right now. */
  private inStep(groupId: string, id: string): boolean {
    const g = this.store.data.groups.find((x) => x.id === groupId);
    const r = this.engine.runtime()[groupId];
    return !!g && g.controllerIds.includes(id) && r?.phase === 'show' && !!this.devices.get(id)?.online && r.inSync[id] === true;
  }

  /** Alert about a problem found before alerts started (a setup restored from its backup copy). */
  startupNotice(msg: string | null) {
    if (msg && this.cfg.url) this.send({ title: 'WLED Conductor: setup restored', message: msg, level: 'problem' });
  }

  private onEntry = (e: LogEntry) => {
    if (e.level !== 'error' || !this.cfg.url) return;
    // Key on the first line only: stack traces differ between otherwise identical errors.
    const key = e.msg.split('\n')[0].slice(0, 200);
    const last = this.errorSentAt.get(key) ?? 0;
    if (Date.now() - last < ERROR_COOLDOWN_MS) return;
    if (this.errorSentAt.size > 100) this.errorSentAt.clear();
    this.errorSentAt.set(key, Date.now());
    this.send({ title: 'WLED Conductor error', message: e.msg, level: 'problem' });
  };

  private onEnded = (rec: ShowRecord, _g: Group | undefined) => {
    if (!this.cfg.url || !this.cfg.summary) return;
    // No report for a group that was deleted, or for a show closed after a long restart.
    if (rec.endedBy === 'Group deleted' || rec.endedBy === 'Conductor restarted') return;
    const r = showReport(rec, appZone(this.store.data.settings));
    this.send({ title: r.title, message: r.message, level: 'info' });
  };

  /** Send now with the saved settings; resolves when delivered, rejects with the reason. */
  async test(): Promise<void> {
    await this.sender(this.cfg, { title: 'Test alert from WLED Conductor', message: 'Alerts are working.', level: 'info' });
  }

  private send(m: AlertMessage) {
    const cfg = this.cfg;
    if (!cfg.url) return;
    this.sender(cfg, m).then(
      () => {
        this.log.info(`Alert sent: ${m.title}`);
        if (this.failing) this.log.info('Alerts are being delivered again');
        this.failing = false;
      },
      (err: Error) => {
        // Warn once until it works again. Never at error level: that would trigger another alert.
        if (!this.failing) this.log.warn(`Could not send alert "${m.title}": ${err.message}`);
        else this.log.info(`Alert not sent: ${m.title}`);
        this.failing = true;
      },
    );
  }
}

/** Header values must be ASCII; ntfy accepts RFC 2047 encoding for anything else. */
const headerSafe = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);

export async function postAlert(cfg: AlertSettings, m: AlertMessage): Promise<void> {
  if (!cfg.url) throw new Error('No alert address is set');
  const url = new URL(cfg.url);
  let headers: Record<string, string>;
  let body: string;
  switch (cfg.format) {
    case 'ntfy':
      headers = {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: headerSafe(m.title),
        Priority: m.level === 'problem' ? 'high' : 'default',
        Tags: m.level === 'problem' ? 'warning' : m.level === 'ok' ? 'white_check_mark' : 'bulb',
      };
      body = m.message;
      break;
    case 'discord':
      headers = { 'Content-Type': 'application/json' };
      body = JSON.stringify({ username: 'WLED Conductor', content: `**${m.title}**\n${m.message}`.slice(0, 2000) });
      break;
    default:
      headers = { 'Content-Type': 'application/json' };
      body = JSON.stringify({ source: 'wled-conductor', title: m.title, message: m.message, level: m.level, at: new Date().toISOString() });
  }
  // fetch refuses URLs with a user name and password (https://user:pass@ntfy.example/topic): send them as Basic auth.
  if (url.username || url.password) {
    const decode = (x: string) => {
      try {
        return decodeURIComponent(x);
      } catch {
        return x; // a literal "%" that isn't an escape
      }
    };
    headers.Authorization = `Basic ${Buffer.from(`${decode(url.username)}:${decode(url.password)}`).toString('base64')}`;
    url.username = '';
    url.password = '';
  }
  const res = await fetch(url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  // Only the status matters; don't hold the connection open reading the body.
  await res.body?.cancel().catch(() => {});
  if (res.status >= 300 && res.status < 400) {
    const to = res.headers.get('location');
    throw new Error(`the address redirects${to ? ` to ${to.slice(0, 200)}` : ''}; use that address instead`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`);
}
