// Saved secrets are never sent to the browser. It gets these stand-ins instead, and sending
// one back means "keep what is saved".

import type { AlertSettings, MqttSettings } from './types.js';
import { telegramToken, telegramUrl } from './telegram.js';

/** Stands in for a saved secret. */
export const MASKED = '********';

/** An address without its password (or, with no password, its user name: some servers take a token there) and query. */
function maskLogin(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return MASKED;
  }
  if (!u.username && !u.password && !u.search && !u.hash) return url;
  if (u.password) u.password = MASKED;
  else if (u.username) u.username = MASKED;
  if (u.search) u.search = `?${MASKED}`;
  u.hash = '';
  return u.toString();
}

/** The alert address as the browser sees it. ntfy keeps its topic, which you need to subscribe; for webhooks the whole path is the secret. */
export function maskAlertUrl({ url, format }: Pick<AlertSettings, 'url' | 'format'>): string | null {
  if (!url) return null;
  if (telegramToken(url)) return telegramUrl(MASKED);
  if (format === 'ntfy') return maskLogin(url);
  try {
    const u = new URL(url);
    return u.pathname === '/' && !u.search && !u.hash && !u.username && !u.password ? url : `${u.origin}/${MASKED}`;
  } catch {
    return MASKED;
  }
}

export const maskAlerts = (a: AlertSettings): AlertSettings => ({ ...a, url: maskAlertUrl(a) });

/** Where a broker address leads: protocol, server, port, path and query, without the login. Not `new URL`: older browsers can't take an mqtt:// address apart. */
function brokerAt(url: string): string | null {
  const m = /^(mqtts?|wss?):\/\/(?:[^/?#]*@)?([^/?#]+)([^?#]*)([^#]*)/i.exec(url.trim());
  if (!m) return null;
  const protocol = m[1].toLowerCase();
  const port = { mqtt: 1883, mqtts: 8883, ws: 80, wss: 443 }[protocol];
  const server = m[2].toLowerCase();
  return `${protocol}://${/:\d+$/.test(server) ? server : `${server}:${port}`}${m[3].replace(/\/$/, '')}${m[4]}`;
}

/**
 * Whether the saved password has to be entered again for this broker address. It belongs to the saved
 * address, and would otherwise be sent to whatever server the new one leads to. The same server without
 * TLS counts as another one, and so does any address after MQTT was turned off.
 */
export function needsPasswordAgain(url: string | null, saved: MqttSettings): boolean {
  if (!url || !saved.password) return false;
  return !saved.url || brokerAt(url) === null || brokerAt(url) !== brokerAt(saved.url);
}

export const maskMqtt = (m: MqttSettings): MqttSettings => ({ ...m, url: m.url && maskLogin(m.url), password: m.password ? MASKED : '' });
