// WLED Conductor server entry point.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify from 'fastify';
import { registerApi } from './api.js';
import { Backups } from './backups.js';
import { Conductor } from './conductor.js';
import { Devices } from './devices.js';
import { Discovery } from './discovery.js';
import { EventLog } from './log.js';
import { Store } from './store.js';

const here = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR ?? 'data');
const DISCOVERY = !/^(0|false|no|off)$/i.test(process.env.DISCOVERY ?? 'true');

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
  const log = new EventLog();
  const store = new Store(DATA_DIR);
  await store.load();

  const devices = new Devices(store, log);
  const conductor = new Conductor(store, devices, log);
  const discovery = new Discovery(DISCOVERY);
  const backups = new Backups(path.join(DATA_DIR, 'backups'));

  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'warn' } });
  await app.register(fastifyWebsocket);
  await registerApi(app, { store, devices, conductor, discovery, backups, log, version });

  const webDir = [path.resolve(here, '../../web'), path.resolve(process.cwd(), 'dist/web')].find((p) => existsSync(path.join(p, 'index.html')));
  if (webDir) {
    await app.register(fastifyStatic, { root: webDir });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
      return reply.sendFile('index.html');
    });
  } else {
    app.get('/', async () => 'WLED Conductor API is running. Build the UI with `npm run build`, or use `npm run dev`.');
  }

  devices.sync();
  discovery.start();
  conductor.start();

  await app.listen({ port: PORT, host: HOST });
  log.info(`WLED Conductor ${version} listening on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT} (data in ${DATA_DIR}, time zone ${Intl.DateTimeFormat().resolvedOptions().timeZone})`);

  const shutdown = async (sig: string) => {
    console.log(`${sig} received, shutting down`);
    conductor.stop();
    devices.stopAll();
    discovery.stop();
    await store.flush().catch(() => {});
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
