// MQTT bridge, for Home Assistant and other home automation.
//
//   <prefix>/status            "online" / "offline" (retained, offline is the last will)
//   <prefix>/<group id>/state  JSON state of a group's show (retained, published on change)
//   <prefix>/<group id>/set    commands: start, stop, lights-off, pause, resume, next, prev
//
// With Home Assistant discovery on, each group shows up in Home Assistant as a
// device with a Show switch, Pause/Resume/Next/Lights off buttons and status sensors.

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import { mapPreset } from '../shared/presets.js';
import { stepsOf } from '../shared/seasons.js';
import type { Group, GroupRuntime, MqttSettings } from '../shared/types.js';
import type { EventLog } from './log.js';
import type { Store } from './store.js';

const HA_PREFIX = 'homeassistant';
/** A broker that stops answering mustn't hold up a reconnect or shutdown for longer than this. */
const DISCONNECT_TIMEOUT_MS = 2000;
const COMMANDS = ['start', 'stop', 'lights-off', 'pause', 'resume', 'next', 'prev'] as const;
type Command = (typeof COMMANDS)[number];

export interface ShowControl extends EventEmitter {
  runtime(): Record<string, GroupRuntime>;
  startNow(groupId: string): void;
  stopNow(groupId: string): void;
  lightsOff(groupId: string): void;
  hold(groupId: string, reason: string, opts?: { manual?: boolean }): void;
  resume(groupId: string): void;
  skip(groupId: string, opts: { delta?: number }): void;
}

interface DeviceSource {
  get(id: string): { online: boolean; wrongDevice?: string | null; presets: { id: number; name: string }[] } | undefined;
}

const NO_BROKER = "Can't connect to the broker. Check the address and port, and that the broker is running.";

/** What a failed connection means, in place of "connect ECONNREFUSED" or, for a name with two addresses, no text at all. */
function brokerProblem(err: Error & { code?: string | number }, hasLogin: boolean): string {
  const { code, message } = err;
  if (code === 4 || code === 5 || code === 134 || code === 135) return hasLogin ? 'The broker refused the user name or password.' : 'The broker needs a user name and password.';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return "Can't find the broker on the network. Check its address.";
  if (message === 'connack timeout' || (typeof code === 'string' && /^E(CONN|HOST|NET|TIMEDOUT|PIPE)/.test(code))) return NO_BROKER;
  return message || NO_BROKER;
}

type ConnectFn = (url: string, opts: IClientOptions) => MqttClient;

/** The Home Assistant entities published for each group. */
const ENTITIES = [
  { component: 'switch', key: 'show', name: 'Show', extra: { value_template: "{{ 'ON' if value_json.showing else 'OFF' }}", payload_on: 'start', payload_off: 'stop', icon: 'mdi:string-lights' } },
  { component: 'button', key: 'pause', name: 'Pause', extra: { payload_press: 'pause', icon: 'mdi:pause' } },
  { component: 'button', key: 'resume', name: 'Resume', extra: { payload_press: 'resume', icon: 'mdi:play' } },
  { component: 'button', key: 'next', name: 'Next step', extra: { payload_press: 'next', icon: 'mdi:skip-next' } },
  { component: 'button', key: 'lights_off', name: 'Lights off', extra: { payload_press: 'lights-off', icon: 'mdi:lightbulb-off' } },
  { component: 'sensor', key: 'phase', name: 'Status', extra: { value_template: '{{ value_json.phase }}', icon: 'mdi:information-outline' } },
  { component: 'sensor', key: 'season', name: 'Season', extra: { value_template: "{{ value_json.season or 'Everyday' }}", icon: 'mdi:calendar-star' } },
  { component: 'sensor', key: 'preset', name: 'Scene', extra: { value_template: "{{ value_json.preset_name or 'none' }}", icon: 'mdi:palette' } },
  { component: 'sensor', key: 'online', name: 'Controllers online', extra: { value_template: '{{ value_json.online }}', unit_of_measurement: 'controllers', icon: 'mdi:lan-connect' } },
] as const;

export class MqttBridge extends EventEmitter {
  connected = false;
  error: string | null = null;
  private client: MqttClient | null = null;
  private cfgKey = '';
  private prefix = '';
  /** Last payload per state topic, so only changes are published. */
  private lastState = new Map<string, string>();
  /** Group id → "name" of the discovery config last published. */
  private discovered = new Map<string, string>();
  private warned = new Set<string>();
  /** Bumped on every connect/stop, so an older connect() that resumes late gives up. */
  private generation = 0;
  private stopped = false;

  constructor(
    private store: Store,
    private shows: ShowControl,
    private devices: DeviceSource,
    private log: EventLog,
    private connectFn: ConnectFn = mqtt.connect,
  ) {
    super();
  }

  start() {
    this.stopped = false;
    this.store.on('change', this.sync);
    this.shows.on('tick', this.publishStates);
    this.sync();
  }

  async stop() {
    this.stopped = true;
    this.generation++;
    this.store.off('change', this.sync);
    this.shows.off('tick', this.publishStates);
    await this.disconnect();
  }

  private get cfg(): MqttSettings {
    return this.store.data.settings.mqtt;
  }

  /** Settings or groups changed: reconnect if the broker settings changed, else update discovery. */
  private sync = () => {
    const key = JSON.stringify([this.cfg.url, this.cfg.username, this.cfg.password, this.cfg.prefix]);
    if (key !== this.cfgKey) {
      this.cfgKey = key;
      void this.connect();
      return;
    }
    if (this.connected) this.publishDiscovery();
  };

  private async connect() {
    const gen = ++this.generation;
    await this.disconnect();
    // Settings changed again (or we were stopped) while the old link closed: that call wins.
    if (gen !== this.generation || this.stopped) return;
    const cfg = this.cfg;
    this.error = null;
    if (!cfg.url) {
      this.emit('change');
      return;
    }
    this.prefix = cfg.prefix;
    const status = `${cfg.prefix}/status`;
    const client = this.connectFn(cfg.url, {
      clientId: `wled-conductor-${randomBytes(4).toString('hex')}`,
      // MQTT can't send a password without a user name; with none at all, the library would drop the connection without an error.
      username: cfg.username || (cfg.password ? '' : undefined),
      password: cfg.password || undefined,
      reconnectPeriod: 5000,
      // Also after a refused login: a broker that is starting up can refuse at first.
      reconnectOnConnackError: true,
      connectTimeout: 10_000,
      will: { topic: status, payload: Buffer.from('offline'), retain: true, qos: 1 },
    });
    this.client = client;
    this.warned.clear();
    const login = !!cfg.username || !!cfg.password || !!new URL(cfg.url).username;
    /** Whether this try has said what is wrong. */
    let told = false;
    client.on('reconnect', () => (told = false));
    client.on('connect', () => {
      if (this.client !== client) return;
      this.connected = true;
      this.error = null;
      this.warned.clear();
      this.log.info(`Connected to the MQTT broker (${redact(cfg.url!)})`);
      client.publish(status, 'online', { retain: true, qos: 1 });
      client.subscribe([`${cfg.prefix}/+/set`, `${HA_PREFIX}/status`]);
      this.lastState.clear();
      this.discovered.clear();
      this.publishDiscovery();
      this.publishStates();
      this.emit('change');
    });
    client.on('close', () => {
      if (this.client !== client) return;
      if (this.connected) this.log.warn('Lost the connection to the MQTT broker; retrying');
      // Never connected, and closed without an error: it would seem to be connecting forever.
      else if (!told) this.failed(NO_BROKER, 'closed without an answer');
      told = true;
      this.connected = false;
      this.emit('change');
    });
    client.on('error', (err) => {
      if (this.client !== client) return;
      told = true;
      this.failed(brokerProblem(err, login), err.message || String((err as { code?: unknown }).code ?? ''));
      this.emit('change');
    });
    client.on('message', (topic, payload) => {
      if (this.client === client) this.onMessage(topic, payload.toString('utf8'));
    });
  }

  /** @param detail the library's own words, for the log */
  private failed(problem: string, detail: string) {
    this.error = problem;
    const line = !detail || detail === problem ? problem : `${problem} (${detail})`;
    if (!this.warned.has(line) && this.warned.size < 20) this.log.warn(`MQTT: ${line}`);
    this.warned.add(line);
  }

  private async disconnect() {
    const client = this.client;
    if (!client) return;
    this.client = null;
    const wasConnected = this.connected;
    this.connected = false;
    const graceful = (async () => {
      if (wasConnected) {
        // A clean disconnect doesn't send the last will, so say "offline" ourselves.
        await new Promise<void>((r) => client.publish(`${this.prefix}/status`, 'offline', { retain: true, qos: 1 }, () => r()));
      }
      await new Promise<void>((r) => client.end(false, {}, () => r()));
    })();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([
      graceful.then(() => false),
      new Promise<boolean>((r) => (timer = setTimeout(() => r(true), DISCONNECT_TIMEOUT_MS))),
    ]);
    clearTimeout(timer);
    // The broker stopped answering: drop the connection without waiting.
    if (timedOut) await new Promise<void>((r) => client.end(true, {}, () => r()));
  }

  private onMessage(topic: string, text: string) {
    if (topic === `${HA_PREFIX}/status`) {
      // Home Assistant restarted: send discovery and state again.
      if (text === 'online') {
        this.discovered.clear();
        this.lastState.clear();
        this.publishDiscovery();
        this.publishStates();
      }
      return;
    }
    const m = new RegExp(`^${escapeRe(this.prefix)}/([^/]+)/set$`).exec(topic);
    if (!m) return;
    const g = this.store.data.groups.find((x) => x.id === m[1]);
    if (!g) return;
    let cmd = text.trim().toLowerCase();
    try {
      const j = JSON.parse(text);
      if (j && typeof j === 'object' && typeof j.action === 'string') cmd = j.action.toLowerCase();
    } catch {
      // plain text command
    }
    if (cmd === 'on') cmd = 'start';
    if (cmd === 'off') cmd = 'stop';
    if (!COMMANDS.includes(cmd as Command)) {
      this.log.warn(`MQTT: unknown command "${cmd.slice(0, 40)}" for ${g.name} (use ${COMMANDS.join(', ')})`);
      return;
    }
    try {
      this.run(g, cmd as Command);
      this.log.info(`${g.name}: ${cmd} (from MQTT)`);
    } catch (err) {
      this.log.warn(`${g.name}: MQTT ${cmd} failed: ${(err as Error).message}`);
    }
  }

  private run(g: Group, cmd: Command) {
    switch (cmd) {
      case 'start':
        return this.shows.startNow(g.id);
      case 'stop':
        return this.shows.stopNow(g.id);
      case 'lights-off':
        return this.shows.lightsOff(g.id);
      case 'pause':
        return this.shows.hold(g.id, 'Paused from MQTT');
      case 'resume':
        return this.shows.resume(g.id);
      case 'next':
        return this.shows.skip(g.id, { delta: 1 });
      case 'prev':
        return this.shows.skip(g.id, { delta: -1 });
    }
  }

  /** Publish each group's state when it changed. */
  private publishStates = () => {
    const client = this.client;
    if (!client || !this.connected) return;
    const rt = this.shows.runtime();
    for (const g of this.store.data.groups) {
      const r = rt[g.id];
      if (!r) continue;
      const online = g.controllerIds.filter((id) => this.devices.get(id)?.online && !this.devices.get(id)?.wrongDevice).length;
      const presetName =
        r.presetId == null
          ? null
          : (g.controllerIds
              .map((id) => this.devices.get(id)?.presets.find((p) => p.id === mapPreset(g.presetMap, id, r.presetId!))?.name)
              .find(Boolean) ?? `Preset ${r.presetId}`);
      const state = {
        phase: r.phase,
        // A rehearsal in the middle of a show doesn't end it (for automations that react to the show stopping).
        showing: r.inShow,
        paused: r.phase === 'hold',
        enabled: g.enabled,
        step: r.stepIndex == null ? null : r.stepIndex + 1,
        steps: stepsOf(g, r.seasonId).length,
        season: g.seasons.find((x) => x.id === r.seasonId)?.name ?? null,
        preset: r.presetId,
        preset_name: presetName,
        show_ends: r.windowEnd,
        next_show: r.nextStart,
        online,
        controllers: g.controllerIds.length,
      };
      const topic = `${this.prefix}/${g.id}/state`;
      const payload = JSON.stringify(state);
      if (this.lastState.get(topic) === payload) continue;
      this.lastState.set(topic, payload);
      client.publish(topic, payload, { retain: true, qos: 0 });
    }
  };

  /** Home Assistant discovery: add/rename devices for groups, remove deleted ones. */
  private publishDiscovery() {
    const client = this.client;
    if (!client || !this.connected) return;
    const want = new Map(this.cfg.homeAssistant ? this.store.data.groups.map((g) => [g.id, g.name]) : []);
    for (const [id, name] of want) {
      if (this.discovered.get(id) === name) continue;
      for (const e of ENTITIES) {
        const config = {
          name: e.name,
          unique_id: `wledc_${id}_${e.key}`,
          object_id: `wled_conductor_${slug(name)}_${e.key}`,
          availability_topic: `${this.prefix}/status`,
          ...(e.component === 'button' || e.component === 'switch' ? { command_topic: `${this.prefix}/${id}/set` } : {}),
          ...(e.component !== 'button' ? { state_topic: `${this.prefix}/${id}/state` } : {}),
          ...e.extra,
          device: { identifiers: [`wledc_${id}`], name: `${name} lights`, manufacturer: 'WLED Conductor', model: 'Show group' },
        };
        client.publish(`${HA_PREFIX}/${e.component}/wledc_${id}/${e.key}/config`, JSON.stringify(config), { retain: true, qos: 1 });
      }
      this.discovered.set(id, name);
    }
    for (const id of [...this.discovered.keys()]) {
      if (want.has(id)) continue;
      // An empty retained config removes the entity from Home Assistant.
      for (const e of ENTITIES) client.publish(`${HA_PREFIX}/${e.component}/wledc_${id}/${e.key}/config`, '', { retain: true, qos: 1 });
      this.discovered.delete(id);
    }
    this.clearDeletedStates();
  }

  /** A deleted group's retained state is cleared (turning discovery off keeps the others for other tools). */
  private clearDeletedStates() {
    const client = this.client;
    if (!client || !this.connected) return;
    const topics = new Set(this.store.data.groups.map((g) => `${this.prefix}/${g.id}/state`));
    for (const topic of [...this.lastState.keys()]) {
      if (topics.has(topic)) continue;
      client.publish(topic, '', { retain: true, qos: 0 });
      this.lastState.delete(topic);
    }
  }
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') || 'group';
/** The broker address without a user name, password or query, for log lines. */
const redact = (url: string) => url.replace(/\/\/[^@/]*@/, '//').replace(/[?#].*$/, '');
