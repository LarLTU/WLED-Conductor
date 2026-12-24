// WLED settings check. Some of a controller's own settings quietly fight the
// show: UDP sync copying changes between controllers, WLED's built-in timers
// running presets, a nightlight fading the lights, realtime data taking over.
// Each controller's cfg.json and state are read when it comes online and every
// few hours, and the problems found are shown on its card with a one-click fix
// (cfg.json is backed up first; changing it restarts the controller).

import { EventEmitter } from 'node:events';
import { mapPreset, validPreset } from '../shared/presets.js';
import type { ConfigAudit, ConfigCheck, Group } from '../shared/types.js';
import type { Backups } from './backups.js';
import type { Devices } from './devices.js';
import type { EventLog } from './log.js';
import type { Store } from './store.js';
import { BadRequest } from './validate.js';
import { getJson, postState, uploadFile, WledHttpError } from './wled/client.js';

type Json = Record<string, any>;

/** Re-check every controller this often, besides when one comes online. */
const EVERY_MS = 6 * 3_600_000;
/** Wait this long after a controller comes online before reading its settings (it may still be booting). */
const AFTER_ONLINE_MS = 5000;

/** What was read from one controller. */
export interface Read {
  cfg: Json;
  state: Json;
  info: Json;
  /** Preset numbers saved on it, when known. */
  presets?: number[];
}

const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const sync = (cfg: Json) => (isObj(cfg.if?.sync) ? cfg.if.sync : {});
/** Sync groups as a bit mask (WLED's default is group 1; 0 = none, which turns that direction off). */
const groups = (cfg: Json, dir: 'send' | 'recv') => {
  const g = sync(cfg)[dir]?.grp;
  return typeof g === 'number' ? g : 1;
};
const sendFlags = (cfg: Json): Json => (isObj(sync(cfg).send) ? sync(cfg).send : {});
/**
 * What makes a controller send UDP sync, by WLED's settings (empty = it doesn't): changes made
 * on it ("dir"), button presses, Alexa and Hue. 0.15 adds a master switch ("en"); a sync group
 * of 0 sends to nobody.
 */
export const senders = (cfg: Json): string[] => {
  const send = sendFlags(cfg);
  if (groups(cfg, 'send') === 0 || ('en' in send && !send.en)) return [];
  return [send.dir && 'a change made on it (the WLED app, a WLED timer)', send.btn && 'a button press', send.va && 'Alexa', send.hue && 'Philips Hue sync', send.macro && 'a preset run by a timer or button'].filter(
    (x): x is string => !!x,
  );
};
export const sends = (cfg: Json) => senders(cfg).length > 0;
/**
 * Whether a controller follows UDP sync from others. A sync group of 0 turns receiving off. From
 * 0.15 (which has "pal") the group alone decides: with every "apply" box unticked it applies
 * everything. Before 0.15 receiving is on when one of them is ticked.
 */
export const receives = (cfg: Json) => {
  const recv = isObj(sync(cfg).recv) ? sync(cfg).recv : {};
  if (groups(cfg, 'recv') === 0) return false;
  return 'pal' in recv || !!(recv.bri || recv.col || recv.fx || recv.seg);
};
/** WLED's own Time & Macros timers that are on, run a preset and have a weekday to run on. */
export const activeTimers = (cfg: Json): Json[] =>
  Array.isArray(cfg.timers?.ins) ? cfg.timers.ins.filter((t: Json) => isObj(t) && !!t.en && Number(t.macro) > 0 && (typeof t.dow !== 'number' || (t.dow & 0x7f) !== 0)) : [];

const hhmm = (t: Json) =>
  t.hour === 255 ? 'sunrise' : t.hour === 254 ? 'sunset' : t.hour === 24 ? `every hour at :${String(t.min ?? 0).padStart(2, '0')}` : `${String(t.hour).padStart(2, '0')}:${String(t.min ?? 0).padStart(2, '0')}`;
const list = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/**
 * The settings problems of one controller. `others` are the other controllers'
 * settings (to tell whether one sends to this one), `group` the show group it
 * is in, if any.
 */
export function checksFor(id: string, r: Read, others: { name: string; cfg: Json }[], group: Group | undefined): ConfigCheck[] {
  const out: ConfigCheck[] = [];
  const { cfg, state, info } = r;
  if (info.live) {
    out.push({
      id: 'live',
      level: 'warn',
      title: 'Showing realtime data',
      detail: `It is receiving light data from ${info.lip ? `another program (${info.lip})` : 'another program'} over E1.31, DDP, Art-Net or similar, and ignores presets until that stops.`,
      fix: null,
    });
  }
  if (isObj(state.nl) && state.nl.on) {
    out.push({
      id: 'nightlight',
      level: 'warn',
      title: 'Nightlight timer running',
      detail: `WLED's nightlight will dim the lights${typeof state.nl.tbri === 'number' && state.nl.tbri === 0 ? ' to off' : ''}${typeof state.nl.rem === 'number' && state.nl.rem > 0 ? ` in about ${Math.ceil(state.nl.rem / 60)} min` : ''}, whatever the show is doing.`,
      fix: 'Stop the nightlight',
    });
  }
  const timers = activeTimers(cfg);
  if (timers.length) {
    out.push({
      id: 'timers',
      level: 'warn',
      title: `${timers.length} WLED timer${timers.length === 1 ? '' : 's'} on`,
      detail: `WLED's own timers (Config → Time & Macros) run ${list(timers.map((t) => `preset ${t.macro} ${t.hour === 24 ? hhmm(t) : `at ${hhmm(t)}`}`))}. They switch the lights by themselves, during the show or outside it.`,
      fix: timers.length === 1 ? 'Turn the timer off' : 'Turn the timers off',
      restart: true,
    });
  }
  const how = senders(cfg);
  // The Sync button in the WLED app turns sending on until the next restart, whatever cfg.json says.
  const liveOnly = how.length === 0 && isObj(state.udpn) && state.udpn.send === true;
  if (how.length || liveOnly) {
    out.push({
      id: 'udp-send',
      level: 'warn',
      title: 'Sends its changes to other controllers',
      detail: liveOnly
        ? "UDP sync sending was turned on in the WLED app (the Sync button), until it restarts. A change made on this controller is copied to every WLED on the network that receives sync, including ones in other groups."
        : `UDP sync sending is on (Config → Sync Interfaces): ${list(how)} is copied to every WLED on the network that receives sync, including ones in other groups.`,
      fix: 'Turn sending off',
      ...(liveOnly ? {} : { restart: true }),
    });
  }
  if (receives(cfg)) {
    const mine = groups(cfg, 'recv');
    const from = others.filter((o) => sends(o.cfg) && (groups(o.cfg, 'send') & mine) !== 0).map((o) => o.name);
    out.push({
      id: 'udp-recv',
      level: from.length ? 'warn' : 'info',
      title: 'Follows changes from other controllers',
      detail: from.length
        ? `UDP sync receiving is on, and ${list(from)} send${from.length === 1 ? 's' : ''} to it: their changes come through here too and fight the show.`
        : "UDP sync receiving is on (Config → Sync Interfaces). None of the controllers added here sends to it, but any other WLED on the network that sends sync can change its lights mid-show. The conductor doesn't need it.",
      fix: 'Turn receiving off',
      restart: true,
    });
  }
  if (group) {
    const def = isObj(cfg.def) ? cfg.def : {};
    const bootPs = Number(def.ps) || 0;
    const off = group.offAction;
    if (off.type === 'power-off' && (bootPs > 0 || def.on)) {
      out.push({
        id: 'boot',
        level: 'info',
        title: 'Turns its lights on after a power cut',
        detail: `After a power cut it starts ${bootPs > 0 ? `with preset ${bootPs}` : 'with its lights on'} (Config → LED Preferences). The conductor turns them off or back to the show as soon as it sees it, but if the conductor isn't running then, they stay on.`,
        fix: 'Start with the lights off',
        restart: true,
      });
    } else if (off.type === 'preset') {
      const p = mapPreset(group.presetMap, id, off.presetId);
      if (validPreset(p) && bootPs !== p && (bootPs > 0 || def.on)) {
        const missing = !!r.presets && !r.presets.includes(p);
        out.push({
          id: 'boot',
          level: 'info',
          title: "Doesn't start with the off preset",
          detail: `After a power cut it starts ${bootPs > 0 ? `with preset ${bootPs}` : 'with its lights on'}, not with preset ${p}, which the ${group.name} show runs when it ends. The conductor puts it right as soon as it sees it, but not while the conductor isn't running.${missing ? ` Preset ${p} isn't saved on this controller, so save it there first.` : ''}`,
          fix: missing ? null : `Start with preset ${p}`,
          ...(missing ? {} : { restart: true }),
        });
      }
    }
  }
  return out;
}

/** cfg.json with the fixes for the given checks applied (a changed copy). */
export function fixedCfg(cfg: Json, ids: Set<ConfigCheck['id']>, bootPreset: number | null): Json {
  const out = structuredClone(cfg);
  const syncOf = () => ((out.if ??= {}).sync ??= {});
  if (ids.has('udp-send')) {
    const send = (syncOf().send ??= {});
    // 0.15's master switch is enough there (the other boxes stay as they were for turning it on again); before it, each sender.
    if ('en' in send) send.en = false;
    else Object.assign(send, { dir: false, btn: false, va: false, hue: false, macro: false });
  }
  if (ids.has('udp-recv')) {
    // Sync group 0 is what turns receiving off on 0.15 (and works before it); the boxes for older firmware.
    Object.assign((syncOf().recv ??= {}), { grp: 0, bri: false, col: false, fx: false, pal: false, seg: false, sb: false });
  }
  if (ids.has('timers') && Array.isArray(out.timers?.ins)) {
    for (const t of out.timers.ins) if (isObj(t) && Number(t.macro) > 0) t.en = 0;
  }
  if (ids.has('boot')) {
    const def = (out.def ??= {});
    if (bootPreset === null) Object.assign(def, { ps: 0, on: false });
    else def.ps = bootPreset;
  }
  return out;
}

export class Audit extends EventEmitter {
  results: Record<string, ConfigAudit> = {};
  /** What was last read from each controller, and when. */
  private reads = new Map<string, Read & { at: string }>();
  private timer: NodeJS.Timeout | null = null;
  private pending = new Map<string, NodeJS.Timeout>();
  /** Reads under way, shared by whoever asks meanwhile. */
  private running = new Map<string, Promise<ConfigAudit | undefined>>();
  private fixing = new Set<string>();

  constructor(
    private store: Store,
    private devices: Pick<Devices, 'get' | 'on' | 'off' | 'nameOf'>,
    private backups: Pick<Backups, 'take'>,
    private log: EventLog,
    /** Told before the conductor restarts a controller, so the restart isn't counted as a problem. */
    private expectRestart: (id: string) => void = () => {},
  ) {
    super();
  }

  private onOnline = (id: string) => this.soon(id);
  /** Groups and their off actions decide some checks: work them out again when the setup changes. */
  private onStore = () => {
    if (this.reads.size) this.recompute();
  };

  start() {
    this.store.on('change', this.onStore);
    this.devices.on('online', this.onOnline);
    this.devices.on('rebooted', this.onOnline);
    this.timer = setInterval(() => void this.checkAll(), EVERY_MS);
    this.timer.unref?.();
  }

  stop() {
    this.store.off('change', this.onStore);
    this.devices.off('online', this.onOnline);
    this.devices.off('rebooted', this.onOnline);
    if (this.timer) clearInterval(this.timer);
    for (const t of this.pending.values()) clearTimeout(t);
    this.pending.clear();
  }

  private soon(id: string, ms = AFTER_ONLINE_MS) {
    clearTimeout(this.pending.get(id));
    const t = setTimeout(() => {
      this.pending.delete(id);
      void this.check(id).catch(() => {});
    }, ms);
    t.unref?.();
    this.pending.set(id, t);
  }

  async checkAll() {
    for (const c of this.store.data.controllers) await this.check(c.id).catch(() => {});
  }

  /** Read one controller's settings and state, and work out its checks (and its group-mates' again: they compare). */
  check(id: string): Promise<ConfigAudit | undefined> {
    const under = this.running.get(id);
    if (under) return under;
    const p = this.read(id).finally(() => this.running.delete(id));
    this.running.set(id, p);
    return p;
  }

  private async read(id: string): Promise<ConfigAudit | undefined> {
    const c = this.store.data.controllers.find((x) => x.id === id);
    const conn = this.devices.get(id);
    if (!c || !conn?.online) return this.results[id];
    if (conn.wrongDevice) {
      // Another device answers at its address: its settings aren't this controller's.
      this.reads.delete(id);
      delete this.results[id];
      this.recompute();
      return undefined;
    }
    try {
      const [cfg, si] = await Promise.all([getJson<Json>(c.host, '/cfg.json', 8000), getJson<Json>(c.host, '/json/si', 5000)]);
      if (!isObj(cfg) || !isObj(si)) throw new Error("WLED sent settings that couldn't be read");
      const presets = conn.presets?.map((p) => p.id);
      this.reads.set(id, { cfg, state: isObj(si.state) ? si.state : {}, info: isObj(si.info) ? si.info : {}, ...(presets?.length ? { presets } : {}), at: new Date().toISOString() });
      this.recompute();
    } catch (err) {
      this.reads.delete(id);
      this.results[id] = { at: new Date().toISOString(), checks: [], error: (err as Error).message.replace(`${c.host}: `, '') };
      this.emit('change');
    }
    return this.results[id];
  }

  /** Work out every controller's checks from what was last read (they depend on each other and on the groups). */
  recompute() {
    const ids = new Set(this.store.data.controllers.map((c) => c.id));
    for (const id of [...this.reads.keys()]) if (!ids.has(id)) this.reads.delete(id);
    for (const id of Object.keys(this.results)) if (!ids.has(id)) delete this.results[id];
    for (const [id, r] of this.reads) {
      const others = [...this.reads].filter(([o]) => o !== id).map(([o, x]) => ({ name: this.devices.nameOf(o), cfg: x.cfg }));
      const group = this.store.data.groups.find((g) => g.controllerIds.includes(id));
      this.results[id] = { at: r.at, checks: checksFor(id, r, others, group) };
    }
    this.emit('change');
  }

  /**
   * Fix the given checks on a controller. Settings changes back up cfg.json
   * first, then upload the changed file and restart the controller. Returns
   * whether it restarts.
   */
  async fix(id: string, which: ConfigCheck['id'][]): Promise<{ restarting: boolean }> {
    const c = this.store.data.controllers.find((x) => x.id === id);
    if (!c) throw new BadRequest('Controller not found');
    if (!this.devices.get(id)?.online) throw new BadRequest(`${c.name} isn't online`);
    if (this.fixing.has(id)) throw new BadRequest(`${c.name}'s settings are being changed already`);
    this.fixing.add(id);
    try {
      return await this.fixNow(c, which);
    } finally {
      this.fixing.delete(id);
    }
  }

  private async fixNow(c: { id: string; name: string; host: string }, which: ConfigCheck['id'][]): Promise<{ restarting: boolean }> {
    const id = c.id;
    // Always from a fresh read (after any read under way), so a change just made in WLED isn't undone.
    await this.running.get(id)?.catch(() => {});
    const fresh = await this.check(id);
    if (!fresh) throw new BadRequest(`${c.name}'s settings can't be read`);
    if (fresh.error) throw new BadRequest(`Couldn't read ${c.name}'s settings, so nothing was changed: ${fresh.error}`);
    const found = new Map(fresh.checks.map((x) => [x.id, x]));
    const todo = which.filter((w) => found.get(w)?.fix);
    if (todo.length === 0) throw new BadRequest('Nothing to fix: the settings look fine now');
    const done: string[] = [];
    const cfgFixes = new Set(todo.filter((t) => found.get(t)?.restart));
    let restarting = false;
    if (cfgFixes.size) {
      const cfg = this.reads.get(id)?.cfg;
      // Only ever a whole WLED settings file: never write back something that came out empty or odd.
      if (!cfg || !['id', 'nw', 'hw'].some((k) => isObj(cfg[k]))) throw new BadRequest(`${c.name}'s settings file doesn't look like WLED's, so nothing was changed`);
      const group = this.store.data.groups.find((g) => g.controllerIds.includes(id));
      const off = group?.offAction;
      const boot = off?.type === 'preset' ? mapPreset(group!.presetMap, id, off.presetId) : null;
      await this.backups.take(id, c.host).catch((e: Error) => {
        throw new BadRequest(`Couldn't back up ${c.name}'s settings first, so nothing was changed: ${e.message}`);
      });
      await this.upload(c, JSON.stringify(fixedCfg(cfg, cfgFixes, boot)), JSON.stringify(cfg));
      // WLED reads cfg.json at boot (0.14 and later restart by themselves after the upload). The conductor
      // puts the show back once it is up again. The restart also ends a nightlight.
      this.expectRestart(id);
      await postState(c.host, { rb: true }).catch(() => {});
      restarting = true;
      done.push(...[...cfgFixes].map((f) => found.get(f)!.fix!.toLowerCase()));
    }
    if (todo.includes('nightlight') && !restarting) {
      await postState(c.host, { nl: { on: false } });
      done.push('stopped the nightlight');
    }
    if (todo.includes('udp-send') && !cfgFixes.has('udp-send')) {
      await postState(c.host, { udpn: { send: false } });
      done.push('turned sending off');
    }
    this.log.info(`${c.name}: WLED settings fixed (${done.join(', ')})${restarting ? '; it is restarting' : ''}`);
    // Until it is read again, what was fixed no longer shows.
    const left = fresh.checks.filter((x) => !todo.includes(x.id));
    this.results[id] = { ...fresh, checks: left };
    this.emit('change');
    if (!restarting) this.soon(id, 1500);
    return { restarting };
  }

  /**
   * Upload a changed cfg.json. WLED writes the file as it arrives, so a broken upload can leave half a
   * file that it boots from next time: try again, then put the file that was there back.
   */
  private async upload(c: { id: string; name: string; host: string }, text: string, was: string) {
    let err: Error | null = null;
    for (let i = 0; i < 2; i++) {
      try {
        await uploadFile(c.host, '/cfg.json', text);
        return;
      } catch (e) {
        err = e as Error;
        const code = e instanceof WledHttpError ? e.code : undefined;
        // 0.14 and later restart as soon as the upload ends, which can cut off the reply: then it arrived.
        if (/ECONNRESET|UND_ERR_SOCKET|socket hang up|other side closed|terminated/i.test(code ?? err.message)) return;
      }
    }
    const restored = await uploadFile(c.host, '/cfg.json', was).then(
      () => true,
      () => false,
    );
    // Not the usual "check its power" here: turning it off now is what must not happen.
    const why = err instanceof WledHttpError && err.code ? 'it stopped responding' : err!.message.replace(`${c.host}: `, '');
    throw new BadRequest(
      restored
        ? `Upload to ${c.name} failed, so its settings were put back as they were (${why}).`
        : `Upload to ${c.name} failed and its settings file may be damaged (${why}). Don't turn it off; restore its settings from Backups as soon as it answers.`,
    );
  }
}
