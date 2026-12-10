// Controller health over the last 7 days: Wi-Fi signal, frame rate, power,
// time online and restarts, sampled every minute and kept as hourly figures
// (in health.json in the data folder). A controller whose signal stays weak,
// or that keeps restarting (often a failing power supply or water in a
// connector), is reported in the activity log and through the alerts.

import { EventEmitter } from 'node:events';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { watts } from '../shared/power.js';
import type { ControllerHealth, HealthHour } from '../shared/types.js';
import type { AlertMessage } from './alerts.js';
import type { EventLog } from './log.js';
import type { Store } from './store.js';

/** Only tests change these. */
export const healthTiming = {
  sampleMs: 60_000,
  saveMs: 10 * 60_000,
};
const KEEP_HOURS = 7 * 24;
const HOUR = 3_600_000;
/** Weak Wi-Fi: below this (WLED's signal quality, %) for LOW_FOR samples in a row. */
export const LOW_SIGNAL = 30;
const LOW_FOR = 30;
/** Back to normal after this many samples in a row at or above OK_SIGNAL. */
const OK_SIGNAL = 40;
const OK_FOR = 10;
/** Restarts within this window that are worth an alert. */
const REBOOT_WINDOW_MS = 12 * HOUR;
export const REBOOTS_ALERT = 3;
/** A restart the conductor asked for (a settings fix, a restore) isn't counted: the first one seen within this long. */
const EXPECT_MS = 20 * 60_000;
/** A boot time (now minus uptime) this much later than the last one is a restart; less is reading jitter. */
const BOOT_SLACK_MS = 90_000;

interface Bucket {
  /** Start of the hour (epoch ms). */
  h: number;
  /** Samples taken, and how many of them online. */
  n: number;
  on: number;
  sig: number;
  sigN: number;
  sigMin: number | null;
  fps: number;
  fpsN: number;
  w: number;
  wN: number;
  /** Restarts seen in this hour. */
  rb: number;
}

interface Track {
  hours: Bucket[];
  /** When it last booted (now minus its uptime), as last seen. */
  bootAt?: number;
  /** Restart times (ms), the last few. */
  reboots: number[];
  rebootAlertAt?: number;
  /** Weak-signal tracking: samples in a row below / back above the limits, and whether it was reported. */
  low: number;
  ok: number;
  weak: boolean;
}

interface Conn {
  online: boolean;
  wrongDevice?: string | null;
  info: { signal?: number; fps?: number; uptime?: number; pwr?: number } | null;
}

export class Health extends EventEmitter {
  private tracks = new Map<string, Track>();
  private timer: NodeJS.Timeout | null = null;
  private saver: NodeJS.Timeout | null = null;
  private expected = new Map<string, number>();
  private dirty = false;
  /** Saves run one after another, never over each other. */
  private saving: Promise<void> = Promise.resolve();

  constructor(
    private store: Store,
    private devices: { get(id: string): Conn | undefined; nameOf(id: string): string; on?(ev: 'rebooted', fn: (id: string) => void): unknown; off?(ev: 'rebooted', fn: (id: string) => void): unknown },
    private log: EventLog,
    /** Where the figures are kept; null = only in memory (tests). */
    private file: string | null,
    private notify: (m: AlertMessage) => void = () => {},
  ) {
    super();
  }

  async load(now = Date.now()) {
    if (!this.file) return;
    try {
      const raw = JSON.parse(await readFile(this.file, 'utf8')) as Record<string, Partial<Track>>;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
      for (const [id, t] of Object.entries(raw)) {
        if (!t || !Array.isArray(t.hours)) continue;
        // Only plausible times: a hand-edited file or one written with the clock far off is cleaned up.
        const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > now - KEEP_HOURS * HOUR && v <= now + HOUR;
        const seen = new Set<number>();
        const hours = t.hours
          .filter((b) => b && ok(b.h) && b.h % HOUR === 0 && !seen.has(b.h) && !!seen.add(b.h))
          .map(cleanBucket)
          .sort((a, b) => a.h - b.h);
        this.tracks.set(id, {
          hours,
          bootAt: ok(t.bootAt) ? t.bootAt : undefined,
          reboots: Array.isArray(t.reboots) ? t.reboots.filter(ok) : [],
          rebootAlertAt: ok(t.rebootAlertAt) ? t.rebootAlertAt : undefined,
          low: 0,
          ok: 0,
          weak: t.weak === true,
        });
      }
    } catch {
      // Missing or unreadable: start again.
    }
  }

  /** A restart seen between samples (the connection notices every one): counted right away. */
  private onRebooted = (id: string) => {
    // The connection reports it before it takes in the new uptime.
    setImmediate(() => this.observe(id, Date.now()));
  };

  start() {
    this.devices.on?.('rebooted', this.onRebooted);
    this.timer = setInterval(() => this.sample(), healthTiming.sampleMs);
    this.saver = setInterval(() => void this.save(), healthTiming.saveMs);
    this.timer.unref?.();
    this.saver.unref?.();
  }

  async stop() {
    this.devices.off?.('rebooted', this.onRebooted);
    if (this.timer) clearInterval(this.timer);
    if (this.saver) clearInterval(this.saver);
    await this.save();
  }

  /** The conductor is about to restart this controller (a settings fix): don't count it. */
  expectRestart(id: string, now = Date.now()) {
    // Until the first restart is seen, or this long.
    this.expected.set(id, now + EXPECT_MS);
  }

  /** A different device now answers as this controller (a new address, a replacement): start its restart and signal tracking afresh. */
  resetController(id: string) {
    const t = this.tracks.get(id);
    if (!t) return;
    t.bootAt = undefined;
    t.low = 0;
    t.ok = 0;
    t.weak = false;
    this.dirty = true;
    this.emit('change');
  }

  /** Take one sample of every controller. */
  sample(now = Date.now()) {
    const ids = new Set(this.store.data.controllers.map((c) => c.id));
    for (const id of [...this.tracks.keys()]) if (!ids.has(id)) this.tracks.delete(id);
    for (const c of this.store.data.controllers) {
      const t = this.track(c.id);
      const b = this.bucket(t, now);
      b.n++;
      const conn = this.devices.get(c.id);
      const info = conn?.online && !conn.wrongDevice ? conn.info : null;
      if (info) {
        b.on++;
        if (typeof info.signal === 'number') {
          b.sig += info.signal;
          b.sigN++;
          b.sigMin = b.sigMin === null ? info.signal : Math.min(b.sigMin, info.signal);
        }
        if (typeof info.fps === 'number') {
          b.fps += info.fps;
          b.fpsN++;
        }
        const w = watts(info, c.volts);
        if (w !== null) {
          b.w += w;
          b.wN++;
        }
        this.boot(c.id, c.name, t, info.uptime, now);
        this.signal(c.id, c.name, t, info.signal);
      } else {
        // Weak-signal runs count minutes in a row it was seen, not across a time offline.
        t.low = 0;
        t.ok = 0;
      }
    }
    this.dirty = true;
    this.emit('change');
  }

  private track(id: string): Track {
    let t = this.tracks.get(id);
    if (!t) this.tracks.set(id, (t = { hours: [], reboots: [], low: 0, ok: 0, weak: false }));
    return t;
  }

  /** This hour's figures, kept in order and to the last 7 days (also when the clock is set back or forward). */
  private bucket(t: Track, now: number): Bucket {
    const h = Math.floor(now / HOUR) * HOUR;
    const last = t.hours[t.hours.length - 1];
    if (last?.h === h) return last;
    let b = t.hours.find((x) => x.h === h);
    if (!b) {
      b = { h, n: 0, on: 0, sig: 0, sigN: 0, sigMin: null, fps: 0, fpsN: 0, w: 0, wN: 0, rb: 0 };
      t.hours.push(b);
      t.hours.sort((x, y) => x.h - y.h);
    }
    t.hours = t.hours.filter((x) => x.h > now - KEEP_HOURS * HOUR && x.h <= now);
    return b;
  }

  /** A restart seen by the connection: count it now if its new boot time shows one. */
  private observe(id: string, now: number) {
    const c = this.store.data.controllers.find((x) => x.id === id);
    const conn = this.devices.get(id);
    if (!c || !conn?.online || conn.wrongDevice || !conn.info) return;
    const t = this.track(id);
    // The connection saw uptime go down, so it did restart: any later boot time counts.
    if (this.boot(id, c.name, t, conn.info.uptime, now, 5000)) {
      this.dirty = true;
      this.emit('change');
    }
  }

  /**
   * Compare its boot time (now minus uptime) with the last one: later means it restarted, also when it
   * restarted several times between samples or while it was off. Returns whether it did.
   */
  private boot(id: string, name: string, t: Track, uptime: number | undefined, now: number, slack = BOOT_SLACK_MS): boolean {
    if (typeof uptime !== 'number' || !Number.isFinite(uptime)) return false;
    const at = now - uptime * 1000;
    if (t.bootAt === undefined || at <= t.bootAt + slack) {
      // Uptime read a little late makes the boot time look earlier: keep the latest.
      t.bootAt = Math.max(t.bootAt ?? at, at);
      return false;
    }
    t.bootAt = at;
    this.restarted(id, name, t, this.bucket(t, now), now);
    return true;
  }

  private restarted(id: string, name: string, t: Track, b: Bucket, now: number) {
    const expected = (this.expected.get(id) ?? 0) >= now;
    this.expected.delete(id);
    if (expected) return;
    b.rb++;
    t.reboots = [...t.reboots, now].filter((x) => x > now - 7 * 24 * HOUR).slice(-50);
    const recent = t.reboots.filter((x) => x > now - REBOOT_WINDOW_MS).length;
    if (recent >= REBOOTS_ALERT && (t.rebootAlertAt === undefined || t.rebootAlertAt < now - REBOOT_WINDOW_MS)) {
      t.rebootAlertAt = now;
      const msg = `${name} restarted ${recent} times in the last 12 hours. That is often a power supply that is failing or too small, a loose connection, or water in a connector.`;
      this.log.warn(msg);
      this.notify({ title: `${name} keeps restarting`, message: msg, level: 'problem' });
    }
  }

  private signal(id: string, name: string, t: Track, signal: number | undefined) {
    if (typeof signal !== 'number') {
      // No Wi-Fi reading (on Ethernet now): nothing to call weak.
      t.low = 0;
      t.ok = 0;
      t.weak = false;
      return;
    }
    if (signal < LOW_SIGNAL) {
      t.low++;
      t.ok = 0;
    } else {
      t.low = 0;
      t.ok = signal >= OK_SIGNAL ? t.ok + 1 : 0;
    }
    if (!t.weak && t.low >= LOW_FOR) {
      t.weak = true;
      const msg = `${name}'s Wi-Fi signal has been weak (${signal}%) for ${LOW_FOR} minutes, so it may drop out during the show. Move the access point or the controller closer, or use an external antenna.`;
      this.log.warn(msg);
      this.notify({ title: `${name} has a weak Wi-Fi signal`, message: msg, level: 'problem' });
    } else if (t.weak && t.ok >= OK_FOR) {
      t.weak = false;
      this.log.info(`${name}'s Wi-Fi signal is good again (${signal}%)`);
      this.notify({ title: `${name}'s Wi-Fi signal is good again`, message: `${name}'s Wi-Fi signal is good again (${signal}%).`, level: 'ok' });
    }
  }

  /** Hourly figures for the last 7 days, per controller, oldest first. */
  trends(now = Date.now()): Record<string, HealthHour[]> {
    const out: Record<string, HealthHour[]> = {};
    for (const [id, t] of this.tracks) {
      out[id] = t.hours
        .filter((b) => b.h > now - KEEP_HOURS * HOUR)
        .map((b) => ({
          t: new Date(b.h).toISOString(),
          online: b.n ? Math.round((b.on / b.n) * 100) / 100 : null,
          signal: b.sigN ? Math.round(b.sig / b.sigN) : null,
          signalMin: b.sigMin,
          fps: b.fpsN ? Math.round(b.fps / b.fpsN) : null,
          watts: b.wN ? Math.round((b.w / b.wN) * 10) / 10 : null,
          restarts: b.rb,
        }));
    }
    return out;
  }

  /** A short summary per controller for the snapshot (the hourly figures are fetched separately). */
  summary(now = Date.now()): Record<string, ControllerHealth> {
    const out: Record<string, ControllerHealth> = {};
    for (const [id, t] of this.tracks) {
      const conn = this.devices.get(id);
      // A weak signal is about a controller that is there; offline it says nothing.
      out[id] = { restarts24h: t.reboots.filter((x) => x > now - 24 * HOUR).length, weakSignal: t.weak && !!conn?.online && !conn.wrongDevice };
    }
    return out;
  }

  save(): Promise<void> {
    this.saving = this.saving.then(() => this.write());
    return this.saving;
  }

  private async write() {
    if (!this.file || !this.dirty) return;
    this.dirty = false;
    const data: Record<string, Omit<Track, 'low' | 'ok'>> = {};
    for (const [id, t] of this.tracks) data[id] = { hours: t.hours, bootAt: t.bootAt, reboots: t.reboots, rebootAlertAt: t.rebootAlertAt, weak: t.weak };
    const tmp = `${this.file}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(data));
      await rename(tmp, this.file);
    } catch (err) {
      this.log.warn(`Couldn't save controller health figures: ${(err as Error).message}`);
    }
  }
}

/** A saved hour with every figure a number (a hand-edited or older file may lack some). */
function cleanBucket(b: Partial<Bucket>): Bucket {
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return { h: b.h!, n: n(b.n), on: n(b.on), sig: n(b.sig), sigN: n(b.sigN), sigMin: typeof b.sigMin === 'number' ? b.sigMin : null, fps: n(b.fps), fpsN: n(b.fpsN), w: n(b.w), wN: n(b.wN), rb: n(b.rb) };
}
