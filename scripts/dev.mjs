// Runs the API server (auto-restarting) and the Vite dev server together.
//   npm run dev            -> UI on http://localhost:5173, API on :8080
//   npm run mock           -> (in another terminal) two fake WLED controllers
//   npm run dev:mock       -> both of the above, for a network with real controllers:
//                             fake controllers on :9001 and :9002 (not advertised on mDNS), added for you;
//                             the API has discovery off, listens on 127.0.0.1 only and uses a temporary data folder
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const mock = process.argv.includes('--mock');
const MOCK_PORT = 9001;
const apiPort = Number(process.env.PORT || 8080);
const api = `http://127.0.0.1:${apiPort}`;

// In mock mode the fake controllers are added through the API, so make sure the API on that port will be ours:
// if something already answers there (another conductor, say), stop before touching it.
if (mock) {
  const busy = await fetch(`${api}/api/health`, { signal: AbortSignal.timeout(1500) }).then(() => true, () => false);
  if (busy) {
    console.error(`Something is already listening on ${api}. Stop it, or pick another port with PORT=<port> npm run dev:mock.`);
    process.exit(1);
  }
}

const dataDir = mock ? mkdtempSync(path.join(tmpdir(), 'wledc-dev-')) : (process.env.DATA_DIR ?? 'data');
const removeDataDir = () => {
  if (mock) rmSync(dataDir, { recursive: true, force: true });
};
process.on('exit', removeDataDir);
const apiEnv = mock
  ? { ...process.env, PORT: String(apiPort), DATA_DIR: dataDir, DISCOVERY: 'off', HOST: '127.0.0.1', PASSWORD: '', ALLOWED_HOSTS: '', ALLOWED_ORIGINS: '', ALLOWED_FRAMES: '' }
  : { ...process.env, DATA_DIR: dataDir };

const procs = [];
if (mock) {
  procs.push(spawn(process.execPath, ['--import', 'tsx', 'tools/mock-wled.ts', '2', String(MOCK_PORT)], { stdio: 'inherit', env: { ...process.env, MOCK_MDNS: 'false' } }));
}
procs.push(spawn('npx', ['tsx', 'watch', 'server/index.ts'], { stdio: 'inherit', env: apiEnv }));
procs.push(spawn('npx', ['vite'], { stdio: 'inherit', env: mock ? { ...process.env, PORT: String(apiPort) } : process.env }));

let stopping = false;
const aborter = new AbortController();
const stop = () => {
  if (stopping) return;
  stopping = true;
  aborter.abort();
  procs.forEach((p) => p.kill('SIGTERM'));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
let open = procs.length;
for (const p of procs) {
  p.on('exit', (code, signal) => {
    if (!stopping && (code || signal)) process.exitCode = code || 1;
    stop();
    // Remove the temporary data folder once every child has stopped.
    if (--open === 0) removeDataDir();
  });
}

// Add the two fake controllers once the API and the fakes answer. The setup is empty and temporary.
// Retry only while things are still starting (no answer yet, or the API can't reach a fake yet), and give up after 60 s.
if (mock) {
  const deadline = Date.now() + 60_000;
  let added = 0;
  let problem = null;
  for (let i = 0; i < 2 && !stopping && !problem; ) {
    if (Date.now() > deadline) {
      problem = 'the API or the fake controllers did not come up within 60 s';
      break;
    }
    const host = `127.0.0.1:${MOCK_PORT + i}`;
    let retry = true;
    try {
      const res = await fetch(`${api}/api/controllers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ host }),
        signal: AbortSignal.any([aborter.signal, AbortSignal.timeout(5000)]),
      });
      const message = res.ok ? '' : ((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
      if (res.ok || /already added/.test(message)) {
        added += res.ok ? 1 : 0;
        i++;
        retry = false;
      } else if (!/Couldn't reach/.test(message)) {
        problem = `adding ${host} failed: ${message}`;
      }
    } catch {
      // The API isn't listening yet (or we're stopping): try again.
    }
    if (retry && !problem && !stopping) await new Promise((r) => setTimeout(r, 500));
  }
  if (problem && !stopping) console.warn(`Mock mode: couldn't add the fake controllers (${problem}). Add them by hand: 127.0.0.1:${MOCK_PORT} and 127.0.0.1:${MOCK_PORT + 1}.`);
  else if (!stopping) console.log(`Mock mode: ${added} fake controllers added (:${MOCK_PORT}, :${MOCK_PORT + 1}), discovery off, data in ${dataDir}`);
}
