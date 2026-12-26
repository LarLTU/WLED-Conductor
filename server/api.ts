// REST API + live WebSocket feed for the web UI.

import { randomUUID } from 'node:crypto';
import fastifyWebsocket from '@fastify/websocket';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { comparePreset, type CompareResult, type CompareSource } from '../shared/compare.js';
import { sanitizePatch } from '../shared/look.js';
import { mapPreset, validPreset } from '../shared/presets.js';
import { DEFAULT_SCHEDULE, type Catalog, type Controller, type Group, type LiveMessage, type Snapshot, type UpcomingNight, type ConfigCheck } from '../shared/types.js';
import { localZone } from '../shared/tz.js';
import { maskAlerts, maskMqtt } from '../shared/mask.js';
import { telegramToken } from '../shared/telegram.js';
import { type Alerts, findTelegramChats } from './alerts.js';
import { type Auth, hostAllowed, hostName, SESSION_COOKIE } from './auth.js';
import type { Backups } from './backups.js';
import { type Conductor, REHEARSAL_STEP_SEC } from './conductor.js';
import type { Devices } from './devices.js';
import { Discovery, localPrefixes } from './discovery.js';
import type { EventLog } from './log.js';
import type { MqttBridge } from './mqtt.js';
import { appZone, computeWindow, scheduled, upcomingNights } from './schedule.js';
import { normMac } from './follow.js';
import type { Audit } from './audit.js';
import type { Health } from './health.js';
import { energyTotals } from '../shared/power.js';
import { showNights } from '../shared/report.js';
import type { Store } from './store.js';
import * as v from './validate.js';
import { BadRequest } from './validate.js';
import { exportSetup, parseSetup } from './setup.js';
import { getJson, normalizeHost, playlistToSteps, postState, replyCutOff, uploadFile, uploadProblem, WledHttpError, type RawPresets } from './wled/client.js';

export interface Ctx {
  store: Store;
  devices: Devices;
  conductor: Conductor;
  discovery: Discovery;
  backups: Backups;
  log: EventLog;
  alerts: Alerts;
  mqtt?: MqttBridge;
  /** WLED settings check; absent in some tests. */
  audit?: Audit;
  /** Controller health figures; absent in some tests. */
  health?: Health;
  version: string;
  /** Extra origins (e.g. "https://lights.example.com") allowed to use the API, for reverse proxies that rewrite Host. */
  allowedOrigins?: string[];
  /** Domain names this server may be reached as, besides IPs and local names ("*" = any). */
  allowedHosts?: string[];
  /** Optional password. */
  auth?: Auth;
}

/**
 * The most bytes the live feed takes in one message. The page only listens and never
 * sends any, and without a limit one message could fill the memory of a small computer.
 */
export const MAX_LIVE_MESSAGE = 4096;

/** API paths that work without signing in. */
const PUBLIC_PATHS = new Set(['/api/health', '/api/session', '/api/login', '/api/logout']);

/**
 * The path the router matched. The router decodes the URL, so checks on the raw
 * text could be dodged with "/%61pi/…" or an absolute-form request line
 * ("GET http://host/api/…"). Unmatched requests fall back to the decoded path.
 */
function routePath(req: FastifyRequest): string {
  const matched = req.routeOptions?.url;
  if (matched) return matched;
  let p = req.url;
  try {
    p = new URL(p, 'http://localhost').pathname;
  } catch {
    p = p.split('?')[0];
  }
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

class NotFound extends Error {
  statusCode = 404;
}

export function buildSnapshot(ctx: Ctx): Snapshot {
  const { store, devices, conductor, discovery, log } = ctx;
  return {
    controllers: store.data.controllers,
    statuses: devices.statuses(),
    groups: store.data.groups,
    runtime: conductor.runtime(),
    discovered: discovery.list(store.data.controllers),
    // Alert and MQTT secrets never go to the browser.
    settings: { ...store.data.settings, alerts: maskAlerts(store.data.settings.alerts), mqtt: maskMqtt(store.data.settings.mqtt) },
    sun: sunInfo(store),
    log: log.entries.slice(-150),
    lastProblem: log.problems[log.problems.length - 1]?.at ?? null,
    history: showNights(store.data.history).slice(-30).reverse(),
    energy: energyTotals(store.data.history),
    audit: ctx.audit?.results ?? {},
    health: ctx.health?.summary() ?? {},
    discovery: { enabled: discovery.enabled, scanning: discovery.scanning, subnets: localPrefixes() },
    mqtt: { connected: !!ctx.mqtt?.connected, error: ctx.mqtt?.error ?? null },
    server: { version: ctx.version, timezone: localZone(), notice: ctx.store.loadProblem },
  };
}

/** A preset without segment positions, so it applies to another controller's own segments. */
function lookOnly(preset: Record<string, unknown>): Record<string, unknown> {
  const copy = structuredClone(preset);
  const strip = (seg: unknown) => {
    if (!seg || typeof seg !== 'object') return seg;
    const { start: _a, stop: _b, len: _c, startY: _d, stopY: _e, ...rest } = seg as Record<string, unknown>;
    return rest;
  };
  if (Array.isArray(copy.seg)) copy.seg = copy.seg.map(strip);
  else if (copy.seg && typeof copy.seg === 'object') copy.seg = strip(copy.seg);
  return copy;
}

function sunInfo(store: Store): Snapshot['sun'] {
  const sched = { ...DEFAULT_SCHEDULE, mode: 'sun' as const };
  const r = computeWindow(sched, store.data.settings, new Date());
  const w = r.current ?? r.next;
  return w && w.end ? { sunset: w.start.toISOString(), sunrise: w.end.toISOString() } : null;
}

export async function registerApi(app: FastifyInstance, ctx: Ctx) {
  const { store, devices, conductor, discovery, backups, log } = ctx;
  await app.register(fastifyWebsocket, {
    // closeTimeout: how long a browser that went to sleep can hold up stopping the conductor (ms). The default is
    // 30 s, and Docker kills it after 10. (Spread in, because @types/ws doesn't know this option yet.)
    options: { maxPayload: MAX_LIVE_MESSAGE, ...{ closeTimeout: 2000 } },
    errorHandler: (err: Error & { code?: string }, socket, req) => {
      // WS_ERR_…: the other side sent something too large or malformed. That is no fault here, so it stays out of the usual log.
      if (err.code?.startsWith('WS_ERR_')) req.log.debug(err);
      else req.log.error(err);
      socket.terminate();
    },
  });

  // ---------------------------------------------------------------- host allow-list and password
  const originHosts = (ctx.allowedOrigins ?? []).flatMap((o) => {
    try {
      return [new URL(o.trim()).hostname.toLowerCase()];
    } catch {
      return [];
    }
  });
  const hostsOk = new Set([...(ctx.allowedHosts ?? []).map((h) => (h.trim() === '*' ? '*' : hostName(h))), ...originHosts]);
  const warnedHosts = new Set<string>();
  const auth = ctx.auth;
  app.addHook('onRequest', async (req, reply) => {
    if (!hostAllowed(req.headers.host, hostsOk)) {
      const h = hostName(req.headers.host ?? '');
      if (!warnedHosts.has(h) && warnedHosts.size < 20) {
        warnedHosts.add(h);
        log.warn(`Refused a request for ${h}. If that is the address you use for the conductor, add it to ALLOWED_HOSTS.`);
      }
      return reply
        .code(403)
        .type('text/plain')
        .send(`This server isn't set up to be reached as ${h}. If that is your address for it, add ${h} to the ALLOWED_HOSTS setting and restart.`);
    }
    const p = routePath(req);
    if (auth?.enabled && p.startsWith('/api/') && !PUBLIC_PATHS.has(p) && !auth.check(req.headers, req.ip)) {
      return reply.code(401).send({ error: 'Sign in first', signIn: true });
    }
  });

  // ---------------------------------------------------------------- same-origin guard
  // The UI has no login, so at least make sure other web pages open in a browser
  // on the LAN can't drive the lights or read the live feed. Browsers send Origin
  // on cross-site requests and WebSocket upgrades; curl and scripts don't, and are allowed.
  const allowed = new Set((ctx.allowedOrigins ?? []).map((o) => o.trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean));
  const sameOrigin = (origin: string | undefined, host: string | undefined, fwdHost: string | string[] | undefined) => {
    if (!origin) return true;
    if (allowed.has(origin.toLowerCase())) return true;
    let o: URL;
    try {
      o = new URL(origin);
    } catch {
      return false;
    }
    const hosts = [host, ...(Array.isArray(fwdHost) ? fwdHost : fwdHost ? [fwdHost] : [])].filter(Boolean).map((h) => h!.toLowerCase());
    return hosts.includes(o.host.toLowerCase());
  };
  app.addHook('onRequest', async (req, reply) => {
    const p = routePath(req);
    if (!p.startsWith('/api/')) return;
    const guarded = (req.method !== 'GET' && req.method !== 'HEAD') || p === '/api/live';
    if (guarded && !sameOrigin(req.headers.origin, req.headers.host, req.headers['x-forwarded-host'])) {
      return reply.code(403).send({ error: 'Request from another site refused. If you use a reverse proxy, set ALLOWED_ORIGINS.' });
    }
  });

  // ---------------------------------------------------------------- live feed
  /** Each open page, and how far it is with what it was sent. */
  const viewers = new Map<WebSocket, { sending: boolean; behind: boolean }>();
  let lastJson = '';
  /** Someone opened the page since then, so not everyone was last sent `lastJson`. */
  let opened = false;
  let pending: NodeJS.Timeout | null = null;
  /**
   * Send a snapshot, unless the last one is still on its way: then the viewer gets the newest one after that.
   * So for a page that stops reading (a phone asleep), one snapshot waits in memory, not all of them.
   */
  const show = (socket: WebSocket, json: string) => {
    const viewer = viewers.get(socket);
    if (!viewer || socket.readyState !== socket.OPEN) return;
    viewer.behind = viewer.sending;
    if (viewer.sending) return;
    viewer.sending = true;
    socket.send(json, (err) => {
      viewer.sending = false;
      if (!err && viewer.behind) show(socket, lastJson);
    });
  };
  const broadcast = () => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      if (viewers.size === 0) return;
      const msg: LiveMessage = { type: 'snapshot', data: buildSnapshot(ctx) };
      const json = JSON.stringify(msg);
      if (json === lastJson && !opened) return;
      lastJson = json;
      opened = false;
      for (const s of viewers.keys()) show(s, json);
    }, 150);
  };
  for (const src of [store, devices, conductor, discovery, log, ...(ctx.mqtt ? [ctx.mqtt] : []), ...(ctx.audit ? [ctx.audit] : []), ...(ctx.health ? [ctx.health] : [])]) src.on('change', broadcast);

  app.get('/api/live', { websocket: true }, (socket) => {
    // First, because it can fail: then the plugin closes the socket, and it must not stay in the list.
    const json = JSON.stringify({ type: 'snapshot', data: buildSnapshot(ctx) } satisfies LiveMessage);
    viewers.set(socket, { sending: false, behind: false });
    opened = true;
    socket.on('close', () => viewers.delete(socket));
    socket.on('error', () => viewers.delete(socket));
    show(socket, json);
  });

  app.get('/api/snapshot', async () => buildSnapshot(ctx));
  /** The latest warnings and errors, going back further than the log in the snapshot. Oldest first. */
  app.get('/api/log/problems', async () => log.problems);
  app.get('/api/health', async (_req, reply) => {
    // Unhealthy if the show engine has stopped ticking (it runs every second).
    const age = Date.now() - conductor.lastTickAt;
    if (age > 15_000) return reply.code(503).send({ ok: false, error: `show engine has not run for ${Math.round(age / 1000)} s`, version: ctx.version });
    return { ok: true, version: ctx.version };
  });

  app.get('/api/session', async (req) => ({ passwordRequired: !!auth?.enabled, signedIn: !auth?.enabled || auth.check(req.headers, req.ip) }));

  app.post<{ Body: { password?: unknown } }>('/api/login', async (req, reply) => {
    if (!auth?.enabled) return { ok: true };
    const token = auth.login(req.body?.password, req.ip);
    if (!token) {
      log.warn(`Wrong password from ${req.ip}`);
      return reply.code(401).send({ error: 'Wrong password' });
    }
    const https = req.protocol === 'https' || String(req.headers['x-forwarded-proto'] ?? '').startsWith('https');
    reply.header('Set-Cookie', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${https ? '; Secure' : ''}`);
    return { ok: true };
  });

  app.post('/api/logout', async (_req, reply) => {
    reply.header('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
    return { ok: true };
  });

  app.post('/api/notice/dismiss', async () => {
    store.loadProblem = null;
    store.emit('change');
    return { ok: true };
  });

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const code = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (code >= 500) app.log.error(err);
    reply.code(code).send({ error: err.message });
  });

  const findController = (id: string): Controller => {
    const c = store.data.controllers.find((x) => x.id === id);
    if (!c) throw new NotFound('Controller not found');
    return c;
  };
  const findGroup = (id: string): Group => {
    const g = store.data.groups.find((x) => x.id === id);
    if (!g) throw new NotFound('Group not found');
    return g;
  };
  const conn = (id: string) => {
    const c = devices.get(id);
    if (!c) throw new NotFound('Controller not found');
    return c;
  };
  /** Refuse to change (or back up) another device that answers at a controller's address. */
  const notWrong = (c: Controller, from?: Controller) => {
    for (const x of from ? [c, from] : [c]) {
      if (devices.get(x.id)?.wrongDevice) throw new BadRequest(`A different WLED controller answers at ${x.name}'s address, so it is left alone. Open ${x.name} on the Controllers tab to sort it out.`);
    }
  };
  const groupOf = (controllerId: string) => store.data.groups.find((g) => g.controllerIds.includes(controllerId));

  // ---------------------------------------------------------------- controllers
  app.post<{ Body: { host?: unknown; name?: unknown } }>('/api/controllers', async (req) => {
    const host = typeof req.body?.host === 'string' ? normalizeHost(req.body.host) : null;
    if (!host) throw new BadRequest('Enter an IP address or hostname, like 192.168.1.50');
    if (store.data.controllers.some((c) => c.host === host)) throw new BadRequest(`${host} is already added`);
    let info: { name?: string; mac?: string; ver?: string };
    try {
      info = await getJson(host, '/json/info', 4000);
    } catch (err) {
      throw new BadRequest(`Couldn't reach a WLED controller at ${host}. ${(err as Error).message.replace(`${host}: `, '')}`);
    }
    if (!info || typeof info.ver !== 'string') throw new BadRequest(`${host} answered, but it doesn't look like WLED`);
    if (info.mac && store.data.controllers.some((c) => c.mac === info.mac)) {
      throw new BadRequest(`That controller is already added under another address`);
    }
    const controller: Controller = {
      id: randomUUID(),
      name: req.body?.name !== undefined && req.body.name !== '' ? v.name(req.body.name) : info.name || host,
      host,
      mac: info.mac,
      addedAt: new Date().toISOString(),
    };
    store.update((d) => d.controllers.push(controller));
    devices.sync();
    log.info(`Added controller ${controller.name} (${host})`);
    // Keep a copy of what was on it before the conductor ever touched it.
    backups.take(controller.id, host).catch((e) => log.warn(`Initial backup of ${controller.name} failed: ${(e as Error).message}`));
    return controller;
  });

  app.patch<{ Params: { id: string }; Body: { name?: unknown; host?: unknown; volts?: unknown; acceptDevice?: unknown } }>('/api/controllers/:id', async (req) => {
    const c = findController(req.params.id);
    const patch: Partial<Controller> = {};
    if (req.body?.name !== undefined) patch.name = v.name(req.body.name);
    if (req.body?.volts !== undefined) patch.volts = v.volts(req.body.volts);
    if (req.body?.host !== undefined) {
      const host = typeof req.body.host === 'string' ? normalizeHost(req.body.host) : null;
      if (!host) throw new BadRequest('Enter an IP address or hostname');
      if (host !== c.host) {
        if (store.data.controllers.some((x) => x.host === host && x.id !== c.id)) throw new BadRequest(`${host} is already added`);
        patch.host = host;
        // A new address learns the MAC of whatever controller answers there when it connects.
        patch.mac = undefined;
      }
    }
    if (req.body?.acceptDevice === true) {
      if (patch.host) throw new BadRequest('Change the address and accept the controller there separately');
      // The controller now answering at this address replaces the one it was added with (it was swapped for another).
      const mac = normMac(devices.get(c.id)?.info?.mac);
      if (!mac || !devices.get(c.id)?.online) throw new BadRequest(`${c.name} isn't online`);
      const other = store.data.controllers.find((x) => x.id !== c.id && normMac(x.mac) === mac);
      if (other) throw new BadRequest(`That controller is already added as ${other.name}`);
      patch.mac = devices.get(c.id)!.info!.mac;
      log.info(`${c.name}: now the controller with MAC ${mac}`);
    }
    store.update(() => {
      Object.assign(c, patch);
      if (c.mac === undefined) delete c.mac;
    });
    // Another device now (a new address, or a replacement): its restarts and signal start afresh.
    if (patch.host || req.body?.acceptDevice === true) ctx.health?.resetController(c.id);
    devices.sync();
    devices.checkMac(c.id);
    return c;
  });

  app.delete<{ Params: { id: string } }>('/api/controllers/:id', async (req) => {
    const c = findController(req.params.id);
    store.update((d) => {
      d.controllers = d.controllers.filter((x) => x.id !== c.id);
      for (const g of d.groups) g.controllerIds = g.controllerIds.filter((id) => id !== c.id);
    });
    devices.sync();
    log.info(`Removed controller ${c.name}`);
    return { ok: true };
  });

  /** Direct control of one controller (on/off, brightness, preset). */
  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>('/api/controllers/:id/state', async (req) => {
    findController(req.params.id);
    const body: Record<string, unknown> = {};
    const b = req.body ?? {};
    if (typeof b.on === 'boolean') body.on = b.on;
    if (b.bri !== undefined) body.bri = sanitizePatch({ bri: b.bri }).bri;
    if (b.ps !== undefined) {
      body.ps = v.presetId(b.ps);
      body.on = true;
    }
    if (Object.keys(body).length === 0) throw new BadRequest('Nothing to change');
    notWrong(findController(req.params.id));
    const g = groupOf(req.params.id);
    const rt = g ? conductor.runtime()[g.id] : null;
    // Also when already on hold: restarts the resume timer and ends a Stop's "keep the lights off".
    if (g && rt && (rt.phase === 'show' || rt.phase === 'off' || rt.phase === 'hold' || rt.phase === 'rehearsal')) conductor.hold(g.id, `Manual control of ${devices.nameOf(req.params.id)}`, { manual: body.on !== false });
    await conn(req.params.id).send({ ...body, udpn: { nn: true } });
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/controllers/:id/refresh-presets', async (req) => {
    notWrong(findController(req.params.id));
    return conn(req.params.id).refreshPresets();
  });

  app.get<{ Params: { id: string } }>('/api/controllers/:id/presets', async (req) => {
    notWrong(findController(req.params.id));
    const c = conn(req.params.id);
    if (!c.rawPresets) await c.refreshPresets();
    return c.rawPresets ?? {};
  });

  app.get<{ Params: { id: string } }>('/api/controllers/:id/location', async (req) => {
    const c = findController(req.params.id);
    const cfg = await getJson<{ if?: { ntp?: { lt?: number; ln?: number } } }>(c.host, '/json/cfg', 5000);
    const lt = cfg?.if?.ntp?.lt;
    const ln = cfg?.if?.ntp?.ln;
    if (typeof lt !== 'number' || typeof ln !== 'number' || (lt === 0 && ln === 0)) {
      throw new BadRequest(`${c.name} has no location set (Config → Time & Macros)`);
    }
    return { latitude: lt, longitude: ln };
  });

  // ---------------------------------------------------------------- backups
  app.get<{ Params: { id: string } }>('/api/controllers/:id/backups', async (req) => {
    findController(req.params.id);
    return backups.list(req.params.id);
  });

  app.post<{ Params: { id: string } }>('/api/controllers/:id/backups', async (req) => {
    const c = findController(req.params.id);
    notWrong(c);
    const res = await backups.take(c.id, c.host).catch((e: Error) => {
      throw new BadRequest(`Backup failed: ${e.message}`);
    });
    log.info(`Backed up ${c.name}${res.saved.length ? ` (${res.saved.join(' + ')})` : ' (no changes since last backup)'}`);
    return res;
  });

  app.get<{ Params: { id: string; backupId: string } }>('/api/controllers/:id/backups/:backupId', async (req, reply: FastifyReply) => {
    const c = findController(req.params.id);
    const text = await backups.read(c.id, req.params.backupId).catch(() => {
      throw new NotFound('Backup not found');
    });
    const kind = req.params.backupId.endsWith('cfg') ? 'cfg' : 'presets';
    const safe = c.name.replace(/[^a-z0-9_-]+/gi, '_');
    reply.header('Content-Type', 'application/json');
    reply.header('Content-Disposition', `attachment; filename="wled_${kind}_${safe}_${req.params.backupId.slice(0, 15)}.json"`);
    return text;
  });

  /** Restore presets.json from a stored backup or from uploaded JSON. */
  app.post<{ Params: { id: string }; Body: { backupId?: unknown; content?: unknown } }>(
    '/api/controllers/:id/restore-presets',
    { bodyLimit: 2 * 1024 * 1024 },
    async (req) => {
      const c = findController(req.params.id);
      notWrong(c);
      let text: string;
      if (typeof req.body?.backupId === 'string') {
        if (!req.body.backupId.endsWith('-presets')) throw new BadRequest('That backup is not a presets file');
        text = await backups.read(c.id, req.body.backupId);
      } else if (typeof req.body?.content === 'string') {
        text = req.body.content;
      } else throw new BadRequest('Choose a backup or a file');
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new BadRequest('That file is not valid JSON');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BadRequest("That doesn't look like a WLED presets file");
      // Safety net: back up what's there now before overwriting it.
      await backups.take(c.id, c.host).catch((e: Error) => {
        throw new BadRequest(`Couldn't back up current presets first, so nothing was changed: ${e.message}`);
      });
      await uploadFile(c.host, '/presets.json', JSON.stringify(parsed)).catch((e: Error) => {
        throw new BadRequest(`Upload to ${c.name} failed: ${uploadProblem(c.host, e)}`);
      });
      log.info(`Restored presets on ${c.name}`);
      await new Promise((r) => setTimeout(r, 800));
      return conn(c.id).refreshPresets().catch(() => []);
    },
  );

  /**
   * Copy one preset from another controller. The look (effect, colors,
   * palette, speed…) is copied; segment positions are left out so it fits the
   * target's own LED layout. The target's presets are backed up first.
   */
  app.post<{ Params: { id: string }; Body: { fromControllerId?: unknown; fromPresetId?: unknown; toPresetId?: unknown } }>(
    '/api/controllers/:id/copy-preset',
    async (req) => {
      const to = findController(req.params.id);
      if (typeof req.body?.fromControllerId !== 'string') throw new BadRequest('Choose the controller to copy from');
      const from = findController(req.body.fromControllerId);
      if (from.id === to.id) throw new BadRequest('Choose a different controller to copy from');
      notWrong(to, from);
      const fromId = v.presetId(req.body?.fromPresetId, 'Preset to copy');
      const toId = v.presetId(req.body?.toPresetId, 'Preset number to save as');
      const source = await getJson<RawPresets>(from.host, '/presets.json', 5000).catch((e: Error) => {
        throw new BadRequest(`Couldn't read ${from.name}'s presets: ${e.message}`);
      });
      if (!source || typeof source !== 'object' || Array.isArray(source)) throw new BadRequest(`${from.name} sent presets that couldn't be read`);
      const preset = Object.hasOwn(source, String(fromId)) ? source[String(fromId)] : undefined;
      if (!preset || typeof preset !== 'object' || Array.isArray(preset) || Object.keys(preset).length === 0) {
        throw new BadRequest(`${from.name} has no preset ${fromId}`);
      }
      if ('playlist' in preset) throw new BadRequest(`Preset ${fromId} on ${from.name} is a playlist; copy the presets it plays instead`);
      // Read the target fresh, so recent edits on it aren't lost.
      const target = await getJson<RawPresets>(to.host, '/presets.json', 5000).catch((e: Error) => {
        throw new BadRequest(`Couldn't read ${to.name}'s presets: ${e.message}`);
      });
      if (!target || typeof target !== 'object' || Array.isArray(target)) throw new BadRequest(`${to.name} sent presets that couldn't be read`);
      await backups.take(to.id, to.host).catch((e: Error) => {
        throw new BadRequest(`Couldn't back up ${to.name}'s presets first, so nothing was changed: ${e.message}`);
      });
      target[String(toId)] = lookOnly(preset);
      await uploadFile(to.host, '/presets.json', JSON.stringify(target)).catch((e: Error) => {
        throw new BadRequest(`Upload to ${to.name} failed: ${uploadProblem(to.host, e)}`);
      });
      log.info(`Copied preset ${fromId} from ${from.name} to ${to.name} as preset ${toId}`);
      await new Promise((r) => setTimeout(r, 800));
      return conn(to.id).refreshPresets().catch(() => []);
    },
  );

  /** Each controller's health over the last 7 days, hour by hour. */
  app.get('/api/controllers/trends', async () => ctx.health?.trends() ?? {});

  /** Read a controller's WLED settings again and check them. */
  app.post<{ Params: { id: string } }>('/api/controllers/:id/check-settings', async (req) => {
    const c = findController(req.params.id);
    if (!ctx.audit) throw new BadRequest('The settings check is off');
    if (!devices.get(c.id)?.online) throw new BadRequest(`${c.name} isn't online`);
    notWrong(c);
    return (await ctx.audit.check(c.id)) ?? null;
  });

  /** Fix WLED settings found by the check: `{checks: ["udp-send", …]}`. Changing cfg.json backs it up first and restarts the controller. */
  app.post<{ Params: { id: string }; Body: { checks?: unknown } }>('/api/controllers/:id/fix-settings', async (req) => {
    const c = findController(req.params.id);
    if (!ctx.audit) throw new BadRequest('The settings check is off');
    notWrong(c);
    const ids = req.body?.checks;
    const known = ['udp-send', 'udp-recv', 'timers', 'boot', 'nightlight'];
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((x) => typeof x === 'string' && known.includes(x))) throw new BadRequest('Choose what to fix');
    return ctx.audit.fix(c.id, [...new Set(ids as ConfigCheck['id'][])]);
  });

  /** Restore cfg.json (the controller's own settings) from one of its backups, then restart it. */
  app.post<{ Params: { id: string }; Body: { backupId?: unknown } }>('/api/controllers/:id/restore-cfg', async (req) => {
    const c = findController(req.params.id);
    notWrong(c);
    const id = req.body?.backupId;
    if (typeof id !== 'string' || !id.endsWith('-cfg')) throw new BadRequest('Choose a settings (cfg) backup of this controller');
    const text = await backups.read(c.id, id).catch(() => {
      throw new NotFound('Backup not found');
    });
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new BadRequest('That backup is not valid JSON');
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('nw' in parsed || 'id' in parsed)) {
      throw new BadRequest("That backup doesn't look like WLED settings");
    }
    await backups.take(c.id, c.host).catch((e: Error) => {
      throw new BadRequest(`Couldn't back up the current settings first, so nothing was changed: ${e.message}`);
    });
    await uploadFile(c.host, '/cfg.json', JSON.stringify(parsed)).catch((e: Error) => {
      // Restarting by itself, or cut off halfway? It can't be told from here, so don't claim it worked or restart it.
      if (replyCutOff(e)) {
        throw new BadRequest(`${c.name} dropped the connection before confirming the upload. That is normal if it is restarting. Don't turn it off; check its settings in a minute, and restore this backup again if they are wrong.`);
      }
      // Refused outright (e.g. its settings are locked with a PIN): nothing was written.
      if (e instanceof WledHttpError && e.status && e.status < 500) throw new BadRequest(`${c.name} refused the upload: ${uploadProblem(c.host, e)}`);
      throw new BadRequest(`Upload failed, and ${c.name}'s settings file may be damaged (${uploadProblem(c.host, e)}). Don't turn it off; restore this backup again as soon as it answers.`);
    });
    // WLED reads cfg.json at boot.
    ctx.health?.expectRestart(c.id);
    await postState(c.host, { rb: true }).catch(() => {});
    log.info(`Restored settings on ${c.name}; it is restarting`);
    return { ok: true };
  });

  // ---------------------------------------------------------------- whole setup
  app.get('/api/export', async (_req, reply: FastifyReply) => {
    const stamp = new Date().toISOString().slice(0, 10);
    reply.header('Content-Disposition', `attachment; filename="wled-conductor-setup-${stamp}.json"`);
    reply.header('Cache-Control', 'no-store');
    return exportSetup(store, ctx.version);
  });

  app.post<{ Body: { content?: unknown } }>('/api/import', { bodyLimit: 2 * 1024 * 1024 }, async (req) => {
    if (typeof req.body?.content !== 'string') throw new BadRequest('Choose a setup file');
    const setup = parseSetup(req.body.content);
    // Keep what's here now, in case the import was a mistake.
    const kept = await store.saveCopy('before-import').catch((e: Error) => {
      throw new BadRequest(`Couldn't save a copy of the current setup first, so nothing was changed: ${e.message}`);
    });
    store.update((d) => {
      d.controllers = setup.controllers;
      d.groups = setup.groups;
      d.settings = setup.settings;
      d.runtime = {};
      d.alerted = {};
    });
    ctx.alerts.reset();
    devices.sync();
    for (const g of store.data.groups) conductor.reapply(g.id);
    log.info(`Imported a setup: ${setup.controllers.length} controllers, ${setup.groups.length} groups. The previous setup was kept as ${kept}.`);
    return { controllers: setup.controllers.length, groups: setup.groups.length, kept };
  });

  // ---------------------------------------------------------------- groups
  app.post<{ Body: { name?: unknown } }>('/api/groups', async (req) => {
    const g: Group = {
      id: randomUUID(),
      name: v.name(req.body?.name, 'Group name'),
      controllerIds: [],
      steps: [],
      schedule: { ...DEFAULT_SCHEDULE, startOffsetMin: -1, stopOffsetMin: -2 },
      offAction: { type: 'power-off' },
      brightness: null,
      checkInterval: 10,
      // New groups start with the conductor off so adding controllers never switches lights off unexpectedly.
      enabled: false,
      createdAt: new Date().toISOString(),
      presetMap: {},
      seasons: [],
      resumeAfterMin: null,
      setupDone: false,
    };
    store.update((d) => d.groups.push(g));
    log.info(`Created group ${g.name}`);
    return g;
  });

  app.patch<{ Params: { id: string }; Body: unknown }>('/api/groups/:id', async (req) => {
    const g = findGroup(req.params.id);
    const patch = v.groupPatch(req.body, g);
    if (patch.controllerIds) {
      for (const id of patch.controllerIds) findController(id);
    }
    const stepsChanged = patch.steps !== undefined || patch.seasons !== undefined;
    const playing = stepsChanged ? conductor.currentStepRef(g.id) : null;
    const briChanged = patch.brightness !== undefined && patch.brightness !== g.brightness;
    const enabledChanged = patch.enabled !== undefined && patch.enabled !== g.enabled;
    store.update((d) => {
      Object.assign(g, patch);
      // A controller can only follow one show at a time: take it out of other groups.
      if (patch.controllerIds) {
        for (const other of d.groups) {
          if (other.id === g.id) continue;
          const before = other.controllerIds.length;
          other.controllerIds = other.controllerIds.filter((id) => !patch.controllerIds!.includes(id));
          if (other.controllerIds.length !== before) log.info(`Moved controller(s) from ${other.name} to ${g.name}`);
        }
      }
    });
    if (enabledChanged) log.info(`${g.name}: conductor ${g.enabled ? 'turned on' : 'turned off'}`);
    // Before anything ticks, so the schedule edit itself can't release a hold (seasons can have show times too).
    if (patch.schedule || patch.seasons || patch.exceptions) conductor.scheduleEdited([g.id], { tick: false });
    if (briChanged) conductor.brightnessChanged(g.id);
    if (patch.controllerIds || patch.presetMap) conductor.reapply(g.id);
    else if (stepsChanged) conductor.stepsEdited(g.id, playing);
    else conductor.tick();
    return g;
  });

  app.delete<{ Params: { id: string } }>('/api/groups/:id', async (req) => {
    const g = findGroup(req.params.id);
    store.update((d) => {
      d.groups = d.groups.filter((x) => x.id !== g.id);
      delete d.runtime[g.id];
    });
    log.info(`Deleted group ${g.name}`);
    return { ok: true };
  });

  /** Read a WLED playlist preset from a controller and turn it into show steps. */
  app.post<{ Params: { id: string }; Body: { controllerId?: unknown; presetId?: unknown; seasonId?: unknown } }>(
    '/api/groups/:id/import-playlist',
    async (req) => {
      const g = findGroup(req.params.id);
      // Into a season's steps, or the everyday steps when no season is given.
      const season = req.body?.seasonId == null ? null : g.seasons.find((s) => s.id === req.body.seasonId);
      if (season === undefined) throw new BadRequest('Unknown season');
      if (typeof req.body?.controllerId !== 'string') throw new BadRequest('Choose a controller');
      const c = findController(req.body.controllerId);
      notWrong(c);
      const pid = v.presetId(req.body?.presetId);
      const raw: RawPresets = await getJson<RawPresets>(c.host, '/presets.json', 5000);
      const preset = raw[String(pid)];
      const imported = preset ? playlistToSteps(preset) : null;
      if (!imported || imported.length === 0) throw new BadRequest(`Preset ${pid} on ${c.name} is not a playlist`);
      const steps = imported.map((s) => ({ id: randomUUID(), ...s }));
      const playing = conductor.currentStepRef(g.id);
      store.update(() => {
        if (season) season.steps = steps;
        else g.steps = steps;
      });
      log.info(`${g.name}: imported ${steps.length} steps${season ? ` for ${season.name}` : ''} from playlist ${pid} on ${c.name}`);
      conductor.stepsEdited(g.id, playing);
      return g;
    },
  );

  /** One show preset on every controller of the group, side by side (after each one's numbering). */
  app.get<{ Params: { id: string; presetId: string } }>('/api/groups/:id/compare/:presetId', async (req): Promise<CompareResult> => {
    const g = findGroup(req.params.id);
    const pid = v.presetId(Number(req.params.presetId));
    const sources = await Promise.all(
      g.controllerIds.map(async (cid): Promise<CompareSource> => {
        const c = conn(cid);
        const name = devices.nameOf(cid);
        const presetId = mapPreset(g.presetMap, cid, pid);
        const base = { name, presetId, preset: null, effects: [] as string[], palettes: [] as string[] };
        if (!validPreset(presetId)) return { ...base, error: 'Its numbering points outside 1-250' };
        // An offline controller isn't asked (that would wait for a timeout); its last copy is used if there is one.
        // Names for effect and palette numbers are read alongside; without them the numbers are shown.
        if (c.online) await Promise.all([c.rawPresets ? null : c.refreshPresets(), c.ensureCatalog()].map((p) => p?.catch(() => {})));
        if (!c.rawPresets) return { ...base, error: c.online ? "Couldn't read its presets" : 'Offline' };
        const raw = Object.hasOwn(c.rawPresets, String(presetId)) ? c.rawPresets[String(presetId)] : undefined;
        const preset = raw && typeof raw === 'object' && !Array.isArray(raw) && Object.keys(raw).length > 0 ? (raw as Record<string, unknown>) : null;
        return { ...base, preset, effects: c.effects, palettes: c.palettes, ...(c.online ? {} : { note: 'Offline: its last known presets' }) };
      }),
    );
    return comparePreset(sources);
  });

  /** The next 14 nights: when each show starts and stops, which season plays, and why a night has none. */
  app.get<{ Params: { id: string } }>('/api/groups/:id/upcoming', async (req): Promise<{ nights: UpcomingNight[] }> => {
    const g = findGroup(req.params.id);
    return { nights: upcomingNights(g, store.data.settings, new Date(), 14) };
  });

  /** Effect & palette lists from the first online member (for the quick-look controls). */
  app.get<{ Params: { id: string } }>('/api/groups/:id/catalog', async (req): Promise<Catalog> => {
    const g = findGroup(req.params.id);
    const id = g.controllerIds.find((x) => devices.get(x)?.online);
    if (!id) throw new BadRequest('No controller in this group is online');
    const c = conn(id);
    await c.ensureCatalog();
    return { sourceControllerId: id, effects: c.effects, palettes: c.palettes, fxdata: await c.getFxData() };
  });

  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>('/api/groups/:id/actions', async (req) => {
    const g = findGroup(req.params.id);
    const b = req.body ?? {};
    switch (b.action) {
      case 'start':
        conductor.startNow(g.id);
        break;
      case 'stop':
        conductor.stopNow(g.id);
        break;
      case 'lights-off':
        conductor.lightsOff(g.id);
        break;
      case 'next':
        conductor.skip(g.id, { delta: 1 });
        break;
      case 'prev':
        conductor.skip(g.id, { delta: -1 });
        break;
      case 'jump':
        if (typeof b.index !== 'number' || !Number.isInteger(b.index) || b.index < 0) {
          throw new BadRequest('Unknown step');
        }
        conductor.skip(g.id, { index: b.index });
        break;
      case 'hold':
        conductor.hold(g.id, 'Paused by user');
        break;
      case 'resume':
        conductor.resume(g.id);
        break;
      case 'preset':
        conductor.manual(g.id, { type: 'preset', presetId: v.presetId(b.presetId) });
        break;
      case 'power':
        if (typeof b.on !== 'boolean') throw new BadRequest('on must be true or false');
        conductor.manual(g.id, { type: 'power', on: b.on });
        break;
      case 'rehearse': {
        const { min, max } = REHEARSAL_STEP_SEC;
        if (b.stepSec !== undefined && (typeof b.stepSec !== 'number' || !Number.isInteger(b.stepSec) || b.stepSec < min || b.stepSec > max)) {
          throw new BadRequest(`Seconds per step must be a whole number from ${min} to ${max}`);
        }
        if (b.seasonId !== undefined && b.seasonId !== null && typeof b.seasonId !== 'string') throw new BadRequest('Unknown season');
        conductor.rehearse(g.id, { seasonId: b.seasonId as string | null | undefined, stepSec: b.stepSec as number | undefined });
        break;
      }
      case 'skip-night':
      {
        // By date, or by the start of the show to skip (which night it belongs to is worked out here).
        const start = typeof b.start === 'string' && !Number.isNaN(Date.parse(b.start)) ? new Date(b.start) : undefined;
        if (b.start !== undefined && !start) throw new BadRequest('start must be a date and time');
        return { ok: true, date: conductor.skipNight(g.id, b.date === undefined || b.date === null ? undefined : v.isoDay(b.date), start) };
      }
      case 'set-night': {
        // One date's one-off change (an object like {off: true} or {start, stop}), or null to remove it.
        const date = v.isoDay(b.date);
        if (!scheduled(g)) throw new BadRequest('One-off dates are only for a show on a schedule (sunset or set times)');
        const raw = b.night;
        if (raw !== null && raw !== undefined && (typeof raw !== 'object' || Array.isArray(raw))) throw new BadRequest('night must be an object like {"off": true}, or null');
        const night = raw === null || raw === undefined ? null : v.exceptions([{ ...(raw as object), date }])[0];
        conductor.setNight(g.id, date, night);
        return { ok: true, date };
      }
      case 'extend': {
        if (typeof b.minutes !== 'number' || !Number.isInteger(b.minutes) || b.minutes < 1 || b.minutes > 720) throw new BadRequest('Minutes must be a whole number from 1 to 720');
        return { ok: true, until: conductor.extendTonight(g.id, b.minutes).toISOString() };
      }
      case 'rehearse-end':
        conductor.endRehearsalNow(g.id);
        break;
      case 'look': {
        const patch = sanitizePatch(b.patch);
        if (Object.keys(patch).length === 0) throw new BadRequest('Nothing to change');
        conductor.manual(g.id, { type: 'look', patch });
        break;
      }
      default:
        throw new BadRequest('Unknown action');
    }
    return { ok: true };
  });

  // ---------------------------------------------------------------- settings & discovery
  app.patch<{ Body: unknown }>('/api/settings', async (req) => {
    const patch = v.settingsPatch(req.body, store.data.settings);
    const zoneBefore = appZone(store.data.settings);
    store.update((d) => Object.assign(d.settings, patch));
    const zone = appZone(store.data.settings);
    if (zone !== zoneBefore) log.info(`Time zone set to ${zone}${store.data.settings.timezone ? '' : " (the server's)"}`);
    // Location and time zone move show times; alert settings don't.
    if (patch.latitude !== undefined || patch.longitude !== undefined || patch.timezone !== undefined) conductor.scheduleEdited(store.data.groups.map((g) => g.id));
    return buildSnapshot(ctx).settings;
  });

  // Which shows saving a location or time zone would start right away, so the UI can ask first.
  app.post<{ Body: unknown }>('/api/settings/check', async (req) => {
    const patch = v.settingsPatch(req.body, store.data.settings);
    return { starts: conductor.startsWith(patch).map((g) => g.name) };
  });

  app.post('/api/alerts/test', async () => {
    if (!store.data.settings.alerts.url) throw new BadRequest('Set an alert address first');
    try {
      await ctx.alerts.test();
    } catch (err) {
      throw new BadRequest(`The test alert could not be sent: ${(err as Error).message}`);
    }
    return { ok: true };
  });

  // The chats a Telegram bot has heard from, for picking the chat ID. Uses the token
  // being typed in Settings, or the saved one.
  app.post<{ Body: { token?: unknown } }>('/api/alerts/telegram/chats', async (req) => {
    if (req.body?.token !== undefined && typeof req.body.token !== 'string') throw new BadRequest('token must be text');
    const typed = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
    const saved = store.data.settings.alerts.format === 'telegram' ? telegramToken(store.data.settings.alerts.url) : '';
    const token = typed || saved;
    if (!token) throw new BadRequest('Enter the bot token first');
    try {
      return { chats: await findTelegramChats(token) };
    } catch (err) {
      throw new BadRequest((err as Error).message);
    }
  });

  app.post('/api/discovery/rescan', async () => {
    discovery.rescan();
    return { ok: true };
  });

  app.post<{ Body: { subnet?: unknown } }>('/api/discovery/scan', async (req) => {
    const subnet = typeof req.body?.subnet === 'string' && req.body.subnet.trim() ? req.body.subnet.trim() : undefined;
    try {
      const found = await discovery.scanSubnet(subnet);
      return { found };
    } catch (e) {
      throw new BadRequest((e as Error).message);
    }
  });

  app.post<{ Body: { host?: unknown } }>('/api/discovery/probe', async (req) => {
    const host = typeof req.body?.host === 'string' ? normalizeHost(req.body.host) : null;
    if (!host) throw new BadRequest('Enter an IP address or hostname');
    const dev = await discovery.probe(host);
    if (!dev) throw new BadRequest(`No WLED controller answered at ${host}`);
    return dev;
  });
}
