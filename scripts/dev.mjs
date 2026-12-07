// Runs the API server (auto-restarting) and the Vite dev server together.
//   npm run dev            -> UI on http://localhost:5173, API on :8080
//   npm run mock           -> (in another terminal) two fake WLED controllers
import { spawn } from 'node:child_process';

const procs = [
  spawn('npx', ['tsx', 'watch', 'server/index.ts'], { stdio: 'inherit', env: { ...process.env, DATA_DIR: process.env.DATA_DIR ?? 'data' } }),
  spawn('npx', ['vite'], { stdio: 'inherit' }),
];
const stop = () => procs.forEach((p) => p.kill('SIGTERM'));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const p of procs) p.on('exit', (code) => { stop(); process.exitCode = code ?? 0; });
