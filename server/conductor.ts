// The show engine.
//
// Every second, for each group: work out whether the show should be running and
// which step it is on, tell every member the step's preset at the same moment
// when the step changes, and put back any member that drifted (reboot, power
// loss, someone changed it in the WLED app). Step position is computed from
// the show's start time, so a restart of the conductor resumes in place.

import { EventEmitter } from 'node:events';
import { buildStatePayload } from '../shared/look.js';
import { mapPreset, validPreset } from '../shared/presets.js';
import { seasonAt, seasonSteps } from '../shared/seasons.js';
import type { Group, GroupPhase, GroupRuntime, LookPatch, Season, ShowStep } from '../shared/types.js';
import type { Devices } from './devices.js';
import type { EventLog } from './log.js';
import { appZone, groupWindow, stepAt, stepOffsetMs, type StepPosition, type Window } from './schedule.js';
import type { Store } from './store.js';
import { BadRequest } from './validate.js';

/** Don't judge a controller until this long after we last sent it something. */
const SETTLE_MS = 3000;
/** Delay before applying the master brightness, so it lands after the preset loads. */
const BRIGHTNESS_DELAY_MS = 600;
/** Wait this long before retrying an off command that couldn't be delivered. */
const OFF_RETRY_MS = 5000;
/** Seconds per step in a rehearsal: default and limits. */
export const REHEARSAL_STEP_SEC = { default: 15, min: 5, max: 300 };

/** A rehearsal: every step once, stepSec each, then back to what the group was doing. Not saved across a restart. */
interface Rehearsal {
  start: number;
  stepSec: number;
  seasonId: string | null;
  steps: ShowStep[];
}

interface EngineState {
  lastKey: string | null;
  phase: GroupPhase;
  window: Window | null;
  /** The window that decides the season: the scheduled one once a hand-started show runs into it. */
  seasonWindow: Window | null;
  next: Window | null;
  pos: StepPosition | null;
  step: ShowStep | null;
  /** The steps playing now (the season's, or the everyday steps). */
  steps: ShowStep[];
  /** The season playing now, null = everyday. */
  seasonId: string | null;
  lastSent: Map<string, number>;
  lastResync: Map<string, number>;
  warned: Set<string>;
  inSync: Record<string, boolean>;
  /** Whether the show was running on the previous tick (for ON/OFF log lines). */
  showing: boolean;
  /** Off phase: controllers that have been sent the off command since they last came online. */
  offSent: Set<string>;
  /** Off commands that failed and are waiting to be retried. */
  offFailed: Set<string>;
  /** Per controller notes shown in the UI (e.g. "preset 4 missing"). */
  notes: Record<string, string>;
  problem?: string;
  rehearsal: Rehearsal | null;
}

export class Conductor extends EventEmitter {
  private engine = new Map<string, EngineState>();
  private timer: NodeJS.Timeout | null = null;
  private quickTick: NodeJS.Timeout | null = null;
  private boundaryTimer: NodeJS.Timeout | null = null;
  /** When the engine last ran (for the health check). */
  lastTickAt = 0;
  /** Listener errors already logged, so a repeating one is logged once. */
  private listenerErrors = new Set<string>();

  constructor(
    private store: Store,
    private devices: Devices,
    private log: EventLog,
  ) {
    super();
  }

  start() {
    this.timer = setInterval(() => this.tick(), 1000);
    // React within ~100 ms when a controller reports new state or reconnects.
    const soon = () => {
      if (this.quickTick) return;
      this.quickTick = setTimeout(() => {
        this.quickTick = null;
        this.tick();
      }, 100);
    };
    this.devices.on('state', soon);
    this.devices.on('online', (id: string) => {
      // A controller that just came back is fixed right away, not after the re-sync interval.
      for (const st of this.engine.values()) st.lastResync.delete(id);
      soon();
    });
    this.devices.on('offline', (id: string) => {
      // It may come back in its boot state, so it needs the off command again.
      for (const st of this.engine.values()) st.offSent.delete(id);
    });
    this.devices.on('rebooted', (id: string) => {
      // Rebooted without being gone long enough to count as offline: it is in its
      // boot state now, so treat it like a controller that just came back.
      for (const st of this.engine.values()) {
        st.offSent.delete(id);
        st.lastResync.delete(id);
      }
      soon();
    });
    this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.quickTick) clearTimeout(this.quickTick);
    if (this.boundaryTimer) clearTimeout(this.boundaryTimer);
  }

  private es(groupId: string): EngineState {
    let s = this.engine.get(groupId);
    if (!s) {
      s = {
        lastKey: null,
        phase: 'off',
        window: null,
        seasonWindow: null,
        next: null,
        pos: null,
        step: null,
        steps: [],
        seasonId: null,
        lastSent: new Map(),
        lastResync: new Map(),
        warned: new Set(),
        inSync: {},
        showing: false,
        offSent: new Set(),
        offFailed: new Set(),
        notes: {},
        rehearsal: null,
      };
      this.engine.set(groupId, s);
    }
    return s;
  }

  tick() {
    const now = new Date();
    const ids = new Set(this.store.data.groups.map((g) => g.id));
    for (const id of this.engine.keys()) if (!ids.has(id)) this.engine.delete(id);
    for (const g of this.store.data.groups) {
      try {
        this.tickGroup(g, now);
      } catch (err) {
        this.log.error(`${g.name}: ${(err as Error).message}`);
      }
    }
    this.lastTickAt = Date.now();
    this.scheduleBoundary(now);
    // History and alerts listen to this. A bug in one must never stop the show,
    // or the other listener.
    for (const listener of this.listeners('tick')) {
      try {
        (listener as (now: Date) => void)(now);
      } catch (err) {
        const msg = `Internal error after a tick: ${(err as Error).message}`;
        if (!this.listenerErrors.has(msg)) this.log.error(msg);
        if (this.listenerErrors.size > 50) this.listenerErrors.clear();
        this.listenerErrors.add(msg);
      }
    }
    this.emit('change');
  }

  /** Tick exactly at the next step change or show start/end when it is less than a second away. */
  private scheduleBoundary(now: Date) {
    let soonest = Infinity;
    for (const st of this.engine.values()) {
      for (const d of [st.pos?.stepEnd, st.window?.end, st.next?.start]) {
        const ms = d ? d.getTime() - now.getTime() : Infinity;
        if (ms > 0 && ms < soonest) soonest = ms;
      }
    }
    if (this.boundaryTimer) clearTimeout(this.boundaryTimer);
    this.boundaryTimer = null;
    if (soonest <= 1000) {
      this.boundaryTimer = setTimeout(() => {
        this.boundaryTimer = null;
        this.tick();
      }, soonest + 5);
    }
  }

  private tickGroup(g: Group, now: Date) {
    const st = this.es(g.id);
    const rt = this.store.runtimeFor(g.id);
    const sched = groupWindow(g, this.store.data.settings, now);
    st.problem = sched.problem;
    st.next = sched.next;

    // A hold is released automatically when a scheduled show starts after it was
    // placed, so a forgotten "pause" never costs a night. The scheduled show then
    // plays from its own start, even if the hold was placed on a manually started show.
    if (rt.hold && g.enabled && sched.current && sched.current.start.getTime() > Date.parse(rt.hold.since)) {
      this.store.update(() => {
        rt.hold = null;
        rt.forced = null;
        rt.anchor = null;
      });
      this.log.info(`${g.name}: hold released, show starting`);
    }

    // The group's resume timer ends a pause or manual control on its own.
    const resumeAt = resumesAt(g, rt);
    if (resumeAt !== null && now.getTime() >= resumeAt) {
      this.store.update(() => (rt.hold = null));
      this.log.info(`${g.name}: resumed after ${g.resumeAfterMin} min on hold`);
      st.lastKey = null;
    }

    // "Start show now" runs until stopped, or until the scheduled show it ran into ends.
    let window = sched.current;
    if (rt.forced) {
      if (sched.current && !rt.forced.sawScheduled) this.store.update(() => (rt.forced!.sawScheduled = true));
      else if (!sched.current && rt.forced.sawScheduled) {
        this.store.update(() => (rt.forced = null));
        this.log.info(`${g.name}: scheduled show ended`);
      }
      if (rt.forced) window = { start: new Date(rt.forced.start), end: sched.current?.end ?? null };
    }
    st.window = window;
    st.seasonWindow = rt.forced && sched.current ? sched.current : window;
    const windowKey = window ? window.start.toISOString() : null;
    if (rt.anchor && rt.anchor.windowKey !== windowKey) this.store.update(() => (rt.anchor = null));

    const members = g.controllerIds;
    let phase: GroupPhase;
    if (!g.enabled) phase = 'disabled';
    else if (members.length === 0) phase = 'empty';
    else if (rt.hold) phase = 'hold';
    else if (window) phase = 'show';
    else phase = 'off';
    st.phase = phase;
    if (st.rehearsal && this.rehearsalTick(g, st, now)) return;

    const wasShowing = st.showing;
    st.showing = phase === 'show';
    if (phase !== 'show') {
      st.pos = null;
      st.step = null;
      st.steps = [];
      st.seasonId = null;
      st.inSync = {};
      st.notes = {};
    }

    if (phase === 'show' && window) {
      const season = this.seasonFor(g, st.seasonWindow, now);
      const steps = seasonSteps(g, season);
      if (wasShowing && (season?.id ?? null) !== st.seasonId) {
        this.log.info(`${g.name}: now playing the ${season?.steps.length ? `${season.name} steps` : 'everyday steps'}`);
      }
      st.steps = steps;
      st.seasonId = season?.id ?? null;
      const anchor = rt.anchor ? new Date(rt.anchor.at) : window.start;
      const pos = stepAt(
        steps.map((s) => s.duration),
        anchor,
        now,
      );
      st.pos = pos;
      if (!pos) {
        st.step = null;
        st.inSync = {};
        st.notes = {};
        if (st.lastKey !== 'no-steps') {
          st.lastKey = 'no-steps';
          this.log.warn(`${g.name}: show is on but has no steps`);
        }
        return;
      }
      const step = steps[pos.index];
      st.step = step;
      // Identifies this step instance. Re-anchoring after a steps edit keeps the
      // same start time, so the current scene isn't re-sent.
      const key = `${windowKey}|${pos.stepStart.getTime()}|${step.presetId}`;
      if (st.lastKey !== key) {
        if (!wasShowing) {
          const until = window.end ? ` until ${fmtTime(window.end, appZone(this.store.data.settings))}` : '';
          this.log.info(`${g.name}: show ON${until}${season ? ` (${season.name})` : ''}`);
        }
        st.lastKey = key;
        st.lastResync.clear();
        this.log.info(`${g.name}: step ${pos.index + 1}/${steps.length} → preset ${step.presetId}${this.presetLabel(g, step.presetId)}`);
        this.applyStep(g, step, this.onlineMembers(g));
      } else {
        this.verify(g, step, now.getTime());
      }
      return;
    }

    if (phase === 'off') {
      if (st.lastKey !== 'off') {
        st.lastKey = 'off';
        st.offSent.clear();
        this.log.info(`${g.name}: ${wasShowing ? 'show OFF' : 'outside show hours, turning off'}`);
      }
      this.sendOffPending(g, st);
      return;
    }

    // "Stopped by user" during show hours: keep the lights off, including on
    // controllers that come back later, but otherwise hands off.
    if (phase === 'hold' && rt.hold?.lightsOff) {
      if (st.lastKey !== 'hold-off') {
        st.lastKey = 'hold-off';
        st.offSent.clear();
      }
      this.sendOffPending(g, st);
      return;
    }

    st.lastKey = phase; // disabled / empty / hold: hands off
  }

  /**
   * Play the rehearsal's step for now. Returns false once it is over (or the group
   * was turned off or emptied), so the group's own phase takes over again.
   */
  private rehearsalTick(g: Group, st: EngineState, now: Date): boolean {
    const r = st.rehearsal!;
    const pos = stepAt(
      r.steps.map(() => r.stepSec),
      new Date(r.start),
      now,
    );
    if (!g.enabled || g.controllerIds.length === 0 || !pos || pos.cycle > 0) {
      this.endRehearsal(g, st, !g.enabled || g.controllerIds.length === 0 ? 'rehearsal stopped' : 'rehearsal finished');
      return false;
    }
    st.phase = 'rehearsal';
    st.pos = pos;
    st.steps = r.steps;
    st.seasonId = r.seasonId;
    const step = r.steps[pos.index];
    st.step = step;
    const key = `rehearsal|${r.start}|${pos.stepStart.getTime()}|${step.presetId}`;
    if (st.lastKey !== key) {
      st.lastKey = key;
      st.lastResync.clear();
      this.log.info(`${g.name}: rehearsal step ${pos.index + 1}/${r.steps.length} → preset ${step.presetId}${this.presetLabel(g, step.presetId)}`);
      this.applyStep(g, step, this.onlineMembers(g));
    } else {
      this.verify(g, step, now.getTime());
    }
    return true;
  }

  /**
   * End a rehearsal. The group's own phase takes over on this tick: the show's
   * current step is sent again, or the lights go off. A paused group, which
   * otherwise leaves the lights alone, is turned off too, unless `takeover` (a
   * manual action that sets the lights itself).
   */
  private endRehearsal(g: Group, st: EngineState, msg: string, opts: { takeover?: boolean } = {}) {
    if (!st.rehearsal) return;
    st.rehearsal = null;
    st.lastKey = null;
    st.inSync = {};
    st.notes = {};
    this.log.info(`${g.name}: ${msg}`);
    const rt = this.store.runtimeFor(g.id);
    if (!opts.takeover && st.phase !== 'show' && st.phase !== 'off' && !rt.hold?.lightsOff) this.sendOff(g);
  }

  /** Play every step for stepSec seconds on all the group's controllers, then go back to the show or off. */
  rehearse(groupId: string, opts: { seasonId?: string | null; stepSec?: number } = {}) {
    const g = this.group(groupId);
    const st = this.es(groupId);
    if (!g.enabled) throw new BadRequest('Turn the conductor on for this group first');
    if (g.controllerIds.length === 0) throw new BadRequest('Add controllers to this group first');
    let seasonId: string | null;
    if (opts.seasonId === undefined) {
      // The steps playing now, or the ones the next show will play.
      seasonId = st.phase === 'show' || st.phase === 'rehearsal' ? st.seasonId : (this.seasonFor(g, st.seasonWindow ?? st.next, new Date())?.id ?? null);
    } else {
      seasonId = opts.seasonId;
      if (seasonId !== null && !g.seasons.some((s) => s.id === seasonId)) throw new BadRequest('Unknown season');
    }
    const season = seasonId ? (g.seasons.find((s) => s.id === seasonId) ?? null) : null;
    const steps = seasonSteps(g, season);
    if (steps.length === 0) throw new BadRequest('There are no steps to rehearse');
    const stepSec = opts.stepSec ?? REHEARSAL_STEP_SEC.default;
    st.rehearsal = { start: Date.now(), stepSec, seasonId: season?.steps.length ? season.id : null, steps: steps.map((s) => ({ ...s })) };
    st.lastKey = null;
    st.inSync = {};
    st.notes = {};
    this.log.info(`${g.name}: rehearsal started: ${steps.length} step${steps.length === 1 ? '' : 's'}${season?.steps.length ? ` of ${season.name}` : ''}, ${stepSec} s each`);
    this.tick();
  }

  /** End a rehearsal early. */
  endRehearsalNow(groupId: string) {
    const g = this.group(groupId);
    const st = this.es(groupId);
    if (!st.rehearsal) return;
    // Work out the group's own phase first, so the right thing happens to the lights.
    st.phase = this.ownPhase(g);
    this.endRehearsal(g, st, 'rehearsal ended by user');
    this.tick();
  }

  /** A manual action takes over from a running rehearsal. */
  private stopRehearsalFor(groupId: string) {
    const st = this.es(groupId);
    if (st.rehearsal) this.endRehearsal(this.group(groupId), st, 'rehearsal ended', { takeover: true });
  }

  /** The phase the group would have without a rehearsal (for deciding what the lights do after one). */
  private ownPhase(g: Group): GroupPhase {
    const rt = this.store.runtimeFor(g.id);
    if (!g.enabled) return 'disabled';
    if (g.controllerIds.length === 0) return 'empty';
    if (rt.hold) return 'hold';
    const st = this.es(g.id);
    return st.window ? 'show' : 'off';
  }

  /**
   * Send the off command to every online member that hasn't had it since it
   * last came online, including ones that were offline when the show ended or
   * that reboot during the day.
   */
  private sendOffPending(g: Group, st: EngineState) {
    for (const id of this.onlineMembers(g)) {
      if (st.offSent.has(id)) continue;
      st.offSent.add(id);
      st.offFailed.delete(id);
      void this.sendTo(id, this.offBody(g, id), st).then((ok) => {
        if (ok) return;
        // Not delivered (e.g. it's rebooting): try again in a few seconds.
        st.offFailed.add(id);
        setTimeout(() => {
          if (st.offFailed.delete(id)) st.offSent.delete(id);
        }, OFF_RETRY_MS).unref?.();
      });
    }
  }

  /**
   * The season for a show, by the date it started (a show that runs past
   * midnight into a new season keeps its steps until it ends). Shows with no
   * fixed start ("always") follow today's date.
   */
  private seasonFor(g: Group, window: Window | null, now: Date): Season | null {
    // An open-ended show ("always", or started by hand outside the schedule) follows today's date.
    const ref = window && window.end !== null && window.start.getTime() > 0 ? window.start : now;
    return seasonAt(g, ref, appZone(this.store.data.settings));
  }

  private presetLabel(g: Group, presetId: number): string {
    for (const id of g.controllerIds) {
      const ps = mapPreset(g.presetMap, id, presetId);
      const p = this.devices.get(id)?.presets.find((x) => x.id === ps);
      if (p) return ` (${p.name})`;
    }
    return '';
  }

  private onlineMembers(g: Group): string[] {
    return g.controllerIds.filter((id) => this.devices.get(id)?.online);
  }

  /** Send a command; resolves false if it could not be delivered. */
  private async sendTo(id: string, body: Record<string, unknown>, st?: EngineState): Promise<boolean> {
    const conn = this.devices.get(id);
    if (!conn) return false;
    st?.lastSent.set(id, Date.now());
    try {
      await conn.send(body);
      return true;
    } catch (err) {
      this.log.warn(`${this.devices.nameOf(id)}: could not send (${(err as Error).message})`);
      return false;
    }
  }

  /** Whether a preset turns the lights off on this controller (its saved state has "on": false). */
  private presetTurnsOff(id: string, presetId: number): boolean {
    return this.devices.get(id)?.rawPresets?.[String(presetId)]?.on === false;
  }

  /** Whether the controller's presets are loaded and don't include this one. */
  private presetMissing(id: string, presetId: number): boolean {
    const conn = this.devices.get(id);
    return !!conn?.rawPresets && !conn.presets.some((p) => p.id === presetId);
  }

  private applyStep(g: Group, step: ShowStep, ids: string[]) {
    const st = this.es(g.id);
    const briIds: string[] = [];
    for (const id of ids) {
      const ps = mapPreset(g.presetMap, id, step.presetId);
      if (!validPreset(ps)) {
        // The numbering offset pushed it outside WLED's 1-250; nothing sensible to send.
        const key = `range:${ps}:${id}`;
        if (!st.warned.has(key)) {
          st.warned.add(key);
          this.log.warn(`${g.name}: ${this.devices.nameOf(id)}'s numbering turns preset ${step.presetId} into ${ps}, which WLED doesn't have (1-250)`);
        }
        continue;
      }
      const off = this.presetTurnsOff(id, ps);
      // udpn.nn: don't let controllers rebroadcast this over WLED UDP sync; we tell each one directly.
      const body = off ? { ps, udpn: { nn: true } } : { on: true, ps, udpn: { nn: true } };
      void this.sendTo(id, body, st);
      if (!off) briIds.push(id);
      const key = `missing:${ps}:${id}`;
      if (this.presetMissing(id, ps) && !st.warned.has(key)) {
        st.warned.add(key);
        this.log.warn(`${g.name}: preset ${ps} does not exist on ${this.devices.nameOf(id)}`);
      }
    }
    if (g.brightness != null && briIds.length) this.applyBrightnessLater(g, briIds, st.lastKey);
  }

  /**
   * Master brightness goes out shortly after the preset, so it lands after the
   * preset has loaded. It is dropped if the show stopped or moved on meanwhile:
   * WLED treats a bare brightness as "turn on".
   */
  private applyBrightnessLater(g: Group, ids: string[], key: string | null) {
    const bri = g.brightness;
    setTimeout(() => {
      const st = this.engine.get(g.id);
      const current = this.store.data.groups.find((x) => x.id === g.id);
      if (!st || !current || (st.phase !== 'show' && st.phase !== 'rehearsal') || st.lastKey !== key) return;
      if (bri == null || current.brightness !== bri) return;
      for (const id of ids) void this.sendTo(id, { bri, udpn: { nn: true } }, st);
    }, BRIGHTNESS_DELAY_MS);
  }

  private verify(g: Group, step: ShowStep, now: number) {
    const st = this.es(g.id);
    for (const id of g.controllerIds) {
      const conn = this.devices.get(id);
      if (!conn || !conn.online || !conn.state) {
        st.inSync[id] = false;
        continue;
      }
      const sent = st.lastSent.get(id) ?? 0;
      if (now - sent < SETTLE_MS) continue;
      // Wait for fresh state after a command (HTTP-polled controllers report every 5 s).
      if (conn.stateAt < sent && now - sent < 20000) continue;

      const ps = mapPreset(g.presetMap, id, step.presetId);
      if (!validPreset(ps)) {
        st.inSync[id] = false;
        st.notes[id] = `Preset ${ps} is out of range (check the numbering)`;
        continue;
      }
      if (this.presetMissing(id, ps)) {
        // Re-sending can't fix a preset that doesn't exist; it was logged once in applyStep.
        st.inSync[id] = false;
        st.notes[id] = `Preset ${ps} is missing`;
        continue;
      }
      delete st.notes[id];
      const isPlaylist = conn.presets.find((p) => p.id === ps)?.playlist ?? false;
      const expectOn = !this.presetTurnsOff(id, ps);
      // While a playlist runs, ps is its current entry and pl is the playlist itself.
      const presetOk = isPlaylist ? conn.state.pl === ps : conn.state.ps === ps;
      const onOk = conn.state.on === expectOn;
      const briOk = g.brightness == null || !expectOn || conn.state.bri === g.brightness;
      const ok = presetOk && onOk;
      st.inSync[id] = ok && briOk;
      if (ok && briOk) continue;

      const last = st.lastResync.get(id) ?? 0;
      if (now - last < g.checkInterval * 1000) continue;
      st.lastResync.set(id, now);
      const name = this.devices.nameOf(id);
      if (!ok) {
        const was = !conn.state.on ? 'off' : conn.state.ps > 0 ? `preset ${conn.state.ps}` : 'a manual change';
        this.log.warn(`${g.name}: re-syncing ${name} (was ${was}) → preset ${ps}`);
        try {
          if (st.phase === 'show') this.emit('resync', g.id, id);
        } catch {
          // history only; never let it stop a re-sync
        }
        this.applyStep(g, step, [id]);
      } else {
        this.log.info(`${g.name}: restoring brightness ${g.brightness} on ${name}`);
        void this.sendTo(id, { bri: g.brightness, udpn: { nn: true } }, st);
      }
    }
  }

  private offBody(g: Group, id: string): Record<string, unknown> {
    const ps = g.offAction.type === 'preset' ? mapPreset(g.presetMap, id, g.offAction.presetId) : null;
    // An off preset the numbering pushed out of range: just turn the lights off.
    return ps !== null && validPreset(ps) ? { ps, udpn: { nn: true } } : { on: false, udpn: { nn: true } };
  }

  /** One-off "lights off" to the members that are online now. */
  private sendOff(g: Group) {
    const st = this.es(g.id);
    for (const id of this.onlineMembers(g)) void this.sendTo(id, this.offBody(g, id), st);
  }

  // ------------------------------------------------------------ manual actions

  private group(id: string): Group {
    const g = this.store.data.groups.find((x) => x.id === id);
    if (!g) throw new Error('Group not found');
    return g;
  }

  /**
   * Put the group on hold. A pause (manual = false) on a stopped show changes
   * nothing: it stays stopped, with the lights kept off and no resume timer.
   * A manual change (manual = true) ends that, so the conductor doesn't switch
   * off what you just set, and restarts the resume timer.
   */
  hold(groupId: string, reason: string, opts: { manual?: boolean } = {}) {
    const g = this.group(groupId);
    const rt = this.store.runtimeFor(groupId);
    this.stopRehearsalFor(groupId);
    if (rt.hold?.lightsOff && !opts.manual) return;
    if (!rt.hold) this.log.info(`${g.name}: on hold (${reason})`);
    // Keep the original start time if already on hold, so the release rule still applies.
    // "touched" restarts the resume timer on every pause or manual change.
    const now = new Date().toISOString();
    this.store.update(() => (rt.hold = { since: rt.hold?.since ?? now, reason, touched: now }));
    this.tick();
  }

  resume(groupId: string) {
    const g = this.group(groupId);
    const rt = this.store.runtimeFor(groupId);
    this.stopRehearsalFor(groupId);
    if (rt.hold) this.log.info(`${g.name}: resumed`);
    this.store.update(() => (rt.hold = null));
    this.es(groupId).lastKey = null; // re-apply immediately
    this.tick();
  }

  startNow(groupId: string) {
    const g = this.group(groupId);
    const rt = this.store.runtimeFor(groupId);
    const st = this.es(groupId);
    this.stopRehearsalFor(groupId);
    st.phase = this.ownPhase(g);
    this.store.update(() => {
      rt.hold = null;
      if (st.phase === 'show' && st.window) {
        rt.anchor = { at: new Date().toISOString(), windowKey: st.window.start.toISOString() };
      } else {
        rt.forced = { start: new Date().toISOString(), sawScheduled: false };
        rt.anchor = null;
      }
    });
    this.log.info(`${g.name}: started from step 1 by user`);
    st.lastKey = null;
    this.tick();
  }

  stopNow(groupId: string) {
    const g = this.group(groupId);
    const rt = this.store.runtimeFor(groupId);
    const st = this.es(groupId);
    this.stopRehearsalFor(groupId);
    this.store.update(() => {
      rt.forced = null;
      rt.anchor = null;
    });
    const sched = groupWindow(g, this.store.data.settings, new Date());
    if (sched.current && g.enabled) {
      // Inside scheduled hours: hold (with the lights kept off) so it doesn't restart.
      this.store.update(() => (rt.hold = { since: new Date().toISOString(), reason: 'Stopped by user', lightsOff: true }));
      const scheduled = g.schedule.mode === 'sun' || g.schedule.mode === 'times';
      this.log.info(`${g.name}: stopped by user ${scheduled ? 'until the next show' : '(press Start to play again)'}`);
      st.lastKey = null;
      this.tick();
      return;
    }
    this.store.update(() => (rt.hold = null));
    this.log.info(`${g.name}: stopped by user`);
    // Re-enter the off phase so every member gets the off command, including
    // ones that come online later.
    st.lastKey = null;
    this.tick();
    // Paused or empty groups don't run the off phase; turn off what's there now.
    if (st.phase !== 'off') this.sendOff(g);
  }

  /** Jump `delta` steps forward/back, or to an absolute index. */
  skip(groupId: string, opts: { delta?: number; index?: number }) {
    this.group(groupId); // throws for an unknown group
    const st = this.es(groupId);
    if (st.rehearsal && st.pos) {
      // Prev / Next / jump move through the rehearsal; each step still gets its full time.
      const n = st.rehearsal.steps.length;
      if (opts.index !== undefined && (opts.index < 0 || opts.index >= n)) throw new BadRequest('Unknown step');
      const target = opts.index !== undefined ? opts.index : st.pos.index + (opts.delta ?? 1);
      const idx = Math.min(n - 1, Math.max(0, target));
      st.rehearsal.start = Date.now() - idx * st.rehearsal.stepSec * 1000;
      st.lastKey = null;
      this.tick();
      return;
    }
    if (st.phase !== 'show' || !st.pos || !st.window || st.steps.length === 0) throw new BadRequest('The show is not running');
    const n = st.steps.length;
    if (opts.index !== undefined && (opts.index < 0 || opts.index >= n)) throw new BadRequest('Unknown step');
    const target = opts.index !== undefined ? opts.index : st.pos.index + (opts.delta ?? 1);
    const idx = ((target % n) + n) % n;
    const durations = st.steps.map((s) => s.duration);
    const at = new Date(Date.now() - stepOffsetMs(durations, idx));
    const rt = this.store.runtimeFor(groupId);
    this.store.update(() => (rt.anchor = { at: at.toISOString(), windowKey: st.window!.start.toISOString() }));
    st.lastKey = null;
    this.tick();
  }

  /** Manual control: puts the group on hold first so the show doesn't undo it. */
  manual(groupId: string, action: { type: 'preset'; presetId: number } | { type: 'power'; on: boolean } | { type: 'look'; patch: LookPatch }) {
    const g = this.group(groupId);
    const st = this.es(groupId);
    // Also when already on hold: that restarts the resume timer, and after Stop it
    // ends "keep the lights off" so the conductor doesn't switch off what you just set.
    // Turning the lights off after Stop leaves it stopped (untimed, lights kept off).
    const turnsOff = action.type === 'power' && !action.on;
    if (st.phase === 'show' || st.phase === 'off' || st.phase === 'hold' || st.phase === 'rehearsal') this.hold(groupId, 'Manual control', { manual: !turnsOff });
    const ids = this.onlineMembers(g);
    if (action.type === 'preset') {
      for (const id of ids) {
        const ps = mapPreset(g.presetMap, id, action.presetId);
        if (validPreset(ps)) void this.sendTo(id, { on: true, ps, udpn: { nn: true } }, st);
      }
      this.log.info(`${g.name}: preset ${action.presetId} applied by hand`);
    } else if (action.type === 'power') {
      for (const id of ids) void this.sendTo(id, { on: action.on, udpn: { nn: true } }, st);
    } else {
      for (const id of ids) {
        const conn = this.devices.get(id)!;
        const body = buildStatePayload(action.patch, { segIds: conn.segIds, alignEffects: action.patch.fx !== undefined });
        void this.sendTo(id, body, st);
      }
    }
  }

  /** Master brightness changed: apply it now if the show is running. */
  brightnessChanged(groupId: string) {
    const g = this.group(groupId);
    const st = this.es(groupId);
    if ((st.phase === 'show' || st.phase === 'rehearsal') && g.brightness != null && st.step) {
      for (const id of this.onlineMembers(g)) {
        // A bare brightness turns the lights on, so skip controllers whose current preset is "off".
        if (this.presetTurnsOff(id, mapPreset(g.presetMap, id, st.step.presetId))) continue;
        void this.sendTo(id, { bri: g.brightness, udpn: { nn: true } }, st);
      }
    }
  }

  /** The step that is playing now, so an edit to the steps can keep it playing. */
  currentStepRef(groupId: string): { stepId: string; stepStartMs: number } | null {
    const st = this.es(groupId);
    if (st.phase !== 'show' || !st.pos || !st.step) return null;
    return { stepId: st.step.id, stepStartMs: st.pos.stepStart.getTime() };
  }

  /**
   * The steps were edited. If the step that was playing still exists, keep it
   * playing from where it was (it is only re-sent if its preset changed);
   * otherwise re-apply whatever step the show is on now.
   */
  stepsEdited(groupId: string, ref: { stepId: string; stepStartMs: number } | null) {
    const g = this.group(groupId);
    const st = this.es(groupId);
    if (st.rehearsal) return; // it plays the steps as they were when it started
    const steps = seasonSteps(g, this.seasonFor(g, st.seasonWindow, new Date()));
    const i = ref ? steps.findIndex((s) => s.id === ref.stepId) : -1;
    if (ref && i >= 0 && st.window) {
      const at = ref.stepStartMs - stepOffsetMs(steps.map((s) => s.duration), i);
      const rt = this.store.runtimeFor(groupId);
      this.store.update(() => (rt.anchor = { at: new Date(at).toISOString(), windowKey: st.window!.start.toISOString() }));
    } else if (st.phase === 'show') {
      st.lastKey = null; // the playing step is gone: apply whatever is current now
    }
    this.tick();
  }

  /**
   * The schedule or location changed. Restart any hold's clock so that the edit
   * itself doesn't count as "a new show started" and release it.
   */
  scheduleEdited(groupIds: string[], opts: { tick?: boolean } = {}) {
    for (const id of groupIds) {
      const rt = this.store.runtimeFor(id);
      if (rt.hold) this.store.update(() => (rt.hold!.since = new Date().toISOString()));
    }
    if (opts.tick !== false) this.tick();
  }

  /** Called when group settings change in a way that should re-apply the current step. */
  reapply(groupId: string) {
    this.es(groupId).lastKey = null;
    this.tick();
  }

  runtime(): Record<string, GroupRuntime> {
    const out: Record<string, GroupRuntime> = {};
    for (const g of this.store.data.groups) {
      const st = this.es(g.id);
      const rt = this.store.runtimeFor(g.id);
      out[g.id] = {
        phase: st.phase,
        windowStart: st.window && st.window.start.getTime() > 0 ? st.window.start.toISOString() : null,
        windowEnd: st.window?.end?.toISOString() ?? null,
        nextStart: st.next?.start.toISOString() ?? null,
        nextStop: st.next?.end?.toISOString() ?? null,
        // Off: the season the next show will play.
        seasonId: st.phase === 'show' || st.phase === 'rehearsal' ? st.seasonId : (this.seasonFor(g, st.seasonWindow ?? st.next, new Date())?.id ?? null),
        stepIndex: st.pos?.index ?? null,
        stepEndsAt: st.pos?.stepEnd.toISOString() ?? null,
        presetId: st.step?.presetId ?? null,
        inSync: { ...st.inSync },
        notes: { ...st.notes },
        hold: rt.hold ? { since: rt.hold.since, reason: rt.hold.reason, resumesAt: iso(resumesAt(g, rt)) } : null,
        playingManually: !!rt.forced,
        rehearsal: st.rehearsal ? { endsAt: new Date(st.rehearsal.start + st.rehearsal.steps.length * st.rehearsal.stepSec * 1000).toISOString(), stepSec: st.rehearsal.stepSec } : null,
        problem: st.problem ?? null,
      };
    }
    return out;
  }
}

/** When a pause ends on its own: the group's resume timer, counted from the last pause or manual change. Not for Stop. */
function resumesAt(g: Group, rt: { hold: { since: string; lightsOff?: boolean; touched?: string } | null }): number | null {
  if (!rt.hold || rt.hold.lightsOff || !g.resumeAfterMin) return null;
  return Date.parse(rt.hold.touched ?? rt.hold.since) + g.resumeAfterMin * 60_000;
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

const fmtTime = (d: Date, timeZone: string) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone });
