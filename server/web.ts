// Serves the built web app: compressed, and kept by the browser where that is safe.

import path from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';

export async function registerWeb(app: FastifyInstance, webDir: string): Promise<void> {
  const assets = path.join(webDir, 'assets') + path.sep;
  await app.register(fastifyStatic, {
    root: webDir,
    // Sends the .br or .gz file next to a file, made by the build (vite.config.ts), to browsers that take it.
    preCompressed: true,
    cacheControl: false,
    setHeaders: (reply, file) => {
      // Assets have a hash of their content in their name, so they never change. The page itself is checked
      // on every visit (a short "not modified" when it's the same), so an update shows up right away.
      reply.header('cache-control', file.startsWith(assets) ? 'public, max-age=31536000, immutable' : 'no-cache');
      reply.header('vary', 'accept-encoding');
    },
  });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
    // An asset of another version: the page in its place would only be a confusing script error.
    if (req.url.startsWith('/assets/')) return reply.code(404).type('text/plain').send('Not found');
    return reply.sendFile('index.html');
  });
}
