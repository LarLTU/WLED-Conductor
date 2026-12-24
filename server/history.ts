// A record of each show: when it ran, and per controller how often it had to
// be re-synced, how long it was offline and how long it was online but out of
// step (a missing preset, or a re-sync that doesn't take). Shown on the Activity tab and
// sent as the optional end-of-show report.

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { fmtEnergyCost, showWh, watts } from '../shared/power.js';
import { controllerIssues, longBreaks, minutes, playedSec, showNights } from '../shared/report.js';
import { stepsOf } from '../shared/seasons.js';
import type { ControllerInfo, EnergySettings, Group, GroupRuntime, ShowNight, ShowRecord } from '../shared/types.js';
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
/** Energy is added up between ticks; a longer gap (a stalled process, a rehearsal) counts as at most this much. */
const MAX_ENERGY_GAP_MS = 60_000;
const DAY_MS = 86_400_000;

type TimeField = 'offlineSec' | 'outOfStepSec';

export interface EngineSource extends EventEmitter {
  runtime(): Record<string, GroupRuntime>;
}

export interface DeviceSource {
  get(id: string): { online: boolean; wrongDevice?: string | null; info?: Pick<ControllerInfo, 'pwr'> | null } | undefined;
  nameOf(id: string): string;
}

/** Emits "ended" with the whole night (a ShowNight) when a show is over. */
export class ShowHistory extends EventEmitter {
  /** `${field}|${recordId}|${controllerId}` → when it went offline / out of step */
  private since = new Map<string, number>();
  private startedAt = 0;
  /** Per record: when its energy was last added up. */
  private energyAt = new Map<string, number>();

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
      // A rehearsal pauses the record of a show it interrupts; the show carries on after it.
      if (r?.phase === 'rehearsal') {
        if (rec) this.pause(rec, t);
        continue;
      }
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
      if (!rec && stepsOf(g, r.seasonId).length === 0) continue; // nothing is playing
      if (!rec) {
        rec = { id: randomUUID(), groupId: g.id, group: g.name, start: now.toISOString(), end: null, manual: r.playingManually, seen: now.toISOString(), window: r.windowStart, controllers: {} };
        const created = rec;
        this.store.update((d) => {
          d.history.push(created);
          if (d.history.length > KEEP) d.history.splice(0, d.history.length - KEEP);
        });
      }
      this.track(g, r, rec, t);
    }
    this.finish(rt, t);
    this.firstTick = false;
  };

  /**
   * Tell about the shows that are over. Each pause ends a record, but the show only ends when the schedule
   * ends it, or it is stopped or turned off.
   */
  private finish(rt: Record<string, GroupRuntime>, t: number) {
    const { history, groups } = this.store.data;
    const waiting = history.filter((h) => h.unfinished);
    while (waiting.length) {
      const { groupId, window } = waiting[0];
      const same = (h: ShowRecord) => h.groupId === groupId && h.window === window;
      const mine = waiting.filter(same);
      for (const h of mine) waiting.splice(waiting.indexOf(h), 1);
      const last = mine[mine.length - 1];
      const g = groups.find((x) => x.id === groupId);
      const r = g && rt[groupId];
      if (r?.phase === 'rehearsal') continue;
      // It is on, also when there are no steps to play.
      if (r?.phase === 'show' && r.windowStart === (window ?? null)) continue;
      // Paused, and its hours aren't over: also when the clock is still wrong after a restart, and it looks like no
      // show is on. (A show that is always on has no window.)
      if (r?.phase === 'hold' && r.hold && !r.hold.stopped && (!window || r.windowStart || (r.hold.endsAt && Date.parse(r.hold.endsAt) > t))) continue;
      // Over while the conductor was off for long: a report of days ago, which only has clock times, would confuse.
      const late = this.firstTick && t - Date.parse(last.end!) > DAY_MS;
      this.store.update(() => {
        mine.forEach((h) => delete h.unfinished);
        // Paused first, and then stopped or turned off.
        const reason = g && endReason(g, r);
        if (reason) last.endedBy = reason;
      });
      if (!g || late) continue;
      // The whole night, also what was told about before a Stop. Without a window: since it was last told.
      const [night] = showNights((window ? history.filter(same) : mine).map((h) => ({ ...h, window: window ?? 'none' })));
      this.emit('ended', night);
    }
  }

  private firstTick = true;

  private track(g: Group, r: GroupRuntime, rec: ShowRecord, t: number) {
    let changed = false;
    for (const id of g.controllerIds) {
      if (!rec.controllers[id]) {
        rec.controllers[id] = { name: this.devices.nameOf(id), resyncs: 0, offlineSec: 0, outOfStepSec: 0 };
        changed = true;
      }
      const conn = this.devices.get(id);
      // Another device answering at its address doesn't count as this controller being there.
      const online = !!conn?.online && !conn.wrongDevice;
      changed = this.clock('offlineSec', rec, id, !online && t - this.startedAt >= STARTUP_GRACE_MS, t) || changed;
      // inSync is missing while a command settles; only a definite "no" counts.
      changed = this.clock('outOfStepSec', rec, id, online && r.inSync[id] === false, t) || changed;
    }
    this.addEnergy(g, rec, t);
    // A controller removed from the group mid-show stops counting.
    for (const [key, since] of this.since) {
      const [field, recId, id] = key.split('|') as [TimeField, string, string];
      if (recId !== rec.id || g.controllerIds.includes(id)) continue;
      addTime(rec, id, field, t - since);
      this.since.delete(key);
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

  /** Add each online controller's estimated energy since the last tick. Saved with the next "seen". */
  private addEnergy(g: Group, rec: ShowRecord, t: number) {
    const last = this.energyAt.get(rec.id);
    this.energyAt.set(rec.id, t);
    if (last === undefined) return;
    const hours = Math.min(MAX_ENERGY_GAP_MS, Math.max(0, t - last)) / 3_600_000;
    for (const id of g.controllerIds) {
      const conn = this.devices.get(id);
      const c = rec.controllers[id];
      if (!conn?.online || conn.wrongDevice || !c) continue;
      const w = watts(conn.info, this.store.data.controllers.find((x) => x.id === id)?.volts);
      if (w !== null) c.wh = (c.wh ?? 0) + w * hours;
    }
  }

  /** Start or stop a controller's offline / out-of-step clock. Returns true when time was added. */
  private clock(field: TimeField, rec: ShowRecord, id: string, running: boolean, t: number): boolean {
    const key = `${field}|${rec.id}|${id}`;
    const since = this.since.get(key);
    if (running && since === undefined) this.since.set(key, t);
    if (running || since === undefined) return false;
    this.since.delete(key);
    addTime(rec, id, field, t - since);
    return true;
  }

  /**
   * Stop a record's clocks for a while (a rehearsal), counting the time up to `t`. They start again,
   * and energy is counted again, once the show carries on. It stays "seen", so a restart continues it.
   */
  private pause(rec: ShowRecord, t: number) {
    this.flushOffline(rec, t);
    for (const key of [...this.since.keys()]) if (key.split('|')[1] === rec.id) this.since.delete(key);
    this.energyAt.delete(rec.id);
    if (!rec.seen || t - Date.parse(rec.seen) >= SEEN_EVERY_MS) this.store.update(() => (rec.seen = new Date(t).toISOString()));
  }

  /** Add the time up to `t` for clocks still running, and restart them at `t`. */
  private flushOffline(rec: ShowRecord, t: number) {
    for (const [key, since] of this.since) {
      const [field, recId, id] = key.split('|') as [TimeField, string, string];
      if (recId !== rec.id) continue;
      addTime(rec, id, field, t - since);
      this.since.set(key, t);
    }
  }

  private onResync = (groupId: string, controllerId: string) => {
    const rec = this.openRecord(groupId);
    if (!rec) return;
    const c = (rec.controllers[controllerId] ??= { name: this.devices.nameOf(controllerId), resyncs: 0, offlineSec: 0, outOfStepSec: 0 });
    c.resyncs++;
    this.store.emit('change'); // saved with the next "seen", not on every re-sync
  };

  private close(rec: ShowRecord, t: number, endedBy: string | undefined) {
    // A record still open from before a restart ends when it was last seen running.
    const restarted = this.firstTick && rec.seen !== undefined && t - Date.parse(rec.seen) > SEEN_EVERY_MS * 2;
    const end = restarted ? Date.parse(rec.seen!) : t;
    this.store.update(() => {
      this.flushOffline(rec, end);
      for (const key of [...this.since.keys()]) if (key.split('|')[1] === rec.id) this.since.delete(key);
      this.energyAt.delete(rec.id);
      rec.end = new Date(end).toISOString();
      rec.seen = undefined;
      rec.unfinished = true;
      for (const c of Object.values(rec.controllers)) if (typeof c.wh === 'number') c.wh = Math.round(c.wh * 10) / 10;
      const reason = restarted ? 'Conductor restarted' : endedBy;
      if (reason) rec.endedBy = reason;
    });
  }
}

function addTime(rec: ShowRecord, id: string, field: TimeField, ms: number) {
  const c = rec.controllers[id];
  if (c) c[field] = (c[field] ?? 0) + Math.max(0, Math.round(ms / 1000));
}

function endReason(g: Group, r: GroupRuntime | undefined): string | undefined {
  if (!g.enabled || r?.phase === 'disabled') return 'Group turned off';
  if (r?.phase === 'empty') return 'No controllers in the group';
  if (r?.phase === 'hold') return r.hold?.reason ?? 'Paused';
  return undefined; // the schedule ended it
}

/** Plain-text end-of-show report. */
export function showReport(show: ShowRecord | ShowNight, timeZone: string, energy?: EnergySettings): { title: string; message: string; problems: boolean } {
  const fmt = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone });
  const rec: ShowNight = { breaks: [], ...show };
  const breaks = longBreaks(rec);
  const lines = [`${fmt(rec.start)} – ${rec.end ? fmt(rec.end) : 'now'} (${breaks.length ? 'played ' : ''}${minutes(playedSec(rec))})${rec.manual ? ', started by hand' : ''}.`];
  if (breaks.length > 3) lines.push(`${breaks.length} breaks.`);
  else if (breaks.length) lines.push(`${breaks.length === 1 ? 'Break' : 'Breaks'}: ${breaks.map((b) => `${fmt(b.from)} – ${fmt(b.to)}${b.reason ? ` (${b.reason})` : ''}`).join(', ')}.`);
  if (rec.endedBy) lines.push(`Ended early: ${rec.endedBy}.`);
  const issues = controllerIssues(rec);
  lines.push(...(issues.length ? issues : ['All controllers stayed in step.']));
  const wh = showWh(rec);
  if (wh !== null) lines.push(`Energy: ${fmtEnergyCost(wh, energy, 'en-US')}.`);
  return { title: `${rec.group} show report`, message: lines.join('\n'), problems: issues.length > 0 };
}

export { minutes };
