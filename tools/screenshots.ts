// Takes the README screenshots (docs/screenshots/) of the built UI running a
// show on three fake controllers. Nothing here touches real controllers:
// discovery is off, the setup starts empty in a temporary folder, and the
// only controllers are the fakes on 127.0.0.1.
//
//   npm run screenshots
//
// Needs Chromium for Playwright once: npx playwright install --only-shell chromium
//
// The setup is made through the API. Then the app is stopped, a week of
// made-up health figures and past shows is added to its data folder (so the
// health graphs and the Activity tab have something to show), and it is
// started again for the screenshots.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type Page } from '@playwright/test';

const APP_PORT = 8791;
const MOCK_PORT = 9401;
const APP = `http://127.0.0.1:${APP_PORT}`;
const OUT = path.resolve('docs/screenshots');
const HOUR = 3_600_000;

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

function startApp(): ChildProcess {
  const app = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    env: { ...process.env, PORT: String(APP_PORT), HOST: '127.0.0.1', DATA_DIR: data, DISCOVERY: 'false', PASSWORD: '', ALLOWED_HOSTS: '', ALLOWED_FRAMES: '', TZ: 'America/New_York' },
    stdio: 'ignore',
  });
  children.push(app);
  return app;
}

async function waitFor(url: string) {
  const until = Date.now() + 30_000;
  while (!(await fetch(url).then((r) => r.ok, () => false))) {
    if (Date.now() > until) throw new Error(`${url} didn't come up`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

/** Wait until the app sees every one of these controllers online. */
async function allOnline(ids: string[]) {
  const until = Date.now() + 30_000;
  for (;;) {
    const snap = await api<{ statuses: Record<string, { online?: boolean }> }>('GET', '/api/snapshot');
    if (ids.every((id) => snap.statuses[id]?.online)) return;
    if (Date.now() > until) throw new Error("The fake controllers didn't all come online");
    await sleep(200);
  }
}

/** Wait for a fake controller to restart: stop answering, then answer again. */
async function restartOf(port: number) {
  const up = () => fetch(`http://127.0.0.1:${port}/json/info`).then((r) => r.ok, () => false);
  const until = Date.now() + 15_000;
  while (await up()) {
    if (Date.now() > until) throw new Error(`The fake controller on ${port} didn't restart`);
    await sleep(100);
  }
  await waitFor(`http://127.0.0.1:${port}/json/info`);
}

async function api<T = any>(method: string, p: string, body?: unknown): Promise<T> {
  const res = await fetch(APP + p, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error(`${method} ${p}: ${res.status} ${await res.text()}`);
  return res.json() as Promise<T>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A date `days` from today in New York, as "YYYY-MM-DD". */
const nyDate = (days: number) => new Date(Date.now() + days * 24 * HOUR).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });

/** A little noise that comes out the same on every run, so the graphs don't change each time. */
let seed = 7;
const rand = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;

/** Seven days of hourly health figures for one controller (the format of health.json). */
function healthHours(kind: 'good' | 'fair' | 'weak', restartsAt: number[]) {
  const now = Math.floor(Date.now() / HOUR) * HOUR;
  const hours = [];
  for (let i = 7 * 24 - 1; i >= 1; i--) {
    const h = now - i * HOUR;
    const hourOfDay = Number(new Date(h).toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: 'America/New_York' })) % 24;
    const showing = hourOfDay >= 17 || hourOfDay < 7;
    // The weak one drops out for an hour one night.
    const offline = kind === 'weak' && i === 52;
    const base = kind === 'good' ? 88 : kind === 'fair' ? 62 : 38;
    const sig = Math.round(Math.max(5, Math.min(100, base + (rand() - 0.5) * 14 - (kind === 'weak' && hourOfDay >= 2 && hourOfDay <= 5 ? 14 : 0))));
    const n = 60;
    hours.push({
      h,
      n,
      on: offline ? 0 : n,
      sig: offline ? 0 : sig * n,
      sigN: offline ? 0 : n,
      sigMin: offline ? null : Math.max(1, sig - Math.round(4 + rand() * 8)),
      fps: offline ? 0 : (showing ? 40 + Math.round(rand() * 3) : 42) * n,
      fpsN: offline ? 0 : n,
      w: offline || !showing ? 0 : Math.round((kind === 'good' ? 38 : 11) * (0.85 + rand() * 0.3) * n),
      wN: offline || !showing ? 0 : n,
      rb: restartsAt.filter((r) => r === i).length,
    });
  }
  return { hours, reboots: restartsAt.map((i) => now - i * HOUR + 20 * 60_000), weak: false };
}

/**
 * Past shows for the Activity tab: one a night for the last six nights that
 * have ended, at tonight's show times moved back a day at a time (sunset and
 * sunrise only move a minute or two a day).
 */
function pastShows(groupId: string, controllers: { id: string; name: string }[], tonight: { start: string; end: string }) {
  const shows = [];
  const DAY = 24 * HOUR;
  const nights = [1, 2, 3, 4, 5, 6, 7].filter((n) => Date.parse(tonight.end) - n * DAY < Date.now()).slice(0, 6).reverse();
  for (const night of nights) {
    const start = new Date(Date.parse(tonight.start) - night * DAY - night * 60_000);
    const end = new Date(Date.parse(tonight.end) - night * DAY + night * 30_000);
    const byId: Record<string, { name: string; resyncs: number; offlineSec: number; outOfStepSec?: number; wh?: number }> = {};
    controllers.forEach((c, i) => {
      const trouble = night === 4 && i === 2;
      byId[c.id] = {
        name: c.name,
        resyncs: trouble ? 3 : night === 2 && i === 1 ? 1 : 0,
        offlineSec: trouble ? 41 * 60 : 0,
        outOfStepSec: 0,
        wh: Math.round([540, 160, 150][i] * (0.9 + rand() * 0.2)),
      };
    });
    shows.push({
      id: `past-${night}`,
      groupId,
      group: 'Front yard',
      start: start.toISOString(),
      end: end.toISOString(),
      manual: false,
      window: start.toISOString(),
      seen: end.toISOString(),
      controllers: byId,
    });
  }
  return shows;
}

let app = startApp();

try {
  for (let i = 0; i < 3; i++) await waitFor(`http://127.0.0.1:${MOCK_PORT + i}/json/info`);
  await waitFor(`${APP}/api/health`);

  // A front yard with three controllers playing a Christmas show from sunset.
  await api('PATCH', '/api/settings', { latitude: 40.71, longitude: -74.01, energy: { price: 0.24, currency: 'USD' } });
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push((await api<{ id: string }>('POST', '/api/controllers', { host: `127.0.0.1:${MOCK_PORT + i}` })).id);
  for (const id of ids) await api('PATCH', `/api/controllers/${id}`, { volts: 12 });
  // The fakes start with WLED settings that would upset a show (UDP sync, a timer); fix them like a user would.
  await allOnline(ids);
  const restarts: Promise<void>[] = [];
  for (const id of ids) {
    const found = await api<{ checks: { id: string; fix: string | null }[] } | null>('POST', `/api/controllers/${id}/check-settings`);
    const fixable = found?.checks.filter((c) => c.fix && c.id !== 'live').map((c) => c.id) ?? [];
    if (fixable.length) {
      await api('POST', `/api/controllers/${id}/fix-settings`, { checks: fixable });
      restarts.push(restartOf(MOCK_PORT + ids.indexOf(id)));
    }
  }
  // They restart after a settings change: wait for them to go and come back.
  await Promise.all(restarts);
  await allOnline(ids);
  const group = await api<{ id: string }>('POST', '/api/groups', { name: 'Front yard' });
  await api('PATCH', `/api/groups/${group.id}`, { controllerIds: ids });
  await api('POST', `/api/groups/${group.id}/import-playlist`, { controllerId: ids[0], presetId: 6 });
  const schedule = (await api<{ groups: { id: string; schedule: object }[] }>('GET', '/api/snapshot')).groups.find((g) => g.id === group.id)!.schedule;
  await api('PATCH', `/api/groups/${group.id}`, {
    enabled: true,
    offAction: { type: 'preset', presetId: 8 },
    seasons: [
      { id: 'halloween', name: 'Halloween', dateFrom: '10-15', dateTo: '10-31', steps: [{ id: 'h1', presetId: 2, duration: 120 }, { id: 'h2', presetId: 4, duration: 90 }] },
      { id: 'xmas-eve', name: 'Christmas Eve', dateFrom: '12-24', dateTo: '12-24', steps: [], schedule: { ...schedule, mode: 'sun', sunStop: 'time', stopTime: '01:00' } },
    ],
    // A skipped night and a later one, within the first week (not on Christmas Eve, which has its own times).
    exceptions: [{ date: nyDate(nyDate(3).endsWith('-12-24') ? 4 : 3), off: true }, { date: nyDate(nyDate(5).endsWith('-12-24') ? 6 : 5), stop: '01:00' }],
  });
  // Outside show hours, start it by hand.
  const phase = (await api<{ runtime: Record<string, { phase: string }> }>('GET', '/api/snapshot')).runtime?.[group.id]?.phase;
  if (phase !== 'show') await api('POST', `/api/groups/${group.id}/actions`, { action: 'start' });
  await api('POST', `/api/groups/${group.id}/actions`, { action: 'next' });
  await sleep(2500); // let every controller report the new step

  const tonight = (await api<{ nights: { start: string | null; end: string | null }[] }>('GET', `/api/groups/${group.id}/upcoming`)).nights[0];
  if (!tonight?.start || !tonight.end) throw new Error('No show tonight to base the past shows on');

  // Stop the app, add a week of history, and start it again.
  const exited = new Promise((r) => app.once('exit', r));
  app.kill('SIGTERM');
  await exited;
  const names = ['Mega Tree', 'Garage', 'Porch'];
  const file = path.join(data, 'conductor.json');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.history = pastShows(group.id, ids.map((id, i) => ({ id, name: saved.controllers.find((c: { id: string }) => c.id === id)?.name ?? names[i] })), { start: tonight.start, end: tonight.end });
  writeFileSync(file, JSON.stringify(saved, null, 2));
  writeFileSync(
    path.join(data, 'health.json'),
    JSON.stringify({ [ids[0]]: healthHours('good', []), [ids[1]]: healthHours('fair', [100]), [ids[2]]: healthHours('weak', [53, 51]) }),
  );
  app = startApp();
  await waitFor(`${APP}/api/health`);
  await allOnline(ids);
  await sleep(2500); // get back on the show

  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch();
  type Shot = {
    name: string;
    tab: string;
    width: number;
    height: number;
    scheme?: 'light' | 'dark';
    /** Only this part of the page (a CSS selector, first match). */
    clip?: string;
    /** Cut the part off after this many pixels. */
    maxHeight?: number;
    /** Do something on the page first (open a dialog…). */
    before?: (page: Page) => Promise<void>;
  };
  const card = (heading: string) => `.card:has(h2:text-is("${heading}"))`;
  /** Open a folded card (a <details>) by its heading. */
  const unfold = (heading: string) => async (page: Page) => {
    await page.locator(card(heading)).first().evaluate((el) => ((el as HTMLDetailsElement).open = true));
    await sleep(800);
  };
  const shots: Shot[] = [
    { name: 'show', tab: 'shows', width: 1280, height: 900 },
    { name: 'show-light', tab: 'shows', width: 1280, height: 900, scheme: 'light' },
    { name: 'controllers', tab: 'controllers', width: 1280, height: 860 },
    { name: 'phone', tab: 'shows', width: 390, height: 844 },
    { name: 'nights', tab: 'shows', width: 1280, height: 900, clip: card('Next 14 nights'), maxHeight: 640, before: unfold('Next 14 nights') },
    { name: 'presets', tab: 'shows', width: 1280, height: 900, clip: card('Presets on each controller'), before: unfold('Presets on each controller') },
    {
      name: 'compare',
      tab: 'shows',
      width: 1280,
      height: 900,
      clip: '.dialog',
      before: async (page) => {
        await unfold('Presets on each controller')(page);
        await page.locator(`${card('Presets on each controller')} button:text-is("Compare")`).first().click();
        await sleep(1200);
      },
    },
    { name: 'activity', tab: 'activity', width: 1280, height: 900, clip: card('Recent shows') },
  ];
  for (const s of shots) {
    const page = await browser.newPage({ viewport: { width: s.width, height: s.height }, deviceScaleFactor: 2, colorScheme: s.scheme ?? 'dark' });
    await page.goto(`${APP}/#${s.tab}`);
    await page.locator('main').waitFor();
    await sleep(1200);
    // The header stays at the top of the window, over the part being taken.
    if (s.clip) await page.addStyleTag({ content: '.topbar { position: static !important; }' });
    await s.before?.(page);
    const out = path.join(OUT, `${s.name}.png`);
    if (s.clip) {
      const el = page.locator(s.clip).first();
      await el.scrollIntoViewIfNeeded();
      const box = (await el.evaluate((e) => {
        const r = e.getBoundingClientRect();
        return { x: r.x + scrollX, y: r.y + scrollY, width: r.width, height: r.height };
      }))!;
      await page.screenshot({ path: out, fullPage: true, clip: { ...box, height: Math.min(box.height, s.maxHeight ?? Infinity) } });
    }
    else await page.screenshot({ path: out });
    console.log(`Saved ${path.relative(process.cwd(), out)}`);
    await page.close();
  }
  await browser.close();
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  cleanup();
  process.exit(process.exitCode ?? 0);
}
