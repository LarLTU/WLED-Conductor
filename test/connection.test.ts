// The live link to a controller, against a fake WLED (HTTP + WebSocket) on 127.0.0.1.

import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, test } from 'node:test';
import { WebSocketServer, type WebSocket } from 'ws';
import { connectionProblem, getJson, MAX_REPLY, type WledHttpError } from '../server/wled/client.js';
import { DeviceConnection, timing } from '../server/wled/connection.js';

const DEFAULTS = { ...timing };

interface FakeOpts {
  /** Accept WebSocket connections. */
  ws: boolean;
  /** Delay before a preset sent over HTTP takes effect (WLED loads it on its next loop). */
  applyDelayMs?: number;
}

/** Just enough of WLED for the connection: /json/si, /json/state, presets, effects, palettes and /ws. */
async function fakeWled(opts: FakeOpts) {
  const state = { on: true, bri: 128, ps: 1, pl: -1, seg: [{ id: 0, fx: 0, pal: 0, col: [[255, 0, 0]] }] };
  const info = { ver: '0.15.0', name: 'Fake', mac: 'aabbccddeeff', ip: '127.0.0.1', uptime: 100, leds: { count: 30 }, fs: { pmt: 1 } };
  const f = {
    state,
    info,
    failing: false,
    acceptWs: opts.ws,
    /** Added to the first message on a socket. */
    extra: {} as Record<string, unknown>,
    wsAttempts: [] as number[],
    wsReceived: [] as Record<string, unknown>[],
    posts: [] as Record<string, unknown>[],
    sockets: new Set<WebSocket>(),
    host: '',
    push() {
      for (const s of f.sockets) s.send(JSON.stringify({ state, info }));
    },
    close: async () => {},
  };
  const apply = (body: Record<string, unknown>) => {
    if (typeof body.on === 'boolean') state.on = body.on;
    if (typeof body.bri === 'number') state.bri = body.bri;
    if (typeof body.ps === 'number') state.ps = body.ps;
  };
  const srv: Server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (f.failing) {
        res.statusCode = 500;
        return res.end();
      }
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/json/si') return res.end(JSON.stringify({ state, info }));
      if (req.url === '/presets.json') return res.end(JSON.stringify({ '0': {}, '1': { n: 'Red' }, '2': { n: 'Green' } }));
      if (req.url === '/json/effects') return res.end('["Solid"]');
      if (req.url === '/json/palettes') return res.end('["Default"]');
      if (req.method === 'POST' && req.url === '/json/state') {
        const b = JSON.parse(body);
        f.posts.push(b);
        // The reply shows the old state; the preset loads a moment later.
        const reply = JSON.stringify(state);
        setTimeout(() => apply(b), opts.applyDelayMs ?? 0);
        return res.end(reply);
      }
      res.statusCode = 404;
      res.end();
    });
  });
  const wss = new WebSocketServer({ noServer: true });
  srv.on('upgrade', (req, socket, head) => {
    // The client may reset a refused or dropped socket; that must not crash the test run.
    socket.on('error', () => {});
    f.wsAttempts.push(Date.now());
    if (!f.acceptWs || f.failing) {
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      f.sockets.add(ws);
      ws.on('close', () => f.sockets.delete(ws));
      ws.on('message', (d) => {
        const msg = JSON.parse(d.toString());
        f.wsReceived.push(msg);
        if (msg.v) return ws.send(JSON.stringify({ state, info }));
        apply(msg);
        ws.send(JSON.stringify({ state }));
      });
      ws.send(JSON.stringify({ state, info, ...f.extra }));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  f.host = `127.0.0.1:${(srv.address() as { port: number }).port}`;
  f.close = async () => {
    for (const s of f.sockets) s.terminate();
    wss.close();
    srv.closeAllConnections();
    await new Promise<void>((r) => srv.close(() => r()));
  };
  return f;
}

const wait = async (cond: () => boolean, what: string, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let conn: DeviceConnection | null = null;
let fake: Awaited<ReturnType<typeof fakeWled>> | null = null;

beforeEach(() => {
  Object.assign(timing, { poll: 10_000, readback: 100, onlineGrace: 400, wsIdleTimeout: 35_000, wsPing: 15_000, wsRetry: 50, wsRetryMax: 400 });
});

afterEach(async () => {
  conn?.stop();
  conn = null;
  await fake?.close();
  fake = null;
  Object.assign(timing, DEFAULTS);
});

test('without a socket it uses HTTP, and reads the state back after a command', async () => {
  fake = await fakeWled({ ws: false, applyDelayMs: 30 });
  conn = new DeviceConnection('c1', fake.host);
  conn.start();
  await wait(() => conn!.online, 'online');
  assert.equal(conn.transport, 'http');
  await wait(() => conn!.presets.length === 2, 'presets');
  assert.equal(conn.state?.ps, 1);

  await conn.send({ ps: 2 });
  assert.deepEqual(fake.posts.at(-1), { ps: 2 });
  // The POST reply still showed preset 1, and the next poll is 10 s away: only the read-back finds preset 2.
  await wait(() => conn!.state?.ps === 2, 'read-back', 1000);
});

test('a controller that stops answering stays online through the grace time, then goes offline once', async () => {
  timing.poll = 50;
  fake = await fakeWled({ ws: false });
  conn = new DeviceConnection('c1', fake.host);
  const events: string[] = [];
  conn.on('online', () => events.push('online'));
  conn.on('offline', () => events.push('offline'));
  conn.start();
  await wait(() => conn!.online, 'online');

  fake.failing = true;
  const failedAt = Date.now();
  await sleep(200);
  assert.equal(conn.online, true, 'still online inside the grace time');
  await wait(() => !conn!.online, 'offline', 2000);
  assert.ok(Date.now() - failedAt >= timing.onlineGrace - 60, 'not before the grace time');
  assert.equal(conn.state, null);
  // Refused socket retries in the meantime don't replace the reason with their own.
  const attempts = fake.wsAttempts.length;
  const reasons = new Set<string | undefined>();
  await wait(() => (reasons.add(conn!.error ?? undefined), fake!.wsAttempts.length >= attempts + 2), 'socket retries', 5000);
  assert.deepEqual([...reasons], ['HTTP 500 on /json/si']);

  fake.failing = false;
  await wait(() => conn!.online, 'back online');
  assert.deepEqual(events, ['online', 'offline', 'online']);
});

test('a controller that can\'t be reached says what to check, not an error code', async () => {
  timing.poll = 50;
  fake = await fakeWled({ ws: false });
  conn = new DeviceConnection('c1', fake.host);
  conn.start();
  await wait(() => conn!.online, 'online');
  await fake.close();
  await wait(() => !conn!.online, 'offline', 3000);
  assert.equal(conn.status().error, 'Not responding. Check its power and Wi-Fi.');

  // The code stays on the error, for the config upload that has to tell a cut-off reply from no answer.
  await assert.rejects(getJson(fake.host, '/json/info'), (e: WledHttpError) => {
    assert.equal(e.code, 'ECONNREFUSED');
    assert.equal(e.message, `${fake!.host}: Not responding. Check its power and Wi-Fi.`);
    return true;
  });
  await assert.rejects(getJson('127.0.0.1:99999', '/json/info'), /That address doesn't work/);
  assert.equal(connectionProblem('ENOTFOUND'), "Can't find it on the network. Check its address.");
});

test('a reply that stops halfway counts as not responding', async () => {
  const srv = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"state":');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    await assert.rejects(getJson(host, '/json/si', 200), { message: `${host}: Not responding. Check its power and Wi-Fi.` });
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
});

test('a reply that is far too large is cut off', async () => {
  let sent = 0;
  const srv = createServer((_req, res) => {
    res.on('error', () => {});
    const part = Buffer.alloc(256 * 1024, 'x');
    const more = () => {
      while (!res.destroyed && sent < MAX_REPLY * 10) {
        sent += part.length;
        if (!res.write(part)) return void res.once('drain', more);
      }
      res.end();
    };
    more();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${(srv.address() as { port: number }).port}`;
  try {
    await assert.rejects(getJson(host, '/presets.json', 5000), { message: `${host}: The reply is too large for a WLED controller. Check its address.` });
    await sleep(100);
    assert.ok(sent < MAX_REPLY * 9, `the rest is not downloaded (${sent} bytes sent)`);
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
  }
});

test('a live message that is far too large is not used: HTTP takes over, and the socket is retried less and less often', async () => {
  fake = await fakeWled({ ws: true });
  fake.extra = { pad: 'x'.repeat(MAX_REPLY) };
  conn = new DeviceConnection('c1', fake.host);
  conn.start();
  await wait(() => conn!.online && conn!.transport === 'http', 'HTTP fallback');
  await wait(() => fake!.wsAttempts.length >= 7, 'retries', 5000);
  const gaps = fake.wsAttempts.slice(1).map((t, i) => t - fake!.wsAttempts[i]);
  // The first gaps vary: coming online over HTTP also tries the socket again.
  assert.ok(gaps[5] > timing.wsRetryMax * 0.7, `delays should grow: ${gaps.join(', ')}`);
  assert.ok(fake.sockets.size <= 1, `${fake.sockets.size} sockets still open`);

  fake.extra = {};
  await wait(() => conn!.transport === 'ws' && fake!.sockets.size === 1, 'socket again', 3000);
  fake.state.ps = 2;
  fake.push();
  await wait(() => conn!.state?.ps === 2, 'pushed state');
});

test('the socket is preferred: pushed state arrives and commands go over it', async () => {
  fake = await fakeWled({ ws: true });
  conn = new DeviceConnection('c1', fake.host);
  conn.start();
  await wait(() => conn!.online && conn!.transport === 'ws', 'socket');
  const states: number[] = [];
  conn.on('state', (s: { ps: number }) => states.push(s.ps));

  fake.state.ps = 2; // changed in the WLED app
  fake.push();
  await wait(() => states.includes(2), 'pushed state');

  const posts = fake.posts.length;
  await conn.send({ ps: 1, udpn: { nn: true } });
  await wait(() => fake!.wsReceived.some((m) => m.ps === 1), 'command over the socket');
  assert.equal(fake.posts.length, posts, 'no HTTP POST while the socket is open');
  await wait(() => conn!.state?.ps === 1, 'state reply');
});

test('a dropped socket falls back to HTTP, retries with growing delays, and comes back', async () => {
  fake = await fakeWled({ ws: true });
  conn = new DeviceConnection('c1', fake.host);
  conn.start();
  await wait(() => conn!.transport === 'ws', 'socket');

  fake.acceptWs = false;
  const before = fake.wsAttempts.length;
  for (const s of fake.sockets) s.terminate();
  await wait(() => conn!.transport === 'http', 'HTTP fallback');
  assert.equal(conn.online, true, 'HTTP keeps it online');
  await wait(() => fake!.wsAttempts.length - before >= 5, 'retries', 3000);
  const at = fake.wsAttempts.slice(before);
  const gaps = at.slice(1).map((t, i) => t - at[i]);
  assert.ok(gaps[3] > gaps[0] * 2.5, `delays should grow: ${gaps.join(', ')}`);
  assert.ok(Math.max(...gaps) < timing.wsRetryMax + 150, `delays are capped: ${gaps.join(', ')}`);

  fake.acceptWs = true;
  await wait(() => conn!.transport === 'ws', 'socket again', 2000);
});

test('uptime going backwards counts as a reboot', async () => {
  timing.poll = 50;
  fake = await fakeWled({ ws: false });
  conn = new DeviceConnection('c1', fake.host);
  let rebooted = 0;
  conn.on('rebooted', () => rebooted++);
  conn.start();
  await wait(() => conn!.online, 'online');
  fake.info.uptime = 200;
  await sleep(120);
  assert.equal(rebooted, 0);
  fake.info.uptime = 3;
  await wait(() => rebooted === 1, 'rebooted');
  assert.equal(conn.online, true);
});

test('presets are re-read when the controller says they changed', async () => {
  timing.poll = 50;
  fake = await fakeWled({ ws: false });
  conn = new DeviceConnection('c1', fake.host);
  let changed = 0;
  conn.on('presets', () => changed++);
  conn.start();
  await wait(() => conn!.presets.length === 2, 'presets');
  fake.info.fs.pmt = 2;
  // Fast polls can overlap, so the event may fire more than once here; once is what matters.
  await wait(() => changed >= 1, 'presets event');
});

test('another device answering at the address without dropping out is noticed; late answers from an old address are ignored', async () => {
  timing.poll = 50;
  fake = await fakeWled({ ws: false });
  conn = new DeviceConnection('c1', fake.host);
  let macs = 0;
  conn.on('mac', () => macs++);
  conn.start();
  await wait(() => conn!.online, 'online');
  fake.info.mac = '112233445566';
  fake.info.uptime += 1;
  await wait(() => macs === 1, 'mac event');
  assert.equal(conn.online, true);
  // A new address: what the old one says from now on doesn't count.
  conn.setHost('127.0.0.1:1');
  await sleep(150);
  assert.equal(conn.info, null);
  assert.equal(conn.online, false);
});

test('a MAC first heard after coming online is checked too', async () => {
  fake = await fakeWled({ ws: false });
  conn = new DeviceConnection('c1', fake.host);
  let macs = 0;
  conn.on('mac', () => macs++);
  conn['online'] = true; // as after a socket message with state only
  conn['applyInfo']({ ...fake.info });
  assert.equal(macs, 1);
});
