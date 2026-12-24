// WLED Conductor server entry point.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyWebsocket from '@fastify/websocket';
import Fastify from 'fastify';
import { Alerts } from './alerts.js';
import { registerApi } from './api.js';
import { Auth } from './auth.js';
import { AutoBackup, Backups } from './backups.js';
import { Audit } from './audit.js';
import { Health } from './health.js';
import { Conductor } from './conductor.js';
import { Devices } from './devices.js';
import { Discovery } from './discovery.js';
import { Follower } from './follow.js';
import { ShowHistory } from './history.js';
import { EventLog } from './log.js';
import { MqttBridge } from './mqtt.js';
import { appZone } from './schedule.js';
import { Store } from './store.js';
import { framePolicy, registerWeb } from './web.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR ?? 'data');
const DISCOVERY = !/^(0|false|no|off)$/i.test(process.env.DISCOVERY ?? 'true');
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS ?? '').split(',').filter((s) => s.trim());
const ALLOWED_HOSTS = (process.env.ALLOWED_HOSTS ?? '').split(',').filter((s) => s.trim());
const ALLOWED_FRAMES = (process.env.ALLOWED_FRAMES ?? '').split(',').filter((s) => s.trim());
const PASSWORD = process.env.PASSWORD || null;

function findUp(rel: string): string | null {
  for (const base of [here, path.resolve(here, '..'), path.resolve(here, '../..'), path.resolve(here, '../../..'), process.cwd()]) {
    const p = path.join(base, rel);
    if (existsSync(p)) return p;
  }
  return null;
}

const pkgPath = findUp('package.json');
const version = pkgPath ? (JSON.parse(readFileSync(pkgPath, 'utf8')).version as string) : '0.0.0';

async function main() {
  const store = new Store(DATA_DIR);
  await store.load();
  const log = new EventLog(path.join(DATA_DIR, 'activity.jsonl'));
  log.timeZone = () => appZone(store.data.settings);
  await log.load();
  if (store.loadProblem) log.error(store.loadProblem);
  store.on('save-error', (msg: string) => log.error(msg));

  // Keep the show running through an unexpected rejected promise, but record it.
  process.on('unhandledRejection', (err) => log.error(`Unexpected error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`));
  process.on('uncaughtException', (err) => {
    log.error(`Crashed: ${err.stack ?? err.message}`);
    // Save what we can, then exit so Docker/systemd restarts a clean process.
    setTimeout(() => process.exit(1), 3000).unref();
    void Promise.allSettled([store.flush(), log.flush()]).finally(() => process.exit(1));
  });

  const devices = new Devices(store, log);
  const conductor = new Conductor(store, devices, log);
  const discovery = new Discovery(DISCOVERY);
  const follower = new Follower(store, devices, discovery, log);
  const backups = new Backups(path.join(DATA_DIR, 'backups'));
  const autoBackup = new AutoBackup(backups, store, devices, log);

  const history = new ShowHistory(store, conductor, devices);
  const alerts = new Alerts(store, devices, conductor, log, history);
  const health = new Health(store, devices, log, path.join(DATA_DIR, 'health.json'), (m) => alerts.notify(m));
  await health.load();
  const audit = new Audit(store, devices, backups, log, (id) => health.expectRestart(id));
  const mqtt = new MqttBridge(store, conductor, devices, log);

  const auth = new Auth(PASSWORD, DATA_DIR);
  await auth.init();

  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'warn' } });
  await app.register(fastifyWebsocket);
  await registerApi(app, { store, devices, conductor, discovery, backups, log, alerts, mqtt, audit, health, version, allowedOrigins: ALLOWED_ORIGINS, allowedHosts: ALLOWED_HOSTS, auth });

  const webDir = [path.resolve(here, '../../web'), path.resolve(process.cwd(), 'dist/web')].find((p) => existsSync(path.join(p, 'index.html')));
  if (webDir) {
    const frames = framePolicy(ALLOWED_FRAMES);
    for (const site of frames.bad) log.warn(`ALLOWED_FRAMES: “${site}” is ignored. Write a site as http://homeassistant.local:8123, starting with http:// or https://, with commas between sites. Browsers don't take IPv6 addresses or names with _ here.`);
    await registerWeb(app, webDir, frames.policy);
  } else {
    app.get('/', async () => 'WLED Conductor API is running. Build the UI with `npm run build`, or use `npm run dev`.');
  }

  devices.sync();
  discovery.start();
  follower.start();
  // History and alerts listen to the engine's ticks, so they start first.
  history.start();
  alerts.start();
  alerts.startupNotice(store.loadProblem);
  conductor.start();
  autoBackup.start();
  audit.start();
  health.start();
  mqtt.start();

  await app.listen({ port: PORT, host: HOST });
  log.info(`WLED Conductor ${version} listening on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT} (data in ${DATA_DIR}, time zone ${appZone(store.data.settings)})`);

  const shutdown = async (sig: string) => {
    console.log(`${sig} received, shutting down`);
    conductor.stop();
    autoBackup.stop();
    audit.stop();
    await health.stop();
    alerts.stop();
    history.stop();
    history.save();
    await Promise.race([mqtt.stop(), new Promise((r) => setTimeout(r, 2000))]);
    follower.stop();
    devices.stopAll();
    discovery.stop();
    await store.flush().catch(() => {});
    await log.flush();
    await app.close().catch(() => {});
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
