// Optional password (PASSWORD env var) and the host allow-list.
//
// Password: the UI signs in once and gets a long-lived HttpOnly cookie.
// Scripts (Home Assistant REST commands and the like) can instead send
// "Authorization: Bearer <password>" or Basic auth with any user name.
// The cookie is an HMAC of the password with a random key kept in DATA_DIR,
// so sessions survive restarts and are all signed out when the password changes.
//
// Host allow-list: refuses requests whose Host header is a public-looking
// domain that isn't configured, which stops DNS-rebinding attacks (a web page
// on evil.example that re-points its own name at this server's LAN address).

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';

export const SESSION_COOKIE = 'wledc_session';
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 10 * 60_000;
/** Names that only resolve on the local network. */
const LOCAL_SUFFIXES = ['.local', '.lan', '.home', '.internal', '.home.arpa', '.localdomain', '.localhost'];

const sha = (s: string) => createHash('sha256').update(s).digest();
const same = (a: string, b: string) => timingSafeEqual(sha(a), sha(b));

export class Auth {
  private token: string | null = null;
  private failures = new Map<string, { count: number; first: number }>();

  constructor(
    private password: string | null,
    private dataDir: string,
  ) {}

  get enabled(): boolean {
    return !!this.password;
  }

  async init() {
    if (!this.password) return;
    const file = path.join(this.dataDir, 'session.key');
    let key = (await readFile(file, 'utf8').catch(() => '')).trim();
    if (!/^[0-9a-f]{64}$/.test(key)) {
      key = randomBytes(32).toString('hex');
      await writeFile(file, key, { mode: 0o600 });
    }
    this.token = createHmac('sha256', Buffer.from(key, 'hex')).update(`session:${this.password}`).digest('hex');
  }

  /**
   * Whether a request carries a valid session cookie or the password. A
   * password sent in the Authorization header counts toward the same limit on
   * wrong guesses as the sign-in form; throws TooManyAttempts when it is used up.
   */
  check(headers: Record<string, string | string[] | undefined>, ip: string): boolean {
    if (!this.password || !this.token) return true;
    const cookie = readCookie(headers.cookie, SESSION_COOKIE);
    if (cookie && same(cookie, this.token)) return true;
    const auth = typeof headers.authorization === 'string' ? headers.authorization : '';
    const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1];
    const basic = /^Basic\s+(.+)$/i.exec(auth)?.[1];
    let sent: string | undefined = bearer;
    if (basic) {
      const decoded = Buffer.from(basic, 'base64').toString('utf8');
      sent = decoded.slice(decoded.indexOf(':') + 1);
    }
    if (sent === undefined) return false;
    return this.guess(sent, ip);
  }

  /**
   * Check a sign-in. Returns the cookie value, or null for a wrong password.
   * Throws when this address has failed too often recently.
   */
  login(password: unknown, ip: string): string | null {
    if (!this.password || !this.token) return null;
    return this.guess(password, ip) ? this.token : null;
  }

  /** Compare a password, counting wrong ones per address. */
  private guess(password: unknown, ip: string): boolean {
    const now = Date.now();
    const f = this.failures.get(ip);
    if (f && now - f.first < FAILURE_WINDOW_MS && f.count >= MAX_FAILURES) throw new TooManyAttempts();
    if (typeof password === 'string' && same(password, this.password!)) {
      this.failures.delete(ip);
      return true;
    }
    if (!f || now - f.first >= FAILURE_WINDOW_MS) this.failures.set(ip, { count: 1, first: now });
    else f.count++;
    if (this.failures.size > 1000) this.failures.clear();
    return false;
  }
}

export class TooManyAttempts extends Error {
  statusCode = 429;
  constructor() {
    super('Too many wrong passwords. Try again in 10 minutes.');
  }
}

export function readCookie(header: string | string[] | undefined, name: string): string | null {
  const all = Array.isArray(header) ? header.join('; ') : (header ?? '');
  for (const part of all.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) {
      try {
        return decodeURIComponent(part.slice(i + 1).trim());
      } catch {
        return null; // malformed %-escape: no valid session
      }
    }
  }
  return null;
}

/** The host name from a Host header ("Example.com:8080" → "example.com", "[::1]:80" → "::1"). */
export function hostName(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 1 ? h.slice(1, end) : '';
  }
  return h.replace(/:\d+$/, '').replace(/\.$/, '');
}

/**
 * Host allow-list. IP addresses, localhost, single-label names (wled-pi) and
 * local-only suffixes (.local, .lan, .home.arpa…) are always allowed; other
 * domain names must be listed. `*` allows everything.
 */
export function hostAllowed(host: string | undefined, allowed: Set<string>): boolean {
  if (allowed.has('*')) return true;
  if (!host) return true; // HTTP/1.0 without Host: not from a browser
  const h = hostName(host);
  if (!h) return false; // malformed, e.g. "[]"
  if (isIP(h) || h === 'localhost' || !h.includes('.')) return true;
  if (LOCAL_SUFFIXES.some((s) => h.endsWith(s))) return true;
  return allowed.has(h);
}
