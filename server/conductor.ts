// The show engine.
//
// Every second, for each group: work out whether the show should be running and
// which step it is on, tell every member the step's preset at the same moment
// when the step changes, and put back any member that drifted (reboot, power
// loss, someone changed it in the WLED app). Step position is computed from
// the show's start time, so a restart of the conductor resumes in place.

import { EventEmitter } from 'node:events';
import { buildStatePayload } from '../shared/look.js';
import type { Group, GroupPhase, GroupRuntime, LookPatch, ShowStep } from '../shared/types.js';
import type { Devices } from './devices.js';
import type { EventLog } from './log.js';
import { computeWindow, stepAt, stepOffsetMs, type StepPosition, type Window } from './schedule.js';
import type { Store } from './store.js';

/** Don't judge a controller until this long after we last sent it something. */
const SETTLE_MS = 3000;
/** Delay before applying the master brightness, so it lands after the preset loads. */
const BRIGHTNESS_DELAY_MS = 600;

interface EngineState {
  lastKey: string | null;
  phase: GroupPhase;
  window: Window | null;
  next: Window | null;
  pos: StepPosition | null;
  step: ShowStep | null;
  lastSent: Map<string, number>;
  lastResync: Map<string, number>;
  warned: Set<string>;
  inSync: Record<string, boolean>;
  /** Whether the show was running on the previous tick (for ON/OFF log lines). */
  showing: boolean;
  problem?: string;
}

export class Conductor extends EventEmitter {
  private engine = new Map<string, EngineState>();
  private timer: NodeJS.Timeout | null = null;
  private quickTick: NodeJS.Timeout | null = null;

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
    this.devices.on('online', soon);
    this.tick();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    if (this.quickTick) clearTimeout(this.quickTick);
  }

  private es(groupId: string): EngineState {
    let s = this.engine.get(groupId);
    if (!s) {
      s = {
        lastKey: null,
        phase: 'off',
        window: null,
        next: null,
        pos: null,
        step: null,
        lastSent: new Map(),
        lastResync: new Map(),
        warned: new Set(),
        inSync: {},
        showing: false,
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
    this.emit('change');
  }

  private tickGroup(g: Group, now: Date) {
    const st = this.es(g.id);
    const rt = this.store.runtimeFor(g.id);
    const sched = computeWindow(g.schedule, this.store.data.settings, now);
    st.problem = sched.problem;
    st.next = sched.next;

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
    const windowKey = window ? window.start.toISOString() : null;

    // A hold is released automatically when the next show starts, so a forgotten
    // "pause" never costs a night.
    if (rt.hold && window && g.enabled && rt.hold.windowKey !== windowKey) {
      this.store.update(() => (rt.hold = null));
      this.log.info(`${g.name}: hold released, show starting`);
    }
    if (rt.anchor && rt.anchor.windowKey !== windowKey) this.store.update(() => (rt.anchor = null));

    const members = g.controllerIds;
    let phase: GroupPhase;
    if (!g.enabled) phase = 'disabled';
    else if (members.length === 0) phase = 'empty';
    else if (rt.hold) phase = 'hold';
    else if (window) phase = 'show';
    else phase = 'off';
    st.phase = phase;

    const wasShowing = st.showing;
    st.showing = phase === 'show';
    if (phase !== 'show') {
      st.pos = null;
      st.step = null;
      st.inSync = {};
    }

    if (phase === 'show' && window) {
      const anchor = rt.anchor ? new Date(rt.anchor.at) : window.start;
      const pos = stepAt(
        g.steps.map((s) => s.duration),
        anchor,
        now,
      );
      st.pos = pos;
      if (!pos) {
        st.step = null;
        if (st.lastKey !== 'no-steps') {
          st.lastKey = 'no-steps';
          this.log.warn(`${g.name}: show is on but has no steps`);
        }
        return;
      }
      const step = g.steps[pos.index];
      st.step = step;
      const key = `${windowKey}|${pos.cycle}|${pos.index}|${step.presetId}`;
      if (st.lastKey !== key) {
        if (!wasShowing) this.log.info(`${g.name}: show ON${window.end ? ` until ${fmtTime(window.end)}` : ''}`);
        st.lastKey = key;
        st.lastResync.clear();
        this.log.info(`${g.name}: step ${pos.index + 1}/${g.steps.length} → preset ${step.presetId}${this.presetLabel(g, step.presetId)}`);
        this.applyStep(g, step, this.onlineMembers(g));
      } else {
        this.verify(g, step, now.getTime());
      }
      return;
    }

    if (phase === 'off') {
      if (st.lastKey !== 'off') {
        st.lastKey = 'off';
        this.log.info(`${g.name}: ${wasShowing ? 'show OFF' : 'outside show hours, turning off'}`);
        this.sendOff(g);
      }
      return;
    }

    st.lastKey = phase; // disabled / empty / hold: hands off
  }

  private presetLabel(g: Group, presetId: number): string {
    for (const id of g.controllerIds) {
      const p = this.devices.get(id)?.presets.find((x) => x.id === presetId);
      if (p) return ` (${p.name})`;
    }
    return '';
  }

  private onlineMembers(g: Group): string[] {
    return g.controllerIds.filter((id) => this.devices.get(id)?.online);
  }

  private async sendTo(id: string, body: Record<string, unknown>, st?: EngineState) {
    const conn = this.devices.get(id);
    if (!conn) return;
    st?.lastSent.set(id, Date.now());
    try {
      await conn.send(body);
    } catch (err) {
      this.log.warn(`${this.devices.nameOf(id)}: could not send (${(err as Error).message})`);
    }
  }

  private applyStep(g: Group, step: ShowStep, ids: string[]) {
    const st = this.es(g.id);
    // udpn.nn: don't let controllers rebroadcast this over WLED UDP sync; we tell each one directly.
    const body = { on: true, ps: step.presetId, udpn: { nn: true } };
    for (const id of ids) void this.sendTo(id, body, st);
    if (g.brightness != null) this.applyBrightnessLater(g, ids);
    for (const id of ids) {
      const conn = this.devices.get(id);
      const key = `missing:${step.presetId}:${id}`;
      if (conn?.rawPresets && !conn.presets.some((p) => p.id === step.presetId) && !st.warned.has(key)) {
        st.warned.add(key);
        this.log.warn(`${g.name}: preset ${step.presetId} does not exist on ${this.devices.nameOf(id)}`);
      }
    }
  }

  private applyBrightnessLater(g: Group, ids: string[]) {
    const bri = g.brightness;
    setTimeout(() => {
      const current = this.store.data.groups.find((x) => x.id === g.id);
      if (!current || current.brightness !== bri || bri == null) return;
      for (const id of ids) void this.sendTo(id, { bri, udpn: { nn: true } }, this.es(g.id));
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

      const raw = conn.rawPresets?.[String(step.presetId)];
      const isPlaylist = conn.presets.find((p) => p.id === step.presetId)?.playlist ?? false;
      const expectOn = !(raw && raw.on === false);
      const presetOk = isPlaylist || conn.state.ps === step.presetId;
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
        this.log.warn(`${g.name}: re-syncing ${name} (was ${was}) → preset ${step.presetId}`);
        this.applyStep(g, step, [id]);
      } else {
        this.log.info(`${g.name}: restoring brightness ${g.brightness} on ${name}`);
        void this.sendTo(id, { bri: g.brightness, udpn: { nn: true } }, st);
      }
    }
  }

  private sendOff(g: Group) {
    const st = this.es(g.id);
    const body =
      g.offAction.type === 'preset' ? { ps: g.offAction.presetId, udpn: { nn: true } } : { on: false, udpn: { nn: true } };
    for (const id of this.onlineMembers(g)) void this.sendTo(id, body, st);
  }

  // ------------------------------------------------------------ manual actions

  private group(id: string): Group {
    const g = this.store.data.groups.find((x) => x.id === id);
    if (!g) throw new Error('Group not found');
    return g;
  }

  hold(groupId: string, reason: string) {
    const g = this.group(groupId);
    const rt = this.store.runtimeFor(groupId);
    const st = this.es(groupId);
    const windowKey = st.window ? st.window.start.toISOString() : null;
    if (!rt.hold) this.log.info(`${g.name}: on hold (${reason})`);
    this.store.update(() => (rt.hold = { since: new Date().toISOString(), reason, windowKey }));
    this.tick();
  }

  resume(groupId: string) {
    const g = this.group(groupId);
    const rt = this.store.runtimeFor(groupId);
    if (rt.hold) this.log.info(`${g.name}: resumed`);
    this.store.update(() => (rt.hold = null));
    this.es(groupId).lastKey = null; // re-apply immediately
    this.tick();
  }

  startNow(groupId: string) {
    const g = this.group(groupId);
    const rt = this.store.runtimeFor(groupId);
    const st = this.es(groupId);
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
    const wasForced = !!rt.forced;
    this.store.update(() => {
      rt.forced = null;
      rt.anchor = null;
    });
    const sched = computeWindow(g.schedule, this.store.data.settings, new Date());
    if (sched.current) {
      // Inside scheduled hours: hold until the next show so it doesn't restart.
      this.store.update(() => (rt.hold = { since: new Date().toISOString(), reason: 'Stopped by user', windowKey: sched.current!.start.toISOString() }));
      this.log.info(`${g.name}: stopped by user until the next show`);
      this.sendOff(g);
      st.lastKey = 'hold';
    } else {
      this.log.info(`${g.name}: stopped by user`);
      // A manually started show turns off on the next tick (phase goes show -> off).
      if (!wasForced) this.sendOff(g);
    }
    this.tick();
  }

  /** Jump `delta` steps forward/back, or to an absolute index. */
  skip(groupId: string, opts: { delta?: number; index?: number }) {
    const g = this.group(groupId);
    const st = this.es(groupId);
    if (st.phase !== 'show' || !st.pos || !st.window || g.steps.length === 0) throw new Error('The show is not running');
    const n = g.steps.length;
    const target = opts.index !== undefined ? opts.index : st.pos.index + (opts.delta ?? 1);
    const idx = ((target % n) + n) % n;
    const durations = g.steps.map((s) => s.duration);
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
    if (st.phase === 'show' || st.phase === 'off') this.hold(groupId, 'Manual control');
    const ids = this.onlineMembers(g);
    if (action.type === 'preset') {
      for (const id of ids) void this.sendTo(id, { on: true, ps: action.presetId, udpn: { nn: true } }, st);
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
    if (st.phase === 'show' && g.brightness != null) {
      for (const id of this.onlineMembers(g)) void this.sendTo(id, { bri: g.brightness, udpn: { nn: true } }, st);
    }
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
        stepIndex: st.pos?.index ?? null,
        stepEndsAt: st.pos?.stepEnd.toISOString() ?? null,
        presetId: st.step?.presetId ?? null,
        inSync: { ...st.inSync },
        hold: rt.hold ? { since: rt.hold.since, reason: rt.hold.reason } : null,
        playingManually: !!rt.forced,
        problem: st.problem ?? null,
      };
    }
    return out;
  }
}

const fmtTime = (d: Date) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
