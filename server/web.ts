// Serves the built web app: compressed, kept by the browser where that is safe, and not shown inside other sites.

import path from 'node:path';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';

/**
 * The header that says which sites may show the app inside their own page: the app itself, and `sites`
 * (ALLOWED_FRAMES, "http://homeassistant.local:8123"). Any other site could put the app, invisible, over its own
 * buttons, and let clicks meant for those control the lights. "*" allows any site, and is sent too: without a
 * header, a browser that kept the page goes on using the one it got with it.
 */
export function framePolicy(sites: string[]): { policy: string; bad: string[] } {
  const origins: string[] = [];
  const bad: string[] = [];
  for (const site of sites.map((s) => s.trim())) {
    if (site === '*') return { policy: 'frame-ancestors *', bad: [] };
    // Spaces or ; mean a list without commas, of which only the first would count.
    const url = /^https?:\/\/[^\s;]+$/i.test(site) && URL.canParse(site) ? new URL(site) : null;
    // Only what browsers take in this header: no IPv6 address and no _. With an @, the site is what comes after it.
    if (url && !site.includes('@') && url.hostname.length < 254 && /^[a-z\d-]{1,63}(\.[a-z\d-]{1,63})*$/.test(url.hostname)) origins.push(url.origin);
    else bad.push(site);
  }
  return { policy: ["frame-ancestors 'self'", ...origins].join(' '), bad };
}

export async function registerWeb(app: FastifyInstance, webDir: string, policy = framePolicy([]).policy): Promise<void> {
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
      reply.header('content-security-policy', policy);
    },
  });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
    // An asset of another version: the page in its place would only be a confusing script error.
    if (req.url.startsWith('/assets/')) return reply.code(404).type('text/plain').send('Not found');
    return reply.sendFile('index.html');
  });
}
