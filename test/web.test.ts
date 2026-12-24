// Serving the built web app: compression, caching, and what isn't there.

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerWeb } from '../server/web.js';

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
