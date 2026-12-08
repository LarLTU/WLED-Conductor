// HTTP API: host allow-list, same-origin guard, password, health, setup export/import.

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import fastifyWebsocket from '@fastify/websocket';
import Fastify, { type FastifyInstance } from 'fastify';
import { Alerts } from '../server/alerts.js';
import { registerApi } from '../server/api.js';
import { Auth, hostAllowed } from '../server/auth.js';
import { Backups } from '../server/backups.js';
import { Conductor } from '../server/conductor.js';
import { Devices } from '../server/devices.js';
import { Discovery } from '../server/discovery.js';
import { ShowHistory } from '../server/history.js';
import { EventLog } from '../server/log.js';
import { Store } from '../server/store.js';

const dirs: string[] = [];
const apps: { app: FastifyInstance; devices: Devices; store: Store }[] = [];

afterEach(async () => {
  for (const { app, devices, store } of apps.splice(0)) {
    devices.stopAll();
    await app.close();
    await store.flush().catch(() => {});
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function server(opts: { password?: string; allowedHosts?: string[]; allowedOrigins?: string[] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'wledc-api-'));
  dirs.push(dir);
  const store = new Store(dir);
  await store.load();
  const log = new EventLog();
  const devices = new Devices(store, log);
  const conductor = new Conductor(store, devices, log);
  const history = new ShowHistory(store, conductor, devices);
  const alerts = new Alerts(store, devices, conductor, log, history);
  const auth = new Auth(opts.password ?? null, dir);
  await auth.init();
  const app = Fastify();
  await app.register(fastifyWebsocket);
  await registerApi(app, {
    store,
    devices,
    conductor,
    discovery: new Discovery(false),
    backups: new Backups(path.join(dir, 'backups')),
    log,
    alerts,
    version: 'test',
    allowedOrigins: opts.allowedOrigins,
    allowedHosts: opts.allowedHosts,
    auth,
  });
  apps.push({ app, devices, store });
  conductor.lastTickAt = Date.now();
  return { app, store, dir, log, conductor };
}

const HOST = { host: '192.168.1.20:8080' };

test('host allow-list: IPs and local names pass, other domains need ALLOWED_HOSTS', async () => {
  for (const h of ['192.168.1.20:8080', 'localhost:8080', '[::1]:8080', 'wled-pi:8080', 'pi.local', 'lights.home.arpa', 'nas.lan']) {
    assert.ok(hostAllowed(h, new Set()), h);
  }
  assert.ok(!hostAllowed('evil.example.com', new Set()));
  assert.ok(hostAllowed('Lights.Example.com:443', new Set(['lights.example.com'])));
  assert.ok(hostAllowed('anything.example', new Set(['*'])));

  const { app, log } = await server({ allowedOrigins: ['https://lights.example.com'] });
  const bad = await app.inject({ url: '/api/snapshot', headers: { host: 'rebind.attacker.example' } });
  assert.equal(bad.statusCode, 403);
  assert.match(bad.body, /ALLOWED_HOSTS/);
  assert.ok(log.entries.some((e) => /Refused a request for rebind\.attacker\.example/.test(e.msg)));
  // A host named in ALLOWED_ORIGINS is allowed too.
  assert.equal((await app.inject({ url: '/api/snapshot', headers: { host: 'lights.example.com' } })).statusCode, 200);
});

test('same-origin guard refuses changes from other sites', async () => {
  const { app } = await server();
  const cross = await app.inject({ method: 'POST', url: '/api/groups', headers: { ...HOST, origin: 'http://evil.example' }, payload: { name: 'X' } });
  assert.equal(cross.statusCode, 403);
  const same = await app.inject({ method: 'POST', url: '/api/groups', headers: { ...HOST, origin: 'http://192.168.1.20:8080' }, payload: { name: 'X' } });
  assert.equal(same.statusCode, 200);
});

test('health is 503 when the engine stops ticking', async () => {
  const { app, conductor } = await server();
  assert.equal((await app.inject({ url: '/api/health', headers: HOST })).statusCode, 200);
  conductor.lastTickAt = Date.now() - 20_000;
  const r = await app.inject({ url: '/api/health', headers: HOST });
  assert.equal(r.statusCode, 503);
  assert.match(r.json().error, /show engine has not run/);
});

test('password: API needs a sign-in; cookie, Bearer and Basic work; wrong guesses are limited', async () => {
  const { app } = await server({ password: 'hunter2' });
  assert.equal((await app.inject({ url: '/api/snapshot', headers: HOST })).statusCode, 401);
  assert.equal((await app.inject({ url: '/api/health', headers: HOST })).statusCode, 200, 'health stays open for Docker');
  assert.deepEqual((await app.inject({ url: '/api/session', headers: HOST })).json(), { passwordRequired: true, signedIn: false });

  const wrong = await app.inject({ method: 'POST', url: '/api/login', headers: HOST, payload: { password: 'nope' } });
  assert.equal(wrong.statusCode, 401);
  const ok = await app.inject({ method: 'POST', url: '/api/login', headers: HOST, payload: { password: 'hunter2' } });
  assert.equal(ok.statusCode, 200);
  const cookie = String(ok.headers['set-cookie']).split(';')[0];
  assert.match(String(ok.headers['set-cookie']), /HttpOnly; SameSite=Strict/);
  assert.equal((await app.inject({ url: '/api/snapshot', headers: { ...HOST, cookie } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/snapshot', headers: { ...HOST, authorization: 'Bearer hunter2' } })).statusCode, 200);
  const basic = `Basic ${Buffer.from('ha:hunter2').toString('base64')}`;
  assert.equal((await app.inject({ url: '/api/snapshot', headers: { ...HOST, authorization: basic } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/snapshot', headers: { ...HOST, cookie: 'wledc_session=forged' } })).statusCode, 401);

  for (let i = 0; i < 10; i++) await app.inject({ method: 'POST', url: '/api/login', headers: HOST, payload: { password: `guess${i}` } });
  const limited = await app.inject({ method: 'POST', url: '/api/login', headers: HOST, payload: { password: 'hunter2' } });
  assert.equal(limited.statusCode, 429);
});

test('sessions survive a restart and end when the password changes', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wledc-auth-'));
  dirs.push(dir);
  const a1 = new Auth('pw1', dir);
  await a1.init();
  const t1 = a1.login('pw1', 'x')!;
  const a2 = new Auth('pw1', dir);
  await a2.init();
  assert.ok(a2.check({ cookie: `wledc_session=${t1}` }));
  const a3 = new Auth('pw2', dir);
  await a3.init();
  assert.ok(!a3.check({ cookie: `wledc_session=${t1}` }));
});

test('setup export and import round-trip, keeping a copy of the old setup', async () => {
  const { app, store, dir } = await server();
  store.update((d) => {
    d.controllers.push({ id: 'c1', name: 'Tree', host: '127.0.0.1:1', addedAt: '2026-01-01T00:00:00Z' });
    d.settings.latitude = 40.71;
    d.settings.longitude = -74.01;
  });
  const g = (await app.inject({ method: 'POST', url: '/api/groups', headers: HOST, payload: { name: 'Yard' } })).json();
  await app.inject({
    method: 'PATCH',
    url: `/api/groups/${g.id}`,
    headers: HOST,
    payload: { controllerIds: ['c1'], steps: [{ presetId: 2, duration: 30 }], schedule: { days: [5, 6] } },
  });
  const exp = await app.inject({ url: '/api/export', headers: HOST });
  assert.match(String(exp.headers['content-disposition']), /wled-conductor-setup-/);
  const file = exp.json();
  assert.equal(file.app, 'wled-conductor');
  assert.equal(file.groups[0].schedule.days.length, 2);
  assert.equal(file.runtime, undefined);

  // Import into a fresh server.
  const other = await server();
  const r = await other.app.inject({ method: 'POST', url: '/api/import', headers: HOST, payload: { content: JSON.stringify(file) } });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual({ controllers: r.json().controllers, groups: r.json().groups }, { controllers: 1, groups: 1 });
  assert.equal(other.store.data.groups[0].steps[0].presetId, 2);
  assert.deepEqual(other.store.data.groups[0].schedule.days, [5, 6]);
  assert.equal(other.store.data.settings.latitude, 40.71);
  assert.ok(existsSync(path.join(other.dir, r.json().kept)));
  void dir;
});

test('import refuses broken files and changes nothing', async () => {
  const { app, store, dir } = await server();
  store.update((d) => d.controllers.push({ id: 'keep', name: 'Keep', host: '127.0.0.1:1', addedAt: '' }));
  const cases: [unknown, RegExp][] = [
    ['not json', /not valid JSON/],
    [JSON.stringify({ hello: 1 }), /doesn't look like/],
    [JSON.stringify({ controllers: [{ id: 'a', name: 'A', host: 'http://' }], groups: [] }), /valid address/],
    [JSON.stringify({ controllers: [], groups: [{ id: 'g', name: 'G', steps: [{ presetId: 999, duration: 5 }] }] }), /G: Step 1 preset/],
    [JSON.stringify({ controllers: [], groups: [{ id: 'g', name: 'G', schedule: { days: [] } }] }), /at least one day/],
  ];
  for (const [content, msg] of cases) {
    const r = await app.inject({ method: 'POST', url: '/api/import', headers: HOST, payload: { content } });
    assert.equal(r.statusCode, 400, String(content));
    assert.match(r.json().error, msg);
  }
  assert.deepEqual(
    store.data.controllers.map((c) => c.id),
    ['keep'],
  );
  assert.ok(!readdirSync(dir).some((f) => f.includes('before-import')), 'no copy made for a refused import');
});

test('a controller id in a group that the file does not define is dropped', async () => {
  const { app, store } = await server();
  const content = JSON.stringify({ controllers: [{ id: 'a', name: 'A', host: '127.0.0.1:1' }], groups: [{ id: 'g', name: 'G', controllerIds: ['a', 'ghost'] }] });
  const r = await app.inject({ method: 'POST', url: '/api/import', headers: HOST, payload: { content } });
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(store.data.groups[0].controllerIds, ['a']);
});

test('settings restore only accepts a settings backup of that controller', async () => {
  const { app, store } = await server();
  store.update((d) => d.controllers.push({ id: 'c1', name: 'Tree', host: '127.0.0.1:1', addedAt: '' }));
  const r = await app.inject({ method: 'POST', url: '/api/controllers/c1/restore-cfg', headers: HOST, payload: { backupId: '20260101T000000Z-presets' } });
  assert.equal(r.statusCode, 400);
  const missing = await app.inject({ method: 'POST', url: '/api/controllers/c1/restore-cfg', headers: HOST, payload: { backupId: '20260101T000000Z-cfg' } });
  assert.equal(missing.statusCode, 404);
});
