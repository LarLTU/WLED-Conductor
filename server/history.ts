// A record of each show: when it ran, and per controller how often it had to
// be re-synced and how long it was offline. Shown on the Activity tab and
// sent as the optional end-of-show report.

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { hasAnySteps } from '../shared/seasons.js';
import type { Group, GroupRuntime, ShowRecord } from '../shared/types.js';
import type { Store } from './store.js';

/** Shows kept, oldest dropped first. */
const KEEP = 200;
/**
 * How often a running show is saved (its "seen" time, re-sync counts and
 * offline time so far). Between saves the counts only change in memory, so a
 * controller re-synced every few seconds doesn't rewrite conductor.json.
 */
const SEEN_EVERY_MS = 5 * 60_000;
/** Controllers are still connecting this long after startup; don't count them offline yet. */
const STARTUP_GRACE_MS = 30_000;

export interface EngineSource extends EventEmitter {
  runtime(): Record<string, GroupRuntime>;
}

export interface DeviceSource {
  get(id: string): { online: boolean } | undefined;
  nameOf(id: string): string;
}

export class ShowHistory extends EventEmitter {
  /** `${recordId}|${controllerId}` → when it went offline */
  private offlineSince = new Map<string, number>();
  private startedAt = 0;

  constructor(
    private store: Store,
    private engine: EngineSource,
    private devices: DeviceSource,
  ) {
    super();
  }

  start() {
    this.startedAt = Date.now();
    this.engine.on('tick', this.onTick);
    this.engine.on('resync', this.onResync);
  }

  stop() {
    this.engine.off('tick', this.onTick);
    this.engine.off('resync', this.onResync);
  }

  /** Save the running shows' counts now (on shutdown); otherwise they're saved every 5 minutes. */
  save() {
    const t = Date.now();
    const open = this.store.data.history.filter((h) => h.end === null);
    if (!open.length) return;
    this.store.update(() => {
      for (const rec of open) {
        this.flushOffline(rec, t);
        rec.seen = new Date(t).toISOString();
      }
    });
  }

  private openRecord(groupId: string): ShowRecord | undefined {
    return this.store.data.history.find((h) => h.groupId === groupId && h.end === null);
  }

  private onTick = (now: Date) => {
    const t = now.getTime();
    const rt = this.engine.runtime();
    const groups = new Map(this.store.data.groups.map((g) => [g.id, g]));
    for (const rec of this.store.data.history) {
      if (rec.end === null && !groups.has(rec.groupId)) this.close(rec, t, 'Group deleted');
    }
    for (const g of groups.values()) {
      const r = rt[g.id];
      let rec = this.openRecord(g.id);
      if (r?.phase !== 'show') {
        if (rec) this.close(rec, t, endReason(g, r));
        continue;
      }
      // A show left open by a restart is continued, unless the conductor was
      // down long enough that this is likely a different show.
      if (rec && this.firstTick && rec.seen && t - Date.parse(rec.seen) > SEEN_EVERY_MS * 2) {
        this.close(rec, t, undefined);
        rec = undefined;
      }
      // A new scheduled window right after the last one (start time = stop time) is a new show.
      if (rec && rec.window !== undefined && r.windowStart && rec.window !== r.windowStart) {
        this.close(rec, t, rec.manual && !r.playingManually ? 'Scheduled show started' : undefined);
        rec = undefined;
      }
      if (!rec && !hasAnySteps(g)) continue; // nothing is playing
      if (!rec) {
        rec = { id: randomUUID(), groupId: g.id, group: g.name, start: now.toISOString(), end: null, manual: r.playingManually, seen: now.toISOString(), window: r.windowStart, controllers: {} };
        const created = rec;
        this.store.update((d) => {
          d.history.push(created);
          if (d.history.length > KEEP) d.history.splice(0, d.history.length - KEEP);
        });
      }
      this.track(g, rec, t);
    }
    this.firstTick = false;
  };
  private firstTick = true;

  private track(g: Group, rec: ShowRecord, t: number) {
    let changed = false;
    for (const id of g.controllerIds) {
      if (!rec.controllers[id]) {
        rec.controllers[id] = { name: this.devices.nameOf(id), resyncs: 0, offlineSec: 0 };
        changed = true;
      }
      const key = `${rec.id}|${id}`;
      const online = !!this.devices.get(id)?.online;
      const since = this.offlineSince.get(key);
      if (!online && since === undefined && t - this.startedAt >= STARTUP_GRACE_MS) this.offlineSince.set(key, t);
      if (online && since !== undefined) {
        this.offlineSince.delete(key);
        rec.controllers[id].offlineSec += Math.max(0, Math.round((t - since) / 1000));
        changed = true;
      }
    }
    // A controller removed from the group mid-show stops counting as offline.
    for (const [key, since] of this.offlineSince) {
      const [recId, id] = key.split('|');
      if (recId !== rec.id || g.controllerIds.includes(id)) continue;
      if (rec.controllers[id]) rec.controllers[id].offlineSec += Math.max(0, Math.round((t - since) / 1000));
      this.offlineSince.delete(key);
      changed = true;
    }
    if (!rec.seen || t - Date.parse(rec.seen) >= SEEN_EVERY_MS) {
      // Save, counting any offline time so far, so the Activity tab and a
      // restart both see it.
      this.flushOffline(rec, t);
      this.store.update(() => (rec.seen = new Date(t).toISOString()));
    } else if (changed) {
      this.store.emit('change'); // show it in the UI; it's saved with the next "seen"
    }
  }

  /** Add offline time up to `t` for controllers still offline, and restart their clocks at `t`. */
  private flushOffline(rec: ShowRecord, t: number) {
    for (const [key, since] of this.offlineSince) {
      const [recId, id] = key.split('|');
      if (recId !== rec.id) continue;
      if (rec.controllers[id]) rec.controllers[id].offlineSec += Math.max(0, Math.round((t - since) / 1000));
      this.offlineSince.set(key, t);
    }
  }

  private onResync = (groupId: string, controllerId: string) => {
    const rec = this.openRecord(groupId);
    if (!rec) return;
    const c = (rec.controllers[controllerId] ??= { name: this.devices.nameOf(controllerId), resyncs: 0, offlineSec: 0 });
    c.resyncs++;
    this.store.emit('change'); // saved with the next "seen", not on every re-sync
  };

  private close(rec: ShowRecord, t: number, endedBy: string | undefined) {
    // A record still open from before a restart ends when it was last seen running.
    const restarted = this.firstTick && rec.seen !== undefined && t - Date.parse(rec.seen) > SEEN_EVERY_MS * 2;
    const end = restarted ? Date.parse(rec.seen!) : t;
    this.store.update(() => {
      this.flushOffline(rec, end);
      for (const key of [...this.offlineSince.keys()]) if (key.startsWith(`${rec.id}|`)) this.offlineSince.delete(key);
      rec.end = new Date(end).toISOString();
      rec.seen = undefined;
      const reason = restarted ? 'Conductor restarted' : endedBy;
      if (reason) rec.endedBy = reason;
    });
    const g = this.store.data.groups.find((x) => x.id === rec.groupId);
    this.emit('ended', rec, g);
  }
}

function endReason(g: Group, r: GroupRuntime | undefined): string | undefined {
  if (!g.enabled || r?.phase === 'disabled') return 'Group turned off';
  if (r?.phase === 'empty') return 'No controllers in the group';
  if (r?.phase === 'hold') return r.hold?.reason ?? 'Paused';
  return undefined; // the schedule ended it
}

/** Plain-text end-of-show report. */
export function showReport(rec: ShowRecord, timeZone: string): { title: string; message: string; problems: boolean } {
  const fmt = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone });
  const lines = [`${fmt(rec.start)} – ${rec.end ? fmt(rec.end) : 'now'} (${duration(rec)})${rec.manual ? ', started by hand' : ''}.`];
  if (rec.endedBy) lines.push(`Ended early: ${rec.endedBy}.`);
  const issues = Object.values(rec.controllers)
    .map((c) => {
      const parts: string[] = [];
      if (c.offlineSec >= 60) parts.push(`offline ${minutes(c.offlineSec)}`);
      if (c.resyncs) parts.push(`${c.resyncs} re-sync${c.resyncs === 1 ? '' : 's'}`);
      return parts.length ? `${c.name}: ${parts.join(', ')}` : null;
    })
    .filter((x): x is string => !!x);
  lines.push(...(issues.length ? issues : ['All controllers stayed in step.']));
  return { title: `${rec.group} show report`, message: lines.join('\n'), problems: issues.length > 0 };
}

function duration(rec: ShowRecord): string {
  return minutes(((rec.end ? Date.parse(rec.end) : Date.now()) - Date.parse(rec.start)) / 1000);
}

/** 7180 → "2 h 0 min" (rounds to whole minutes first, so never "1 h 60 min"). */
export function minutes(sec: number): string {
  const total = Math.max(0, Math.round(sec / 60));
  const h = Math.floor(total / 60);
  return h ? `${h} h ${total % 60} min` : `${total} min`;
}
