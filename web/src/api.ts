// REST helpers and the live snapshot feed.

import { useEffect, useState } from 'preact/hooks';
import type { LiveMessage, Snapshot } from '../../shared/types';

export class ApiError extends Error {}

export async function api<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    /* plain text */
  }
  if (res.status === 401 && data && typeof data === 'object' && 'signIn' in data) signedOut.dispatchEvent(new Event('signed-out'));
  if (!res.ok) {
    const msg = data && typeof data === 'object' && 'error' in data ? String((data as { error: unknown }).error) : `Request failed (${res.status})`;
    throw new ApiError(msg);
  }
  return data as T;
}

export const get = <T,>(p: string) => api<T>('GET', p);
export const post = <T,>(p: string, b: unknown = {}) => api<T>('POST', p, b);
export const patch = <T,>(p: string, b: unknown) => api<T>('PATCH', p, b);
export const del = <T,>(p: string) => api<T>('DELETE', p);

export type LiveStatus = 'connecting' | 'live' | 'down' | 'sign-in';

export interface Session {
  passwordRequired: boolean;
  signedIn: boolean;
}

/** Fired when the server says the browser isn't signed in (password set, cookie missing or old). */
export const signedOut = new EventTarget();

/** Subscribe to the server's snapshot feed, reconnecting automatically. */
export function useLive(): { snap: Snapshot | null; status: LiveStatus; passwordRequired: boolean; reconnect: () => void } {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [status, setStatus] = useState<LiveStatus>('connecting');
  const [passwordRequired, setPasswordRequired] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let ws: WebSocket | null = null;
    let retry: number | undefined;
    let delay = 1000;
    let closed = false;
    const later = () => {
      if (closed) return;
      setStatus('down');
      retry = window.setTimeout(connect, delay);
      delay = Math.min(delay * 2, 10000);
    };
    const connect = async () => {
      // Check first, so a missing sign-in shows the sign-in screen instead of endless reconnects.
      try {
        const s = await get<Session>('/api/session');
        if (closed) return;
        setPasswordRequired(s.passwordRequired);
        if (!s.signedIn) {
          setStatus('sign-in');
          setSnap(null);
          return;
        }
      } catch {
        return later();
      }
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${location.host}/api/live`);
      ws.onopen = () => {
        delay = 1000;
        setStatus('live');
      };
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as LiveMessage;
          if (msg.type === 'snapshot') setSnap(msg.data);
        } catch {
          /* ignore */
        }
      };
      ws.onclose = later;
    };
    const onSignedOut = () => ws?.close();
    signedOut.addEventListener('signed-out', onSignedOut);
    void connect();
    return () => {
      closed = true;
      clearTimeout(retry);
      signedOut.removeEventListener('signed-out', onSignedOut);
      ws?.close();
    };
  }, [attempt]);
  return { snap, status, passwordRequired, reconnect: () => setAttempt((n) => n + 1) };
}

/** Re-render every `ms` (for countdowns). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}
