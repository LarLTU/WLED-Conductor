// Takes the README screenshots (docs/screenshots/) of the built UI running a
// show on three fake controllers. Nothing here touches real controllers:
// discovery is off, the setup starts empty in a temporary folder, and the
// only controllers are the fakes on 127.0.0.1.
//
//   npm run screenshots
//
// Needs Chromium for Playwright once: npx playwright install --only-shell chromium

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';

const APP_PORT = 8791;
const MOCK_PORT = 9401;
const APP = `http://127.0.0.1:${APP_PORT}`;
const OUT = path.resolve('docs/screenshots');

const data = mkdtempSync(path.join(tmpdir(), 'wledc-shots-'));
const children: ChildProcess[] = [];
const cleanup = () => {
  for (const c of children) c.kill('SIGTERM');
  rmSync(data, { recursive: true, force: true });
};
process.on('exit', cleanup);

children.push(
  spawn(process.execPath, ['--import', 'tsx', 'tools/mock-wled.ts', '3', String(MOCK_PORT)], {
    env: { ...process.env, MOCK_MDNS: 'false', MOCK_WLED_VERSION: '0.15.1' },
    stdio: 'ignore',
  }),
);
children.push(
  spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    env: { ...process.env, PORT: String(APP_PORT), HOST: '127.0.0.1', DATA_DIR: data, DISCOVERY: 'false', PASSWORD: '', ALLOWED_HOSTS: '', TZ: 'America/New_York' },
    stdio: 'ignore',
  }),
);

async function waitFor(url: string) {
  const until = Date.now() + 30_000;
  while (!(await fetch(url).then((r) => r.ok, () => false))) {
    if (Date.now() > until) throw new Error(`${url} didn't come up`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

async function api<T = any>(method: string, p: string, body?: unknown): Promise<T> {
  const res = await fetch(APP + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  for (let i = 0; i < 3; i++) await waitFor(`http://127.0.0.1:${MOCK_PORT + i}/json/info`);
  await waitFor(`${APP}/api/health`);

  // A front yard with three controllers playing a Christmas show from sunset.
  await api('PATCH', '/api/settings', { latitude: 40.71, longitude: -74.01 });
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push((await api<{ id: string }>('POST', '/api/controllers', { host: `127.0.0.1:${MOCK_PORT + i}` })).id);
  const group = await api<{ id: string }>('POST', '/api/groups', { name: 'Front yard' });
  await api('PATCH', `/api/groups/${group.id}`, { controllerIds: ids });
  await api('POST', `/api/groups/${group.id}/import-playlist`, { controllerId: ids[0], presetId: 6 });
  await api('PATCH', `/api/groups/${group.id}`, { enabled: true, offAction: { type: 'preset', presetId: 8 } });
  await api('POST', `/api/groups/${group.id}/actions`, { action: 'start' });
  await api('POST', `/api/groups/${group.id}/actions`, { action: 'next' });
  await sleep(2500); // let every controller report the new step

  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  const shots: { name: string; tab: string; width: number; height: number; scheme: 'light' | 'dark'; full?: boolean }[] = [
    { name: 'show', tab: 'shows', width: 1280, height: 900, scheme: 'dark' },
    { name: 'show-light', tab: 'shows', width: 1280, height: 900, scheme: 'light' },
    { name: 'controllers', tab: 'controllers', width: 1280, height: 500, scheme: 'dark' },
    { name: 'phone', tab: 'shows', width: 390, height: 844, scheme: 'dark' },
  ];
  for (const s of shots) {
    const page = await browser.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: 2, colorScheme: s.scheme });
    await page.goto(`${APP}/#${s.tab}`);
    await page.locator('main').waitFor();
    await sleep(800);
    const file = path.join(OUT, `${s.name}.png`);
    await page.screenshot({ path: file, fullPage: s.full ?? false });
    console.log(`Saved ${path.relative(process.cwd(), file)}`);
    await page.close();
  }
  await browser.close();
} finally {
  cleanup();
  process.exit(0);
}
