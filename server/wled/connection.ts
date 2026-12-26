// A live link to one WLED controller.
//
// Prefers WLED's WebSocket (/ws), which pushes state the moment anything
// changes, so the conductor notices a reboot or a manual change right away.
// Falls back to HTTP polling when the socket can't be opened (WLED allows only
// a few socket clients at once).

import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { lookFromWled } from '../../shared/look.js';
import type { ControllerInfo, ControllerLiveState, ControllerStatus, PresetSummary } from '../../shared/types.js';
import { getJson, MAX_REPLY, postState, summarizePresets, type RawPresets } from './client.js';

/** Timings, in ms. Only tests change them. */
export const timing = {
  poll: 5000,
  /** After an HTTP command, read the state back this much later (WLED loads presets asynchronously). */
  readback: 1000,
  /** How long without a sign of life before a controller counts as offline. */
  onlineGrace: 12000,
  wsIdleTimeout: 35000,
  wsPing: 15000,
  /** First socket retry delay; it doubles up to wsRetryMax. */
  wsRetry: 2000,
  wsRetryMax: 30000,
};

interface RawInfo {
  ver?: string;
  name?: string;
  mac?: string;
  ip?: string;
  arch?: string;
  uptime?: number;
  leds?: { count?: number; fps?: number; pwr?: number; maxpwr?: number };
  wifi?: { signal?: number };
  fs?: { pmt?: number };
}

interface RawState {
  on?: boolean;
  bri?: number;
  ps?: number;
  pl?: number;
  mainseg?: number;
  seg?: Record<string, unknown>[];
}

export class DeviceConnection extends EventEmitter {
  online = false;
  transport: 'ws' | 'http' | null = null;
  lastSeen: number | null = null;
  /** When the state was last refreshed (ms epoch). */
  stateAt = 0;
  error?: string;
  info: ControllerInfo | null = null;
  state: ControllerLiveState | null = null;
  segIds: number[] = [];
  presets: PresetSummary[] = [];
  rawPresets: RawPresets | null = null;
  /** Set when the controller answering here isn't the one that was added (another MAC): why, for the UI. */
  wrongDevice: string | null = null;
  effects: string[] = [];
  palettes: string[] = [];
  private fxdata: string[] | null = null;

  private ws: WebSocket | null = null;
  private wsRetryTimer: NodeJS.Timeout | null = null;
  private wsRetryDelay = timing.wsRetry;
  private pollTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private lastWsMessage = 0;
  /** When the socket last dropped; the offline grace counts from here too. */
  private wsDownAt = 0;
  private presetsModified: number | null = null;
  /** Bumped when the address changes, so answers from the old address that arrive late are dropped. */
  private generation = 0;
  private fetchingPresets: Promise<PresetSummary[]> | null = null;
  private stopped = false;

  constructor(
    public readonly id: string,
    public host: string,
  ) {
    super();
  }

  start() {
    this.stopped = false;
    this.connectWs();
    this.startPolling();
  }

  stop() {
    this.stopped = true;
    if (this.wsRetryTimer) clearTimeout(this.wsRetryTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.wsRetryTimer = this.pollTimer = this.pingTimer = null;
    this.ws?.removeAllListeners();
    this.ws?.on('error', () => {});
    this.ws?.terminate();
    this.ws = null;
  }

  setHost(host: string) {
    if (host === this.host) return;
    this.host = host;
    // Whatever was read from the old address belongs to another device.
    this.info = null;
    this.state = null;
    this.presets = [];
    this.rawPresets = null;
    this.effects = [];
    this.palettes = [];
    this.fxdata = null;
    this.wrongDevice = null;
    this.presetsModified = null;
    this.segIds = [];
    this.fetchingPresets = null;
    this.generation++;
    this.stop();
    this.setOnline(false, 'Address changed');
    this.start();
  }

  status(): ControllerStatus {
    return {
      id: this.id,
      online: this.online,
      transport: this.online ? this.transport : null,
      lastSeen: this.lastSeen ? new Date(this.lastSeen).toISOString() : null,
      error: this.online ? undefined : this.error,
      ...(this.wrongDevice ? { wrongDevice: this.wrongDevice } : {}),
      info: this.info,
      state: this.state,
      presets: this.presets,
    };
  }

  /** Send a state change. Uses the open socket when there is one (lowest latency). */
  async send(body: Record<string, unknown>): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      await new Promise<void>((resolve, reject) => this.ws!.send(JSON.stringify(body), (err) => (err ? reject(err) : resolve())));
      return;
    }
    await postState(this.host, body);
    // The reply to a POST still shows the previous preset, because WLED applies
    // presets on its next loop. Read the state back shortly instead.
    setTimeout(() => void this.poll(), timing.readback);
  }

  /** Re-read presets.json. A read already under way is shared, not started twice. */
  refreshPresets(): Promise<PresetSummary[]> {
    this.fetchingPresets ??= (async () => {
      const gen = this.generation;
      try {
        const raw = await getJson<RawPresets>(this.host, '/presets.json', 5000);
        if (gen !== this.generation) return this.presets;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('presets.json is not a JSON object');
        this.rawPresets = raw;
        this.presets = summarizePresets(raw);
        this.emit('change');
        return this.presets;
      } finally {
        if (gen === this.generation) this.fetchingPresets = null;
      }
    })();
    return this.fetchingPresets;
  }

  async getFxData(): Promise<string[]> {
    if (this.fxdata) return this.fxdata;
    const gen = this.generation;
    let fx: string[];
    try {
      fx = await getJson<string[]>(this.host, '/json/fxdata', 5000);
    } catch {
      fx = []; // older firmware has no fxdata
    }
    if (gen === this.generation) this.fxdata = fx;
    return fx;
  }

  async ensureCatalog(): Promise<void> {
    if (this.effects.length && this.palettes.length) return;
    const gen = this.generation;
    const [effects, palettes] = await Promise.all([
      getJson<string[]>(this.host, '/json/effects', 5000),
      getJson<string[]>(this.host, '/json/palettes', 5000),
    ]);
    if (gen !== this.generation) return;
    this.effects = Array.isArray(effects) ? effects : [];
    this.palettes = Array.isArray(palettes) ? palettes : [];
    if (this.state) this.decorateNames(this.state);
    this.emit('change');
  }

  // ------------------------------------------------------------ internals

  private connectWs() {
    if (this.stopped) return;
    const ws = new WebSocket(`ws://${this.host}/ws`, { handshakeTimeout: 4000, maxPayload: MAX_REPLY });
    this.ws = ws;
    let opened = false;
    ws.on('open', () => {
      opened = true;
      this.transport = 'ws';
      this.lastWsMessage = Date.now();
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastWsMessage > timing.wsIdleTimeout) {
          ws.terminate();
          return;
        }
        if (ws.readyState === WebSocket.OPEN) ws.send('{"v":true}');
      }, timing.wsPing);
    });
    ws.on('message', (data) => {
      this.lastWsMessage = Date.now();
      let msg: { state?: RawState; info?: RawInfo } | null = null;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      // Not when it opens: a device that only sends nonsense is retried less and less often.
      this.wsRetryDelay = timing.wsRetry;
      if (msg.info) this.applyInfo(msg.info);
      if (msg.state) this.applyState(msg.state);
      this.setOnline(true);
    });
    const onDown = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      ws.terminate(); // after an error it could stay half open for a while, and WLED has room for only a few
      // A socket that was open is a sign of life; a failed attempt to open one is not.
      if (opened) this.wsDownAt = Date.now();
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = null;
      if (this.transport === 'ws') this.transport = null;
      // Polling keeps status fresh while the socket is down; retry the socket with backoff.
      if (!this.stopped) {
        this.wsRetryTimer = setTimeout(() => this.connectWs(), this.wsRetryDelay);
        this.wsRetryDelay = Math.min(this.wsRetryDelay * 2, timing.wsRetryMax);
        void this.poll();
      }
    };
    // The poll that follows records why the controller can't be reached; the socket's own error would only hide it.
    ws.on('error', onDown);
    ws.on('close', onDown);
  }

  private startPolling() {
    this.pollTimer = setInterval(() => void this.poll(), timing.poll);
    void this.poll();
  }

  private async poll() {
    if (this.stopped) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      // Socket is healthy; only make sure presets are loaded.
      if (!this.rawPresets) void this.refreshPresets().catch(() => {});
      return;
    }
    const gen = this.generation;
    try {
      const res = await getJson<{ state?: RawState; info?: RawInfo }>(this.host, '/json/si', 3000);
      if (gen !== this.generation || this.stopped) return;
      const wasOnline = this.online;
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) this.transport = 'http';
      if (res.info) this.applyInfo(res.info);
      if (res.state) this.applyState(res.state);
      this.setOnline(true);
      // Back after being offline (e.g. a reboot): try the live socket again soon
      // instead of waiting out the backoff.
      if (!wasOnline && !this.ws && !this.stopped) {
        if (this.wsRetryTimer) clearTimeout(this.wsRetryTimer);
        this.wsRetryDelay = timing.wsRetry;
        this.wsRetryTimer = setTimeout(() => this.connectWs(), Math.min(1000, timing.wsRetry));
      }
    } catch (err) {
      if (gen !== this.generation) return;
      this.error = (err as Error).message.replace(`${this.host}: `, '');
      // Allow a short grace from the last sign of life (socket or HTTP) before calling it offline.
      const lastSign = Math.max(this.lastSeen ?? 0, this.wsDownAt);
      if (Date.now() - lastSign > timing.onlineGrace && !(this.ws && this.ws.readyState === WebSocket.OPEN)) {
        this.setOnline(false);
      }
    }
  }

  private setOnline(online: boolean, why?: string) {
    if (why) this.error = why;
    if (online) this.lastSeen = Date.now();
    if (online === this.online) {
      if (online) this.emit('change');
      return;
    }
    this.online = online;
    if (!online) {
      this.state = null;
      this.transport = null;
      this.wrongDevice = null; // checked again when it is back
    }
    this.emit(online ? 'online' : 'offline');
    this.emit('change');
    if (online) {
      void this.refreshPresets().catch(() => {});
      void this.ensureCatalog().catch(() => {});
    }
  }

  private applyInfo(raw: RawInfo) {
    // Uptime going backwards means it rebooted, even if it was never gone long
    // enough to be called offline. It is in its boot state now.
    const prevUptime = this.info?.uptime;
    const prevMac = this.info?.mac;
    // Another device at this address (its uptime is unrelated): not a restart.
    const otherDevice = !!prevMac && !!raw.mac && raw.mac !== prevMac;
    if (this.online && !otherDevice && typeof raw.uptime === 'number' && typeof prevUptime === 'number' && raw.uptime < prevUptime) {
      this.emit('rebooted');
    }
    this.info = {
      name: raw.name ?? this.info?.name ?? '',
      ver: raw.ver ?? '',
      mac: raw.mac ?? '',
      ip: raw.ip ?? '',
      leds: raw.leds?.count ?? 0,
      fps: raw.leds?.fps,
      pwr: raw.leds?.pwr,
      maxpwr: raw.leds?.maxpwr,
      signal: raw.wifi?.signal,
      arch: raw.arch,
      uptime: raw.uptime,
    };
    // Another device answering at this address without a break long enough to count as offline.
    // Also the first MAC heard after coming online without one (a socket's first message may be state only).
    if (this.online && this.info.mac && this.info.mac !== prevMac) this.emit('mac');
    const pmt = raw.fs?.pmt;
    if (typeof pmt === 'number') {
      if (this.presetsModified !== null && pmt !== this.presetsModified) {
        // Presets were saved on the controller (in the WLED app or by a restore).
        void this.refreshPresets()
          .then(() => this.emit('presets'))
          .catch(() => {});
      }
      this.presetsModified = pmt;
    }
  }

  private applyState(raw: RawState) {
    const segs = Array.isArray(raw.seg) ? raw.seg : [];
    this.segIds = segs.map((s, i) => (typeof s.id === 'number' ? s.id : i));
    const main = segs.find((s) => s.id === raw.mainseg) ?? segs[0];
    const st: ControllerLiveState = {
      on: raw.on ?? false,
      bri: raw.bri ?? 0,
      ps: typeof raw.ps === 'number' ? raw.ps : -1,
      pl: typeof raw.pl === 'number' ? raw.pl : -1,
      segCount: segs.length,
      look: lookFromWled(raw, main),
    };
    this.decorateNames(st);
    this.state = st;
    this.stateAt = Date.now();
    this.emit('state', st);
    this.emit('change');
  }

  private decorateNames(st: ControllerLiveState) {
    st.fxName = this.effects[st.look.fx];
    st.palName = this.palettes[st.look.pal];
  }
}
