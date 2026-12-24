// Starts two fake WLED controllers and the app for the browser tests.
// Nothing here can reach real controllers: discovery is off, the setup starts
// empty in a temporary folder, and the only controllers are the fakes on 127.0.0.1.

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const APP_PORT = 8790;
export const MOCK_PORT = 9301;

const data = mkdtempSync(path.join(tmpdir(), 'wledc-e2e-'));
const mock = spawn(process.execPath, ['--import', 'tsx', 'tools/mock-wled.ts', '2', String(MOCK_PORT)], {
  env: { ...process.env, MOCK_MDNS: 'false' },
  stdio: 'inherit',
});

process.on('exit', () => {
  mock.kill();
  rmSync(data, { recursive: true, force: true });
});
// The app shuts down cleanly on these and exits, which runs the cleanup above; this is the fallback.
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => setTimeout(() => process.exit(0), 3000).unref());

// The app should find the fakes answering from the start.
for (const port of [MOCK_PORT, MOCK_PORT + 1]) {
  const until = Date.now() + 30_000;
  for (;;) {
    const up = await fetch(`http://127.0.0.1:${port}/json/info`).then((r) => r.ok, () => false);
    if (up) break;
    if (Date.now() > until) throw new Error(`The fake controller on port ${port} didn't start`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

Object.assign(process.env, { PORT: String(APP_PORT), HOST: '127.0.0.1', DATA_DIR: data, DISCOVERY: 'false', PASSWORD: '', ALLOWED_HOSTS: '', ALLOWED_FRAMES: `http://localhost:${MOCK_PORT}` });
await import('../server/index.js');
