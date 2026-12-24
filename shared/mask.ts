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

export const maskMqtt = (m: MqttSettings): MqttSettings => ({ ...m, url: m.url && maskLogin(m.url), password: m.password ? MASKED : '' });
