// Thin HTTP client for the WLED JSON API.

import type { PresetSummary } from '../../shared/types.js';

/**
 * Normalize user input like "http://192.168.1.50/", "wled-tree.local:80" or
 * "192.168.1.50" into "host[:port]". Returns null if it doesn't look like a host.
 */
export function normalizeHost(input: string): string | null {
  let s = input.trim();
  s = s.replace(/^[a-z]+:\/\//i, '');
  s = s.replace(/[/?#].*$/, '');
  if (!s) return null;
  if (!/^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:\d{1,5})?$/i.test(s)) return null;
  // Drop a redundant :80
  return s.replace(/:80$/, '').toLowerCase();
}

/**
 * The most bytes taken in one reply or live message from a controller. Its largest file, presets.json,
 * is a few hundred KB at most, and without a limit a broken device could fill the memory.
 */
export const MAX_REPLY = 4 * 1024 * 1024;

export const baseUrl = (host: string) => `http://${host}`;

export class WledHttpError extends Error {
  constructor(
    message: string,
    public status?: number,
    /** The network error behind it (e.g. "ECONNREFUSED"), for code that has to tell them apart. */
    public code?: string,
  ) {
    super(message);
  }
}

/** What a failed connection means to someone setting up lights, in place of a code like "UND_ERR_SOCKET". */
export function connectionProblem(code: string): string {
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return "Can't find it on the network. Check its address.";
  if (code === 'ERR_INVALID_URL') return "That address doesn't work. Check it for typos.";
  if (code === 'ENETUNREACH' || code === 'ENETDOWN') return "The conductor can't reach that network. Check the connection of the machine it runs on.";
  return 'Not responding. Check its power and Wi-Fi.';
}

/** The error for a request that got no answer, or only part of one. */
function noAnswer(host: string, err: unknown): WledHttpError {
  const e = err as Error & { cause?: { code?: string } };
  const code = e.name === 'TimeoutError' ? 'timeout' : (e.cause?.code ?? e.message);
  return new WledHttpError(`${host}: ${connectionProblem(code)}`, undefined, code);
}

/** Read a reply's text; the controller can still drop out halfway through. */
async function textOf(host: string, res: Response): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const part of res.body ?? []) {
      size += part.length;
      if (size > MAX_REPLY) break; // leaving the loop also ends the download
      parts.push(part);
    }
  } catch (err) {
    throw noAnswer(host, err);
  }
  if (size > MAX_REPLY) throw new WledHttpError(`${host}: The reply is too large for a WLED controller. Check its address.`);
  return new TextDecoder().decode(Buffer.concat(parts));
}

async function request(host: string, path: string, init: RequestInit = {}, timeoutMs = 3000): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(baseUrl(host) + path, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw noAnswer(host, err);
  }
  if (!res.ok) throw new WledHttpError(`${host}: HTTP ${res.status} on ${path}`, res.status);
  return res;
}

export async function getJson<T = unknown>(host: string, path: string, timeoutMs?: number): Promise<T> {
  const text = await getText(host, path, timeoutMs);
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new WledHttpError(`${host}: ${path} did not return JSON`);
  }
}

export async function getText(host: string, path: string, timeoutMs?: number): Promise<string> {
  return textOf(host, await request(host, path, {}, timeoutMs));
}

export async function postState(host: string, body: unknown, timeoutMs = 3000): Promise<unknown> {
  const res = await request(
    host,
    '/json/state',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    timeoutMs,
  );
  const text = await textOf(host, res);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Upload a file to WLED's filesystem (same as Config > Security & Updates > Restore). */
export async function uploadFile(host: string, filename: string, content: string): Promise<void> {
  const form = new FormData();
  form.append('data', new Blob([content], { type: 'application/json' }), filename.startsWith('/') ? filename : `/${filename}`);
  await request(host, '/upload', { method: 'POST', body: form }, 15000);
}

/**
 * WLED 0.14 and later restart as soon as a cfg.json upload ends, which can cut off the reply: then the file arrived.
 */
export function replyCutOff(err: unknown): boolean {
  const e = err as Error & { code?: string };
  return /ECONNRESET|UND_ERR_SOCKET|socket hang up|other side closed|terminated/i.test(e.code ?? e.message);
}

/**
 * Why an upload failed. Without the usual "check its power": WLED writes the file as it arrives, so after a
 * broken upload it may boot from half a file, and turning it off is what must not happen.
 */
export function uploadProblem(host: string, err: unknown): string {
  if (err instanceof WledHttpError && err.code) return 'it stopped responding';
  return (err as Error).message.replace(`${host}: `, '');
}

export type RawPresets = Record<string, Record<string, unknown>>;

/** List the presets in a presets.json document, skipping the empty "0" entry. */
export function summarizePresets(raw: RawPresets): PresetSummary[] {
  const out: PresetSummary[] = [];
  for (const [key, val] of Object.entries(raw ?? {})) {
    const id = Number(key);
    if (!Number.isInteger(id) || id < 1 || id > 250 || !val || typeof val !== 'object') continue;
    if (Object.keys(val).length === 0) continue;
    const name = typeof val.n === 'string' && val.n ? val.n : `Preset ${id}`;
    out.push({ id, name, playlist: typeof val.playlist === 'object' && val.playlist !== null });
  }
  return out.sort((a, b) => a.id - b.id);
}

/** A WLED playlist preset converted to show steps (durations in seconds). */
export function playlistToSteps(preset: Record<string, unknown>): { presetId: number; duration: number }[] | null {
  const pl = preset.playlist as { ps?: unknown; dur?: unknown } | undefined;
  if (!pl || !Array.isArray(pl.ps)) return null;
  const durs = Array.isArray(pl.dur) ? pl.dur : typeof pl.dur === 'number' ? [pl.dur] : [];
  return pl.ps
    .map((p, i) => {
      const tenths = Number(durs[i] ?? durs[durs.length - 1] ?? 300);
      return { presetId: Number(p), duration: Math.max(1, Math.round((tenths || 300) / 10)) };
    })
    .filter((s) => Number.isInteger(s.presetId) && s.presetId >= 1 && s.presetId <= 250);
}
