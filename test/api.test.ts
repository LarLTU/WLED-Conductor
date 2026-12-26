// HTTP API: host allow-list, same-origin guard, password, health, setup export/import.

import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { Alerts } from '../server/alerts.js';
import { MAX_LIVE_MESSAGE, registerApi } from '../server/api.js';
import { Auth, hostAllowed } from '../server/auth.js';
import { Backups } from '../server/backups.js';
import { Audit } from '../server/audit.js';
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

async function server(opts: { password?: string; allowedHosts?: string[]; allowedOrigins?: string[]; output?: string[] } = {}) {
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
  const app = Fastify(opts.output ? { logger: { level: 'warn', stream: { write: (line: string) => void opts.output!.push(line) } } } : {});
  const backups = new Backups(path.join(dir, 'backups'));
  const audit = new Audit(store, devices, backups, log);
  await registerApi(app, {
    store,
    devices,
    conductor,
    discovery: new Discovery(false),
    backups,
    log,
    alerts,
    audit,
    version: 'test',
    allowedOrigins: opts.allowedOrigins,
    allowedHosts: opts.allowedHosts,
    auth,
  });
  apps.push({ app, devices, store });
  conductor.lastTickAt = Date.now();
  return { app, store, dir, log, conductor, devices, audit, backups };
}

const HOST = { host: '192.168.1.20:8080' };

test('the problems in the log can be read on their own, and need the password', async () => {
  const { app, log } = await server({ password: 'hunter2' });
  log.info('show ON');
  log.warn('Garage: offline');
  log.info('step 2');
  log.error('Tree: could not send');
  assert.equal((await app.inject({ url: '/api/log/problems', headers: HOST })).statusCode, 401);
  const res = await app.inject({ url: '/api/log/problems', headers: { ...HOST, authorization: 'Bearer hunter2' } });
  const problems = res.json();
  assert.deepEqual(problems.map((e: { msg: string }) => e.msg), ['Garage: offline', 'Tree: could not send']);
  const snap = async () => (await app.inject({ url: '/api/snapshot', headers: { ...HOST, authorization: 'Bearer hunter2' } })).json();
  assert.equal((await snap()).lastProblem, problems[1].at);
});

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

test('the live feed closes a connection that sends a large message', async () => {
  const output: string[] = [];
  const { app, conductor } = await server({ output });
  const url = `${(await app.listen({ port: 0, host: '127.0.0.1' })).replace('http', 'ws')}/api/live`;
  const open = async () => {
    const ws = new WebSocket(url);
    const [first] = await once(ws, 'message', { signal: AbortSignal.timeout(3000) });
    assert.equal(JSON.parse(String(first)).type, 'snapshot');
    return ws;
  };
  const watching = await open();

  // A message up to the limit is ignored: the answer to the ping shows the connection still works.
  const small = await open();
  small.send('x'.repeat(MAX_LIVE_MESSAGE));
  small.ping();
  await once(small, 'pong', { signal: AbortSignal.timeout(3000) });

  const large = await open();
  large.send('x'.repeat(MAX_LIVE_MESSAGE + 1));
  await once(large, 'close', { signal: AbortSignal.timeout(3000) });

  // In pieces too: the limit is for the whole message.
  const pieces = await open();
  for (let i = 0; i < 5; i++) pieces.send('x'.repeat(1000), { fin: false });
  await once(pieces, 'close', { signal: AbortSignal.timeout(3000) });

  // The others stay connected and still get updates.
  const update = once(watching, 'message', { signal: AbortSignal.timeout(3000) });
  const made = await app.inject({ method: 'POST', url: '/api/groups', headers: HOST, payload: { name: 'Garage' } });
  assert.equal(made.statusCode, 200);
  assert.match(String((await update)[0]), /Garage/);
  // Someone else's bad message isn't logged as a fault of the server.
  assert.deepEqual(output, []);
  for (const ws of [watching, small]) ws.terminate();

  // A real fault still is.
  const { runtime } = conductor;
  conductor.runtime = () => {
    throw new Error('broken on purpose');
  };
  await once(new WebSocket(url), 'close', { signal: AbortSignal.timeout(3000) });
  conductor.runtime = runtime;
  assert.match(output.join(''), /broken on purpose/);
});

test('a page that stops reading has one update waiting for it, and gets the newest when it is back', async () => {
  const { app, store, conductor } = await server();
  const url = `${(await app.listen({ port: 0, host: '127.0.0.1' })).replace('http', 'ws')}/api/live`;
  // Large snapshots, so they don't fit in the network buffers of the computer.
  const size = 12_000_000;
  let n = 0;
  conductor.runtime = () => ({ n: ++n, pad: 'x'.repeat(size) }) as never;
  const ws = new WebSocket(url);
  const got: number[] = [];
  ws.on('message', (d) => got.push(JSON.parse(String(d)).data.runtime.n));
  await once(ws, 'message', { signal: AbortSignal.timeout(5000) });
  ws.pause();
  for (let i = 0; i < 5; i++) {
    const before = n;
    store.emit('change');
    const end = Date.now() + 5000;
    while (n === before && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(n, 6, 'five more updates');
  const [socket] = app.websocketServer.clients;
  assert.ok(socket.bufferedAmount > 0, 'the test needs a page that is behind');
  assert.ok(socket.bufferedAmount < size * 1.5, `${socket.bufferedAmount} bytes waiting`);
  ws.resume();
  const end = Date.now() + 5000;
  while (got.at(-1) !== 6 && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
  assert.equal(got.at(-1), 6, `the newest arrives last (got ${got.join(', ')})`);
  ws.terminate();
});

test('a page hears about a setting that was changed and changed back around the time it opened', async () => {
  const { app, store, conductor } = await server();
  const url = `${(await app.listen({ port: 0, host: '127.0.0.1' })).replace('http', 'ws')}/api/live`;
  let state = 'first';
  conductor.runtime = () => ({ state }) as never;
  const open = async () => {
    const ws = new WebSocket(url);
    const [d] = await once(ws, 'message', { signal: AbortSignal.timeout(3000) });
    return { ws, state: JSON.parse(String(d)).data.runtime.state };
  };
  const a = await open();
  const update = once(a.ws, 'message', { signal: AbortSignal.timeout(3000) });
  state = 'second';
  store.emit('change');
  await update;
  a.ws.close();
  await once(a.ws, 'close', { signal: AbortSignal.timeout(3000) });

  state = 'third'; // nobody is watching
  const b = await open();
  assert.equal(b.state, 'third');
  const back = once(b.ws, 'message', { signal: AbortSignal.timeout(3000) });
  state = 'second';
  store.emit('change');
  assert.equal(JSON.parse(String((await back)[0])).data.runtime.state, 'second');
  b.ws.terminate();
});

test('a page that failed to open is forgotten, and one that stopped answering does not hold up stopping', async () => {
  const { app, store, conductor } = await server();
  const url = `${(await app.listen({ port: 0, host: '127.0.0.1' })).replace('http', 'ws')}/api/live`;
  const { runtime } = conductor;
  conductor.runtime = () => {
    throw new Error('broken on purpose');
  };
  await once(new WebSocket(url), 'close', { signal: AbortSignal.timeout(3000) });
  let built = 0;
  conductor.runtime = () => {
    built++;
    return {};
  };
  store.emit('change');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(built, 0, 'nobody is watching, so no snapshot is made');
  conductor.runtime = runtime;

  const asleep = new WebSocket(url);
  await once(asleep, 'message', { signal: AbortSignal.timeout(3000) });
  asleep.pause(); // it never sees the server's goodbye, so it doesn't answer it
  const start = Date.now();
  const closed = await Promise.race([app.close().then(() => true), new Promise((r) => setTimeout(r, 6000, false).unref())]);
  asleep.terminate();
  assert.ok(closed, 'still not stopped after 6 s');
  assert.ok(Date.now() - start < 5000);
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
  assert.ok(a2.check({ cookie: `wledc_session=${t1}` }, "x"));
  const a3 = new Auth('pw2', dir);
  await a3.init();
  assert.ok(!a3.check({ cookie: `wledc_session=${t1}` }, "x"));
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

/** A tiny stand-in for a WLED controller's file endpoints. */
async function fakeWled(files: Record<string, unknown>, opts: { cutUploadReply?: boolean; refuseUploads?: number } = {}) {
  const uploads: { name: string; body: string }[] = [];
  const states: unknown[] = [];
  const srv: Server = createServer((req, res) => {
    let body = '';
    req.setEncoding('latin1');
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'GET' && req.url && req.url.slice(1) in files) {
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify(files[req.url.slice(1)]));
      }
      if (req.method === 'POST' && req.url === '/upload' && opts.refuseUploads) {
        res.statusCode = opts.refuseUploads;
        return res.end();
      }
      if (req.method === 'POST' && req.url === '/upload') {
        const name = /filename="([^"]+)"/.exec(body)?.[1] ?? '';
        const json = body.slice(body.indexOf('\r\n\r\n') + 4, body.lastIndexOf('\r\n--'));
        uploads.push({ name, body: json });
        files[name.replace(/^\//, '')] = JSON.parse(Buffer.from(json, 'latin1').toString('utf8'));
        if (opts.cutUploadReply) return void res.socket?.destroy();
        return res.end('ok');
      }
      if (req.method === 'POST' && req.url === '/json/state') {
        states.push(JSON.parse(body));
        return res.end('{}');
      }
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${(srv.address() as { port: number }).port}`;
  return { host, uploads, states, files, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

test('copy a preset: look only, backed up first, playlists refused', async () => {
  const tree = await fakeWled({
    'presets.json': {
      '0': {},
      '4': { n: 'Candy cane', on: true, seg: [{ id: 0, start: 0, stop: 300, fx: 12, col: [[255, 0, 0]], pal: 3 }] },
      '9': { n: 'Loop', playlist: { ps: [4], dur: [100] } },
    },
    'cfg.json': { id: { name: 'Tree' }, nw: {} },
  });
  const garage = await fakeWled({ 'presets.json': { '0': {}, '1': { n: 'Warm' } }, 'cfg.json': { id: { name: 'Garage' }, nw: {} } });
  try {
    const { app, store, devices } = await server();
    store.update((d) => {
      d.controllers.push({ id: 'tree', name: 'Tree', host: tree.host, addedAt: '' });
      d.controllers.push({ id: 'garage', name: 'Garage', host: garage.host, addedAt: '' });
    });
    devices.sync();
    const r = await app.inject({ method: 'POST', url: '/api/controllers/garage/copy-preset', headers: HOST, payload: { fromControllerId: 'tree', fromPresetId: 4, toPresetId: 14 } });
    assert.equal(r.statusCode, 200, r.body);
    const saved = garage.files['presets.json'] as Record<string, { n?: string; seg?: Record<string, unknown>[] }>;
    assert.equal(saved['14'].n, 'Candy cane');
    assert.equal(saved['14'].seg![0].fx, 12);
    assert.equal(saved['14'].seg![0].start, undefined, 'segment positions are left out');
    assert.equal(saved['1'].n, 'Warm', "the target's other presets are kept");
    const list = await app.inject({ url: '/api/controllers/garage/backups', headers: HOST });
    assert.ok(list.json().some((b: { kind: string }) => b.kind === 'presets'), 'backed up before the copy');

    const pl = await app.inject({ method: 'POST', url: '/api/controllers/garage/copy-preset', headers: HOST, payload: { fromControllerId: 'tree', fromPresetId: 9, toPresetId: 19 } });
    assert.equal(pl.statusCode, 400);
    assert.match(pl.json().error, /playlist/);
    const none = await app.inject({ method: 'POST', url: '/api/controllers/garage/copy-preset', headers: HOST, payload: { fromControllerId: 'tree', fromPresetId: 7, toPresetId: 7 } });
    assert.match(none.json().error, /no preset 7/);
  } finally {
    await tree.close();
    await garage.close();
  }
});

test("a different controller at a known address is left alone, and only replaces it when accepted", async () => {
  const wled = await fakeWled({ 'json/si': { info: { ver: '0.15.0', name: 'New board', mac: 'aabbcc999999' }, state: { on: false, bri: 128, ps: -1, pl: -1, seg: [] } } });
  try {
    const { app, store, devices, log } = await server();
    store.update((d) => d.controllers.push({ id: 'tree', name: 'Tree', host: wled.host, mac: 'aabbcc001122', addedAt: '' }));
    devices.sync();
    const deadline = Date.now() + 3000;
    while (!devices.get('tree')?.online && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const tree = store.data.controllers[0];
    assert.equal(tree.mac, 'aabbcc001122', 'the MAC it was added with is kept');
    assert.ok(log.entries.some((e) => e.level === 'warn' && /different WLED controller \(New board, MAC aabbcc999999\)/.test(e.msg)));
    assert.match(devices.get('tree')!.status().wrongDevice ?? '', /different WLED controller/);
    // It isn't sent anything or backed up under the tree's name.
    const state = await app.inject({ method: 'POST', url: '/api/controllers/tree/state', headers: HOST, payload: { on: true } });
    assert.match(state.json().error, /left alone/);
    assert.equal((await app.inject({ method: 'POST', url: '/api/controllers/tree/backups', headers: HOST })).statusCode, 400);
    // A new address and "use this controller" at once is refused (the MAC would be the old address's).
    const both = await app.inject({ method: 'PATCH', url: '/api/controllers/tree', headers: HOST, payload: { host: '192.168.1.97', acceptDevice: true } });
    assert.match(both.json().error, /separately/);

    // Saving the Edit dialog (name, the same address, voltage) doesn't accept it.
    await app.inject({ method: 'PATCH', url: '/api/controllers/tree', headers: HOST, payload: { name: 'Big tree', host: wled.host, volts: 12 } });
    assert.equal(tree.mac, 'aabbcc001122');
    // Accepting it does, and the conductor uses it again.
    const ok = await app.inject({ method: 'PATCH', url: '/api/controllers/tree', headers: HOST, payload: { acceptDevice: true } });
    assert.equal(ok.statusCode, 200);
    assert.equal(tree.mac, 'aabbcc999999');
    assert.equal(devices.get('tree')!.status().wrongDevice, undefined);
    // Not when another controller already has that MAC.
    store.update((d) => d.controllers.push({ id: 'other', name: 'Other', host: '192.168.1.98', mac: 'aabbcc999999', addedAt: '' }));
    const dup = await app.inject({ method: 'PATCH', url: '/api/controllers/tree', headers: HOST, payload: { acceptDevice: true } });
    assert.equal(dup.statusCode, 400);
    assert.match(dup.json().error, /already added as Other/);
    await app.inject({ method: 'PATCH', url: '/api/controllers/tree', headers: HOST, payload: { host: '192.168.1.99' } });
    assert.equal(tree.mac, undefined, 'a new address learns its MAC when it connects');
    assert.ok(!('mac' in tree));
  } finally {
    await wled.close();
  }
});

test('compare a show preset across controllers, after each one\'s numbering', async () => {
  const tree = await fakeWled({ 'presets.json': { '0': {}, '4': { n: 'Candy cane', seg: [{ fx: 12, pal: 3 }] } } });
  const garage = await fakeWled({ 'presets.json': { '0': {}, '14': { n: 'Candy cane', seg: [{ fx: 13, pal: 3 }] }, '4': {} } });
  try {
    const { app, store, devices } = await server();
    store.update((d) => {
      d.controllers.push({ id: 'tree', name: 'Tree', host: tree.host, addedAt: '' });
      d.controllers.push({ id: 'garage', name: 'Garage', host: garage.host, addedAt: '' });
    });
    devices.sync();
    const g = (await app.inject({ method: 'POST', url: '/api/groups', headers: HOST, payload: { name: 'Yard' } })).json();
    await app.inject({ method: 'PATCH', url: `/api/groups/${g.id}`, headers: HOST, payload: { controllerIds: ['tree', 'garage'], presetMap: { garage: { offset: 10 } } } });
    // These fakes don't answer the status call, so they count as offline: not asked, and no copy yet.
    const offline = (await app.inject({ url: `/api/groups/${g.id}/compare/4`, headers: HOST })).json();
    assert.deepEqual(offline.columns.map((c: { status: string; note?: string }) => [c.status, c.note]), [['unknown', 'Offline'], ['unknown', 'Offline']]);
    // With a copy of their presets from earlier, that copy is compared.
    await devices.get('tree')!.refreshPresets();
    await devices.get('garage')!.refreshPresets();
    const r = await app.inject({ url: `/api/groups/${g.id}/compare/4`, headers: HOST });
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json();
    assert.deepEqual(body.columns.map((c: { name: string; presetId: number; status: string }) => [c.name, c.presetId, c.status]), [['Tree', 4, 'ok'], ['Garage', 14, 'ok']]);
    const fx = body.rows.find((x: { label: string }) => x.label === 'Effect');
    assert.deepEqual([fx.values, fx.differs], [['#12', '#13'], true]);
    // Without the numbering, Garage's preset 4 is an empty slot: missing.
    await app.inject({ method: 'PATCH', url: `/api/groups/${g.id}`, headers: HOST, payload: { presetMap: {} } });
    const plain = (await app.inject({ url: `/api/groups/${g.id}/compare/4`, headers: HOST })).json();
    assert.equal(plain.columns[1].status, 'missing');
    assert.equal((await app.inject({ url: `/api/groups/${g.id}/compare/999`, headers: HOST })).statusCode, 400);
  } finally {
    await tree.close();
    await garage.close();
  }
});

test('restore settings uploads cfg.json and restarts the controller', async () => {
  const garage = await fakeWled({ 'presets.json': { '0': {} }, 'cfg.json': { id: { name: 'Garage' }, nw: { ins: [{ ssid: 'home' }] } } });
  try {
    const { app, store, devices } = await server();
    store.update((d) => d.controllers.push({ id: 'garage', name: 'Garage', host: garage.host, addedAt: '' }));
    devices.sync();
    await app.inject({ method: 'POST', url: '/api/controllers/garage/backups', headers: HOST });
    const cfg = (await app.inject({ url: '/api/controllers/garage/backups', headers: HOST })).json().find((b: { kind: string }) => b.kind === 'cfg');
    garage.files['cfg.json'] = { id: { name: 'factory reset' }, nw: {} };
    const r = await app.inject({ method: 'POST', url: '/api/controllers/garage/restore-cfg', headers: HOST, payload: { backupId: cfg.id } });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal((garage.files['cfg.json'] as { id: { name: string } }).id.name, 'Garage');
    assert.deepEqual(garage.states.at(-1), { rb: true });
  } finally {
    await garage.close();
  }
});

test('restore settings: an upload that is cut off or fails is not called a success, and does not restart the controller', async () => {
  const opts = { cutUploadReply: true, refuseUploads: 0 };
  const garage = await fakeWled({ 'presets.json': { '0': {} }, 'cfg.json': { id: { name: 'Garage' }, nw: {} } }, opts);
  try {
    const { app, store, devices } = await server();
    store.update((d) => d.controllers.push({ id: 'garage', name: 'Garage', host: garage.host, addedAt: '' }));
    devices.sync();
    await app.inject({ method: 'POST', url: '/api/controllers/garage/backups', headers: HOST });
    const cfg = (await app.inject({ url: '/api/controllers/garage/backups', headers: HOST })).json().find((b: { kind: string }) => b.kind === 'cfg');
    const restore = () => app.inject({ method: 'POST', url: '/api/controllers/garage/restore-cfg', headers: HOST, payload: { backupId: cfg.id } });
    const cut = await restore();
    assert.equal(cut.statusCode, 400);
    assert.match(cut.json().error, /before confirming the upload.*Don't turn it off/);
    assert.equal(garage.uploads.length, 1);

    opts.refuseUploads = 500;
    const broken = await restore();
    assert.equal(broken.statusCode, 400);
    assert.match(broken.json().error, /may be damaged \(HTTP 500 on \/upload\)\. Don't turn it off/);

    opts.refuseUploads = 401;
    assert.equal((await restore()).json().error, 'Garage refused the upload: HTTP 401 on /upload');
    assert.deepEqual(garage.states, [], 'no restart was sent');
  } finally {
    await garage.close();
  }
});

test('seasons: saved through the group PATCH, and a playlist can be imported into one', async () => {
  const tree = await fakeWled({ 'presets.json': { '0': {}, '1': { n: 'Red' }, '9': { n: 'Spooky', playlist: { ps: [1, 1], dur: [300, 150] } } }, 'cfg.json': { id: { name: 'Tree' }, nw: {} } });
  try {
    const { app, store, devices } = await server();
    store.update((d) => d.controllers.push({ id: 'tree', name: 'Tree', host: tree.host, addedAt: '' }));
    devices.sync();
    const g = (await app.inject({ method: 'POST', url: '/api/groups', headers: HOST, payload: { name: 'Front' } })).json();
    assert.deepEqual(g.seasons, []);
    const bad = await app.inject({ method: 'PATCH', url: `/api/groups/${g.id}`, headers: HOST, payload: { seasons: [{ name: 'Halloween', dateFrom: '10-01' }] } });
    assert.equal(bad.statusCode, 400);
    const r = await app.inject({
      method: 'PATCH',
      url: `/api/groups/${g.id}`,
      headers: HOST,
      payload: { controllerIds: ['tree'], seasons: [{ id: 'hw', name: 'Halloween', dateFrom: '10-01', dateTo: '10-31', steps: [] }] },
    });
    assert.equal(r.statusCode, 200, r.body);
    const imp = await app.inject({ method: 'POST', url: `/api/groups/${g.id}/import-playlist`, headers: HOST, payload: { controllerId: 'tree', presetId: 9, seasonId: 'hw' } });
    assert.equal(imp.statusCode, 200, imp.body);
    const saved = store.data.groups[0];
    assert.deepEqual(saved.seasons[0].steps.map((s) => [s.presetId, s.duration]), [[1, 30], [1, 15]]);
    assert.deepEqual(saved.steps, [], 'the everyday steps are untouched');
    const unknown = await app.inject({ method: 'POST', url: `/api/groups/${g.id}/import-playlist`, headers: HOST, payload: { controllerId: 'tree', presetId: 9, seasonId: 'nope' } });
    assert.equal(unknown.statusCode, 400);
  } finally {
    await tree.close();
  }
});

test('editing steps through the API: a moved step keeps playing, a removed one hands over', async () => {
  const tree = await fakeWled({
    'json/si': { state: { on: true, bri: 128, ps: 1, seg: [{ id: 0 }] }, info: { ver: '0.15.0', name: 'Tree', uptime: 5 } },
    'presets.json': { '0': {}, '1': { n: 'Red', on: true }, '2': { n: 'Green', on: true }, '3': { n: 'Blue', on: true } },
    'json/effects': ['Solid'],
    'json/palettes': ['Default'],
  });
  try {
    const { app, store, devices, conductor } = await server();
    store.update((d) => d.controllers.push({ id: 'tree', name: 'Tree', host: tree.host, addedAt: '' }));
    devices.sync();
    const deadline = Date.now() + 3000;
    while (!devices.get('tree')?.rawPresets && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.ok(devices.get('tree')?.online, 'fake controller online');

    const g = (await app.inject({ method: 'POST', url: '/api/groups', headers: HOST, payload: { name: 'Front' } })).json();
    const steps = [
      { id: 'red', presetId: 1, duration: 600 },
      { id: 'green', presetId: 2, duration: 600 },
      { id: 'blue', presetId: 3, duration: 600 },
    ];
    const set = await app.inject({ method: 'PATCH', url: `/api/groups/${g.id}`, headers: HOST, payload: { controllerIds: ['tree'], steps, enabled: true, schedule: { mode: 'manual' } } });
    assert.equal(set.statusCode, 200, set.body);
    await app.inject({ method: 'POST', url: `/api/groups/${g.id}/actions`, headers: HOST, payload: { action: 'start' } });
    await app.inject({ method: 'POST', url: `/api/groups/${g.id}/actions`, headers: HOST, payload: { action: 'jump', index: 1 } });
    assert.equal(conductor.runtime()[g.id].presetId, 2);
    await new Promise((r) => setTimeout(r, 100));
    const sent = () => tree.states.filter((s) => (s as { ps?: number }).ps !== undefined).map((s) => (s as { ps: number }).ps);
    const before = sent().length;
    assert.equal(sent().at(-1), 2);

    // Move the playing step (green) to the end: it keeps playing, at its new place, without a re-send.
    const moved = [steps[0], steps[2], steps[1]];
    await app.inject({ method: 'PATCH', url: `/api/groups/${g.id}`, headers: HOST, payload: { steps: moved } });
    assert.equal(conductor.runtime()[g.id].stepIndex, 2);
    assert.equal(conductor.runtime()[g.id].presetId, 2);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(sent().length, before, 'not sent again');

    // Remove it: the show moves on to whatever step is current now, and sends it.
    await app.inject({ method: 'PATCH', url: `/api/groups/${g.id}`, headers: HOST, payload: { steps: [steps[0], steps[2]] } });
    assert.notEqual(conductor.runtime()[g.id].presetId, 2);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(sent().length, before + 1);
    assert.equal(sent().at(-1), conductor.runtime()[g.id].presetId);
  } finally {
    await tree.close();
  }
});

test('stop runs the end preset; lights-off turns the power off', async () => {
  const tree = await fakeWled({
    'json/si': { state: { on: true, bri: 128, ps: 1, seg: [{ id: 0 }] }, info: { ver: '0.15.0', name: 'Tree', uptime: 5 } },
    'presets.json': { '0': {}, '1': { n: 'Red', on: true }, '9': { n: 'Daytime', on: true } },
    'json/effects': ['Solid'],
    'json/palettes': ['Default'],
  });
  try {
    const { app, store, devices } = await server();
    store.update((d) => d.controllers.push({ id: 'tree', name: 'Tree', host: tree.host, addedAt: '' }));
    devices.sync();
    const deadline = Date.now() + 3000;
    while (!devices.get('tree')?.rawPresets && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    assert.ok(devices.get('tree')?.online, 'fake controller online');

    const g = (await app.inject({ method: 'POST', url: '/api/groups', headers: HOST, payload: { name: 'Front' } })).json();
    const set = await app.inject({
      method: 'PATCH',
      url: `/api/groups/${g.id}`,
      headers: HOST,
      payload: { controllerIds: ['tree'], steps: [{ presetId: 1, duration: 600 }], enabled: true, schedule: { mode: 'always' }, offAction: { type: 'preset', presetId: 9 } },
    });
    assert.equal(set.statusCode, 200, set.body);
    const act = (action: string) => app.inject({ method: 'POST', url: `/api/groups/${g.id}/actions`, headers: HOST, payload: { action } });
    const last = async () => {
      await new Promise((r) => setTimeout(r, 100));
      return tree.states.at(-1) as Record<string, unknown>;
    };
    const hold = async () => (await app.inject({ url: '/api/snapshot', headers: HOST })).json().runtime[g.id].hold;

    assert.equal((await act('stop')).statusCode, 200);
    assert.equal((await last()).ps, 9);
    assert.equal((await hold()).powerOff, false);

    assert.equal((await act('lights-off')).statusCode, 200);
    const off = await last();
    assert.equal(off.on, false);
    assert.equal(off.ps, undefined);
    const h = await hold();
    assert.equal(h.reason, 'Lights off');
    assert.equal(h.powerOff, true);
    assert.equal(h.resumesAt, null);
  } finally {
    await tree.close();
  }
});

/** Send a raw HTTP request line, so nothing normalizes the path first. */
async function raw(app: FastifyInstance, target: string, extra = '', method = 'GET'): Promise<number> {
  const { createConnection } = await import('node:net');
  if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as { port: number }).port;
  return new Promise((resolve, reject) => {
    const s = createConnection(port, '127.0.0.1', () => {
      s.write(`${method} ${target} HTTP/1.1\r\nHost: 192.168.1.20:8080\r\n${extra}Content-Length: ${method === 'POST' ? 15 : 0}\r\nConnection: close\r\n\r\n${method === 'POST' ? '{"name":"Evil"}' : ''}`);
    });
    let buf = '';
    s.on('data', (d) => (buf += d));
    s.on('end', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(buf)?.[1])));
    s.on('error', reject);
  });
}

test('the password and the same-origin guard cannot be dodged with an encoded or absolute path', async () => {
  const { app } = await server({ password: 'hunter2' });
  assert.equal(await raw(app, '/%61pi/snapshot'), 401);
  assert.equal(await raw(app, '/%61pi/export'), 401);
  assert.equal(await raw(app, 'http://192.168.1.20:8080/api/snapshot'), 401);
  assert.equal(await raw(app, '/api/snapshot', 'Authorization: Bearer hunter2\r\n'), 200);
  // Same-origin: a POST from another site is refused however the path is written.
  const evil = 'Origin: http://evil.example\r\nContent-Type: application/json\r\nAuthorization: Bearer hunter2\r\n';
  assert.equal(await raw(app, '/api/groups', evil, 'POST'), 403);
  assert.equal(await raw(app, '/%61pi/groups', evil, 'POST'), 403);
  assert.equal(await raw(app, '/%61pi/live', 'Origin: http://evil.example\r\nAuthorization: Bearer hunter2\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n'), 403);
});

test('wrong passwords in the Authorization header are limited too; a broken cookie is just "signed out"', async () => {
  const { app } = await server({ password: 'hunter2' });
  for (let i = 0; i < 10; i++) {
    const r = await app.inject({ url: '/api/snapshot', headers: { ...HOST, authorization: `Bearer guess${i}` } });
    assert.equal(r.statusCode, 401);
  }
  const limited = await app.inject({ url: '/api/snapshot', headers: { ...HOST, authorization: 'Bearer hunter2' } });
  assert.equal(limited.statusCode, 429);
  const bad = await app.inject({ url: '/api/session', headers: { ...HOST, cookie: 'wledc_session=%ZZ' } });
  assert.equal(bad.statusCode, 200);
  assert.equal(bad.json().signedIn, false);
});

test('rehearse action: seconds per step and season are checked; volts are saved on the controller', async () => {
  const { app, store } = await server();
  store.update((d) => d.controllers.push({ id: 'tree', name: 'Tree', host: '192.168.1.50', addedAt: '' }));
  const g = (await app.inject({ method: 'POST', url: '/api/groups', headers: HOST, payload: { name: 'Yard' } })).json();
  await app.inject({ method: 'PATCH', url: `/api/groups/${g.id}`, headers: HOST, payload: { controllerIds: ['tree'], steps: [{ presetId: 1, duration: 60 }], enabled: true } });
  const act = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: `/api/groups/${g.id}/actions`, headers: HOST, payload });
  assert.match((await act({ action: 'rehearse', stepSec: 2 })).json().error, /from 5 to 300/);
  assert.match((await act({ action: 'rehearse', seasonId: 'nope' })).json().error, /Unknown season/);
  const ok = await act({ action: 'rehearse', stepSec: 10 });
  assert.equal(ok.statusCode, 200, ok.body);
  const snap = (await app.inject({ url: '/api/snapshot', headers: HOST })).json();
  assert.equal(snap.runtime[g.id].phase, 'rehearsal');
  assert.equal((await act({ action: 'rehearse-end' })).statusCode, 200);

  const v = await app.inject({ method: 'PATCH', url: '/api/controllers/tree', headers: HOST, payload: { volts: 12 } });
  assert.equal(v.json().volts, 12);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/controllers/tree', headers: HOST, payload: { volts: 'x' } })).statusCode, 400);
});

test('one-off dates: set-night changes one date, upcoming lists the nights, bad input is refused', async () => {
  const { app, store } = await server();
  const g = (await app.inject({ method: 'POST', url: '/api/groups', headers: HOST, payload: { name: 'Yard' } })).json();
  await app.inject({ method: 'PATCH', url: `/api/groups/${g.id}`, headers: HOST, payload: { schedule: { mode: 'times', startTime: '17:00', stopTime: '23:00' } } });
  const act = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: `/api/groups/${g.id}/actions`, headers: HOST, payload });
  const nights = (await app.inject({ url: `/api/groups/${g.id}/upcoming`, headers: HOST })).json().nights;
  assert.equal(nights.length, 14);
  const day = nights[3].date;
  assert.equal((await act({ action: 'set-night', date: day, night: { off: true } })).statusCode, 200);
  assert.equal((await act({ action: 'set-night', date: nights[5].date, night: { stop: '01:00' } })).statusCode, 200);
  const grp = () => store.data.groups.find((x) => x.id === g.id)!;
  assert.deepEqual(grp().exceptions, [{ date: day, off: true }, { date: nights[5].date, stop: '01:00' }]);
  const after = (await app.inject({ url: `/api/groups/${g.id}/upcoming`, headers: HOST })).json().nights;
  assert.equal(after[3].reason, 'skipped');
  assert.equal((await act({ action: 'set-night', date: day, night: null })).statusCode, 200);
  assert.equal(grp().exceptions!.length, 1);
  assert.match((await act({ action: 'set-night', date: '2020-01-01', night: { off: true } })).json().error, /passed/);
  assert.match((await act({ action: 'set-night', date: day, night: { stop: '25:00' } })).json().error, /stop time/);
  assert.match((await act({ action: 'set-night', date: 'soon' })).json().error, /date like/);
  for (const night of ['off', true, [1, 2]]) assert.match((await act({ action: 'set-night', date: day, night })).json().error, /night must be an object/);
  await app.inject({ method: 'PATCH', url: `/api/groups/${g.id}`, headers: HOST, payload: { schedule: { mode: 'always' } } });
  assert.match((await act({ action: 'set-night', date: day, night: { off: true } })).json().error, /only for a show on a schedule/);
  assert.match((await act({ action: 'extend', minutes: 0 })).json().error, /1 to 720/);
});

test('a settings fix whose reply is cut off by the restart counts as sent, once', async () => {
  const wled = await fakeWled(
    {
      'json/si': { info: { ver: '0.15.0', name: 'Tree', mac: 'aabbcc001122' }, state: { on: false, bri: 128, ps: -1, pl: -1, seg: [] } },
      'cfg.json': { id: { name: 'Tree' }, nw: {}, if: { sync: { send: { en: true, dir: true } } }, def: { ps: 0, on: false } },
      'presets.json': { '0': {} },
    },
    { cutUploadReply: true },
  );
  try {
    const { app, store, devices } = await server();
    store.update((d) => d.controllers.push({ id: 'tree', name: 'Tree', host: wled.host, addedAt: '' }));
    devices.sync();
    const deadline = Date.now() + 3000;
    while (!devices.get('tree')?.online && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    await app.inject({ method: 'POST', url: '/api/controllers/tree/check-settings', headers: HOST });
    const fixed = await app.inject({ method: 'POST', url: '/api/controllers/tree/fix-settings', headers: HOST, payload: { checks: ['udp-send'] } });
    assert.equal(fixed.statusCode, 200, fixed.body);
    assert.equal(wled.uploads.length, 1, 'not sent again, and the old settings not put back');
  } finally {
    await wled.close();
  }
});

test('a settings upload that fails for good says not to turn the controller off, and nothing about its power', async () => {
  const { audit } = await server();
  // A controller that is gone: the upload and putting the old file back are both refused.
  const gone = await fakeWled({});
  await gone.close();
  const c = { id: 'tree', name: 'Tree', host: gone.host };
  await assert.rejects((audit as unknown as { upload(c: object, text: string, was: string): Promise<void> }).upload(c, '{}', '{}'), (e: Error) => {
    assert.match(e.message, /may be damaged \(it stopped responding\)\. Don't turn it off;/);
    assert.doesNotMatch(e.message, /power/);
    return true;
  });
});

test('WLED settings check: found on the controller, fixed after a backup, then the controller restarts', async () => {
  const cfg = { id: { name: 'Tree' }, nw: {}, if: { sync: { recv: { bri: false }, send: { en: true, dir: true } } }, timers: { ins: [{ en: 1, hour: 7, min: 30, macro: 4, dow: 127 }] }, def: { ps: 0, on: false } };
  const wled = await fakeWled({
    'json/si': { info: { ver: '0.15.0', name: 'Tree', mac: 'aabbcc001122' }, state: { on: false, bri: 128, ps: -1, pl: -1, seg: [], nl: { on: true, rem: 300 } } },
    'cfg.json': cfg,
    'presets.json': { '0': {} },
  });
  try {
    const { app, store, devices, backups } = await server();
    store.update((d) => d.controllers.push({ id: 'tree', name: 'Tree', host: wled.host, addedAt: '' }));
    devices.sync();
    const deadline = Date.now() + 3000;
    while (!devices.get('tree')?.online && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const checked = await app.inject({ method: 'POST', url: '/api/controllers/tree/check-settings', headers: HOST });
    assert.equal(checked.statusCode, 200, checked.body);
    assert.deepEqual(checked.json().checks.map((c: { id: string }) => c.id).sort(), ['nightlight', 'timers', 'udp-send']);
    const snap = (await app.inject({ url: '/api/snapshot', headers: HOST })).json();
    assert.equal(snap.audit.tree.checks.length, 3);

    assert.equal((await app.inject({ method: 'POST', url: '/api/controllers/tree/fix-settings', headers: HOST, payload: { checks: ['bogus'] } })).statusCode, 400);
    const fixed = await app.inject({ method: 'POST', url: '/api/controllers/tree/fix-settings', headers: HOST, payload: { checks: ['udp-send', 'timers', 'nightlight'] } });
    assert.equal(fixed.statusCode, 200, fixed.body);
    assert.equal(fixed.json().restarting, true);
    const up = wled.uploads.find((u) => u.name === '/cfg.json');
    assert.ok(up, 'cfg.json uploaded');
    const sent = JSON.parse(up!.body);
    assert.equal(sent.if.sync.send.en, false);
    assert.equal(sent.timers.ins[0].en, 0);
    // The restart ends the nightlight too.
    assert.deepEqual(wled.states, [{ rb: true }]);
    // What was fixed stops showing straight away, before it is read again.
    assert.equal((await app.inject({ url: '/api/snapshot', headers: HOST })).json().audit.tree.checks.length, 0);
    assert.ok((await backups.list('tree')).some((b) => b.kind === 'cfg'), 'backed up first');
  } finally {
    await wled.close();
  }
});

test('Find chat ID needs a token, and a malformed one is refused before anything is sent', async () => {
  const { app } = await server();
  const none = await app.inject({ method: 'POST', url: '/api/alerts/telegram/chats', headers: HOST, payload: {} });
  assert.equal(none.statusCode, 400);
  assert.match(none.json().error, /bot token first/);
  const bad = await app.inject({ method: 'POST', url: '/api/alerts/telegram/chats', headers: HOST, payload: { token: '1/../x' } });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /not a Telegram bot token/);
  const wrongType = await app.inject({ method: 'POST', url: '/api/alerts/telegram/chats', headers: HOST, payload: { token: 123 } });
  assert.equal(wrongType.statusCode, 400);
  assert.match(wrongType.json().error, /token must be text/);
});

test('alert and MQTT secrets never reach the browser, and saving the hidden version keeps them', async () => {
  const { app, store } = await server();
  const patch = (payload: object) => app.inject({ method: 'PATCH', url: '/api/settings', headers: HOST, payload });
  const token = `123456789:${'A'.repeat(35)}`;
  const cases = [
    { format: 'telegram', chatId: '42', url: `https://api.telegram.org/bot${token}`, secret: token, shown: 'https://api.telegram.org/bot********' },
    { format: 'discord', url: 'https://discord.com/api/webhooks/1/s3cret', secret: 's3cret', shown: 'https://discord.com/********' },
    { format: 'json', url: 'http://user:s3cret@ha.local:8123/api/webhook/x', secret: 's3cret', shown: 'http://ha.local:8123/********' },
    { format: 'json', url: 'http://10.0.0.5/?key=s3cret', secret: 's3cret', shown: 'http://10.0.0.5/********' },
    { format: 'ntfy', url: 'https://me:s3cret@ntfy.example.com/lights', secret: 's3cret', shown: 'https://me:********@ntfy.example.com/lights' },
    { format: 'ntfy', url: 'https://tk_s3cret@ntfy.example.com/lights?auth=s3cret', secret: 's3cret', shown: 'https://********@ntfy.example.com/lights?********' },
    { format: 'ntfy', url: 'https://ntfy.sh/my-lights', secret: null, shown: 'https://ntfy.sh/my-lights' },
  ];
  for (const { secret, shown, ...alerts } of cases) {
    const saved = await patch({ alerts });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().alerts.url, shown);
    const snap = await app.inject({ url: '/api/snapshot', headers: HOST });
    assert.equal(snap.json().settings.alerts.url, shown);
    if (secret) for (const r of [saved, snap]) assert.ok(!r.body.includes(secret), `${alerts.url} leaked`);

    // What the Settings page sends when something else on the card changes.
    assert.equal((await patch({ alerts: { ...saved.json().alerts, afterMinutes: 7 } })).statusCode, 200);
    assert.equal(store.data.settings.alerts.url, alerts.url);
    assert.equal(store.data.settings.alerts.afterMinutes, 7);
  }

  // The saved password can't be pointed at another server by editing the hidden address.
  await patch({ alerts: { format: 'ntfy', url: 'https://me:s3cret@ntfy.example.com/lights' } });
  const moved = await patch({ alerts: { url: 'https://me:********@evil.example/lights' } });
  assert.equal(moved.statusCode, 400);
  assert.match(moved.json().error, /whole address again/);
  assert.equal(store.data.settings.alerts.url, 'https://me:s3cret@ntfy.example.com/lights');

  for (const url of ['https://me:*******@ntfy.example.com/lights', 'https://me:****x****@ntfy.example.com/lights']) assert.equal((await patch({ alerts: { url } })).statusCode, 400, url);

  // Switching a webhook to ntfy, which shows its path, doesn't reveal it.
  await patch({ alerts: { format: 'discord', url: 'https://discord.com/api/webhooks/1/s3cret' } });
  for (const alerts of [{ format: 'ntfy' }, { format: 'ntfy', url: 'https://discord.com/********' }]) {
    const r = await patch({ alerts });
    assert.equal(r.statusCode, 400);
    assert.ok(!r.body.includes('s3cret'));
  }
  assert.equal(store.data.settings.alerts.format, 'discord');
  // Typing the whole address again does it, also when it is the same one (saved under the wrong format, say).
  await patch({ alerts: { format: 'json', url: 'https://ntfy.sh/my-lights' } });
  assert.equal((await patch({ alerts: { format: 'ntfy', url: 'https://ntfy.sh/my-lights' } })).json().alerts?.url, 'https://ntfy.sh/my-lights');
  // One asterisk in a new password isn't mistaken for the hidden one.
  for (const pw of ['Abc*123', 'Def*456']) assert.equal((await patch({ alerts: { url: `https://me:${pw}@ntfy.example.com/lights` } })).statusCode, 200, pw);
  assert.equal(store.data.settings.alerts.url, 'https://me:Def*456@ntfy.example.com/lights');
  await patch({ alerts: { format: 'ntfy', url: 'https://me:s3cret@ntfy.example.com/lights' } });

  const mqtt = await patch({ mqtt: { url: 'mqtt://ha:s3cret@10.0.0.9:1883', username: '', password: 'pw-s3cret' } });
  assert.equal(mqtt.json().mqtt.url, 'mqtt://ha:********@10.0.0.9:1883');
  assert.ok(!mqtt.body.includes('s3cret'));
  assert.equal((await patch({ mqtt: { ...mqtt.json().mqtt, prefix: 'yard' } })).statusCode, 200);
  assert.deepEqual([store.data.settings.mqtt.url, store.data.settings.mqtt.password, store.data.settings.mqtt.prefix], ['mqtt://ha:s3cret@10.0.0.9:1883', 'pw-s3cret', 'yard']);
  assert.equal((await patch({ mqtt: { url: 'mqtt://ha:********@10.0.0.10:1883' } })).statusCode, 400);

  // The saved password only goes to the address it was saved for.
  const settings = () => store.data.settings.mqtt;
  assert.equal((await patch({ mqtt: { url: 'mqtt://Broker.local', password: 'pw-s3cret' } })).statusCode, 200);
  const elsewhere = ['mqtt://evil.example', 'mqtt://broker.local:1884', 'mqtts://broker.local', 'ws://broker.local:1883', 'mqtt://broker.local@evil.example', 'mqtt://evil.example/#@broker.local', 'mqtt://broker.local/other', 'mqtt://broker.local?to=other'];
  const refuses = async (url: string) => {
    for (const mqtt of [{ url }, { url, password: '********' }]) {
      const r = await patch({ mqtt });
      assert.equal(r.statusCode, 400, url);
      assert.match(r.json().error, /Enter the password again/);
      assert.ok(!r.body.includes('s3cret'));
    }
  };
  for (const url of elsewhere) await refuses(url);
  assert.deepEqual([settings().url, settings().password], ['mqtt://Broker.local', 'pw-s3cret']);
  for (const url of ['mqtt://broker.local:1883', 'mqtt://broker.local/', 'mqtt://lights@broker.local', 'mqtt://broker.local']) {
    assert.equal((await patch({ mqtt: { url, password: '********' } })).statusCode, 200, url);
    assert.equal(settings().password, 'pw-s3cret');
  }
  // Turning MQTT off first is no way around it. The old address isn't known any more, so it is refused too.
  assert.equal((await patch({ mqtt: { url: null } })).statusCode, 200);
  await refuses('mqtt://evil.example');
  await refuses('mqtt://broker.local');
  assert.equal(settings().url, null);
  // A new password, or none, goes with a new address; without a saved one there is nothing to ask for.
  assert.equal((await patch({ mqtt: { url: 'mqtt://10.0.0.11', password: 'other' } })).statusCode, 200);
  assert.equal((await patch({ mqtt: { url: 'mqtt://10.0.0.12', password: '' } })).statusCode, 200);
  assert.equal((await patch({ mqtt: { url: 'mqtt://10.0.0.13' } })).statusCode, 200);
  assert.deepEqual([settings().url, settings().password], ['mqtt://10.0.0.13', '']);

  // Clearing still turns them off, and the setup file still has everything.
  assert.match((await app.inject({ url: '/api/export', headers: HOST })).body, /me:s3cret@/);
  assert.equal((await patch({ alerts: { url: null }, mqtt: { url: null } })).statusCode, 200);
  assert.equal(store.data.settings.alerts.url, null);
});

test('the saved MQTT password stays with its broker, also with TLS, WebSockets and IPv6, and an import never picks it up', async () => {
  const { app, store } = await server();
  const patch = (mqtt: object) => app.inject({ method: 'PATCH', url: '/api/settings', headers: HOST, payload: { mqtt } });
  const cases = [
    { saved: 'mqtts://b.local', same: ['mqtts://b.local:8883', 'mqtts://B.local/'], other: ['mqtt://b.local', 'mqtt://b.local:8883', 'mqtts://b.local:1883'] },
    { saved: 'wss://b.local/mqtt', same: ['wss://b.local:443/mqtt/'], other: ['ws://b.local/mqtt', 'ws://b.local:443/mqtt', 'wss://b.local/other', 'wss://evil.example\\@b.local/mqtt'] },
    { saved: 'ws://b.local', same: ['ws://b.local:80'], other: ['ws://b.local:81', 'ws://evil.example\\@b.local', 'ws://evil.example/@b.local'] },
    // An address is saved without a "/" at its end, so the first of these is saved as the same one.
    { saved: 'ws://b.local/mqtt?to=a', same: ['ws://b.local/mqtt?to=a/', 'ws://b.local:80/mqtt?to=a'], other: ['ws://b.local/mqtt?to=b', 'ws://b.local/mqtt'] },
    { saved: 'mqtt://[::1]', same: ['mqtt://[::1]:1883', 'mqtt://[0:0::1]'], other: ['mqtt://[::1]:1884', 'mqtt://[::2]'] },
    { saved: 'mqtt://b.local', same: ['mqtt://a@b.local'], other: ['mqtt://evil.example?@b.local', 'mqtt://evil.example/@b.local', 'mqtt://b.local.evil.example'] },
  ];
  for (const { saved, same, other } of cases) {
    for (const url of other) {
      await patch({ url: saved, password: 's3cret' });
      assert.equal((await patch({ url, password: '********' })).statusCode, 400, `${saved} -> ${url}`);
      assert.equal(store.data.settings.mqtt.url, saved);
    }
    for (const url of same) {
      await patch({ url: saved, password: 's3cret' });
      assert.equal((await patch({ url, password: '********' })).statusCode, 200, `${saved} -> ${url}`);
      assert.equal(store.data.settings.mqtt.password, 's3cret');
    }
  }

  const file = JSON.parse((await app.inject({ url: '/api/export', headers: HOST })).body);
  const imports = async (mqtt: object) => {
    const content = JSON.stringify({ ...file, settings: { ...file.settings, mqtt: { ...file.settings.mqtt, ...mqtt } } });
    const r = await app.inject({ method: 'POST', url: '/api/import', headers: HOST, payload: { content } });
    assert.equal(r.statusCode, 200, r.body);
    return [store.data.settings.mqtt.url, store.data.settings.mqtt.password];
  };
  assert.deepEqual(await imports({ url: 'mqtt://10.0.0.20', password: 'from the file' }), ['mqtt://10.0.0.20', 'from the file']);
  assert.deepEqual(await imports({ url: 'mqtt://evil.example', password: '********' }), ['mqtt://evil.example', '']);
});

test('settings/check says which shows a location would start, and saves nothing', async () => {
  const { app, store, conductor } = await server();
  conductor.startsWith = (patch) => (patch.latitude === 40.71 ? [{ name: 'Yard' } as never] : []);
  const check = (payload: object) => app.inject({ method: 'POST', url: '/api/settings/check', headers: HOST, payload });
  assert.deepEqual((await check({ latitude: 40.71, longitude: -74.01 })).json(), { starts: ['Yard'] });
  assert.deepEqual((await check({ timezone: 'UTC' })).json(), { starts: [] });
  assert.equal((await check({ latitude: 200 })).statusCode, 400);
  assert.equal(store.data.settings.latitude, null);
  assert.equal(store.data.settings.timezone, null);
});
