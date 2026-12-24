// Serving the built web app: compression, caching, and what isn't there.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import Fastify, { type FastifyInstance } from 'fastify';
import { framePolicy, registerWeb } from '../server/web.js';

const PAGE = '<!doctype html><title>WLED Conductor</title>';
const SCRIPT = 'console.log("lights");'.repeat(50);
let dir: string;
let app: FastifyInstance;

before(async () => {
  dir = mkdtempSync(path.join(tmpdir(), 'wledc-web-'));
  mkdirSync(path.join(dir, 'assets'));
  for (const [name, text] of [['index.html', PAGE], ['assets/index-abc.js', SCRIPT]]) {
    writeFileSync(path.join(dir, name), text);
    writeFileSync(path.join(dir, `${name}.gz`), gzipSync(text));
    writeFileSync(path.join(dir, `${name}.br`), brotliCompressSync(text));
  }
  app = Fastify();
  await registerWeb(app, dir);
});

after(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
});

const get = (url: string, headers: Record<string, string> = {}) => app.inject({ url, headers });

test('files are sent compressed to browsers that take it', async () => {
  const gz = await get('/assets/index-abc.js', { 'accept-encoding': 'gzip, deflate' }); // over http
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.match(String(gz.headers['content-type']), /javascript/);
  assert.equal(gunzipSync(gz.rawPayload).toString(), SCRIPT);
  const br = await get('/assets/index-abc.js', { 'accept-encoding': 'gzip, deflate, br, zstd' }); // over https
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(brotliDecompressSync(br.rawPayload).toString(), SCRIPT);
  const plain = await get('/assets/index-abc.js');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.body, SCRIPT);
  for (const res of [gz, br, plain]) assert.equal(res.headers.vary, 'accept-encoding');
  const page = await get('/', { 'accept-encoding': 'gzip' });
  assert.match(String(page.headers['content-type']), /html/);
  assert.equal(gunzipSync(page.rawPayload).toString(), PAGE);
});

test('assets are kept by the browser, the page is checked every time', async () => {
  for (const encoding of ['gzip', 'br', 'identity']) {
    const headers = { 'accept-encoding': encoding };
    assert.equal((await get('/assets/index-abc.js', headers)).headers['cache-control'], 'public, max-age=31536000, immutable');
    // Also when a link inside the app is opened directly.
    for (const url of ['/', '/index.html', '/some/page']) {
      const page = await get(url, headers);
      assert.equal(page.statusCode, 200);
      assert.equal(page.headers['cache-control'], 'no-cache');
      const again = await get(url, { ...headers, 'if-none-match': String(page.headers.etag) });
      assert.equal(again.statusCode, 304);
    }
  }
});

test('an asset of another version is not found, and is not kept', async () => {
  const res = await get('/assets/index-old.js', { 'accept-encoding': 'gzip' });
  assert.equal(res.statusCode, 404);
  assert.doesNotMatch(res.body, /doctype/);
  assert.equal(res.headers['cache-control'], undefined);
  assert.equal((await get('/api/nothing')).statusCode, 404);
});

test('only the app itself and the sites allowed can show it inside their own page', async () => {
  const none = "frame-ancestors 'self'";
  // Also the answer that says the page is the same: the browser takes the headers from it.
  for (const url of ['/', '/index.html', '/some/page']) {
    const page = await get(url);
    assert.equal(page.headers['content-security-policy'], none);
    const again = await get(url, { 'if-none-match': String(page.headers.etag) });
    assert.equal(again.statusCode, 304);
    assert.equal(again.headers['content-security-policy'], none);
  }

  assert.deepEqual(framePolicy([]), { policy: none, bad: [] });
  assert.deepEqual(framePolicy([' http://homeassistant.local:8123/ ', 'https://HA.example.com/lovelace/0']), {
    policy: `${none} http://homeassistant.local:8123 https://ha.example.com`,
    bad: [],
  });
  // Nothing that means something else, or more, in the header gets into it.
  const bad = ['homeassistant.local:8123', '192.168.1.5', 'http://', 'http://*', 'https://*.example.com', "http://a;script-src'none'", 'javascript:alert(1)', 'http://[fd00::1]:8123', 'http://a.local:8123/ http://b.local:8123/', 'http://a.local/;http://b.local', 'http://ha.local:8123@other.example', 'http://home_assistant.local:8123', 'http://ha..local', `http://${'a'.repeat(64)}.local`];
  assert.deepEqual(framePolicy(bad), { policy: none, bad });
  assert.deepEqual(framePolicy(['http://homeassistant.local:8123', '*']), { policy: 'frame-ancestors *', bad: [] });
});

test('the sites allowed are in every answer with the page', async () => {
  const other = Fastify();
  const { policy } = framePolicy(['http://homeassistant.local:8123']);
  await registerWeb(other, dir, policy);
  // Also for a browser that kept the page from before the setting changed.
  const etag = String((await get('/')).headers.etag);
  for (const [headers, code] of [[{}, 200], [{ 'if-none-match': etag }, 304]] as const) {
    const res = await other.inject({ url: '/', headers });
    assert.equal(res.statusCode, code);
    assert.equal(res.headers['content-security-policy'], "frame-ancestors 'self' http://homeassistant.local:8123");
  }
  await other.close();
});
