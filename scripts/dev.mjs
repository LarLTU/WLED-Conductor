// Runs the API server (auto-restarting) and the Vite dev server together.
//   npm run dev            -> UI on http://localhost:5173, API on :8080
//   npm run mock           -> (in another terminal) two fake WLED controllers
//   npm run dev:mock       -> both of the above, safe for a network with real controllers:
//                             fake controllers on :9001 and :9002 (not advertised on mDNS), added for you;
//                             the API has discovery off, listens on 127.0.0.1 only and uses a temporary data folder
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const mock = process.argv.includes('--mock');
const MOCK_PORT = 9001;
const apiPort = Number(process.env.PORT ?? 8080);

const dataDir = mock ? mkdtempSync(path.join(tmpdir(), 'wledc-dev-')) : (process.env.DATA_DIR ?? 'data');
const apiEnv = mock
  ? { ...process.env, DATA_DIR: dataDir, DISCOVERY: 'off', HOST: '127.0.0.1', PASSWORD: '', ALLOWED_HOSTS: '' }
  : { ...process.env, DATA_DIR: dataDir };

const procs = [];
if (mock) {
  procs.push(spawn(process.execPath, ['--import', 'tsx', 'tools/mock-wled.ts', '2', String(MOCK_PORT)], { stdio: 'inherit', env: { ...process.env, MOCK_MDNS: 'false' } }));
}
procs.push(spawn('npx', ['tsx', 'watch', 'server/index.ts'], { stdio: 'inherit', env: apiEnv }));
procs.push(spawn('npx', ['vite'], { stdio: 'inherit', env: mock ? { ...process.env, PORT: String(apiPort) } : process.env }));

let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  procs.forEach((p) => p.kill('SIGTERM'));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
let open = procs.length;
for (const p of procs) {
  p.on('exit', (code) => {
    if (!stopping && code) process.exitCode = code;
    stop();
    // Remove the temporary data folder once every child has stopped.
    if (--open === 0 && mock) rmSync(dataDir, { recursive: true, force: true });
  });
}

// Add the two fake controllers once the API answers. The setup is empty and temporary.
if (mock) {
  const api = `http://127.0.0.1:${apiPort}`;
  for (let i = 0; i < 2 && !stopping; ) {
    const ok = await fetch(`${api}/api/controllers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ host: `127.0.0.1:${MOCK_PORT + i}` }),
    }).then((r) => r.ok, () => false);
    if (ok) i++;
    else await new Promise((r) => setTimeout(r, 500));
  }
  if (!stopping) console.log(`Mock mode: fake controllers on :${MOCK_PORT} and :${MOCK_PORT + 1}, discovery off, data in ${dataDir}`);
}
