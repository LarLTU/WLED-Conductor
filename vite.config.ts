import { defineConfig } from 'vite';
import preact from '@preact/preset-vite';

const apiPort = Number(process.env.PORT ?? 8080);

export default defineConfig({
  root: 'web',
  plugins: [preact()],
  build: {
    outDir: '../dist/web',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: `http://127.0.0.1:${apiPort}`, ws: true },
    },
  },
});
