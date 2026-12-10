// Finds WLED controllers on the LAN: mDNS (_wled._tcp) plus an optional
// /24 subnet scan for networks (or Docker bridge mode) where mDNS can't reach.

import { EventEmitter } from 'node:events';
import os from 'node:os';
import Bonjour from 'bonjour-service';
import type { Controller, DiscoveredDevice } from '../shared/types.js';
import { getJson } from './wled/client.js';

interface WledInfo {
  name?: string;
  mac?: string;
  ver?: string;
  brand?: string;
  leds?: { count?: number };
}

export class Discovery extends EventEmitter {
  private found = new Map<string, DiscoveredDevice>();
  private bonjour: InstanceType<typeof Bonjour> | null = null;
  private browser: ReturnType<InstanceType<typeof Bonjour>['find']> | null = null;
  scanning = false;

  constructor(public enabled: boolean) {
    super();
  }

  start() {
    if (!this.enabled) return;
    try {
      // Without an error callback, bonjour-service throws socket errors (e.g. port 5353
      // unavailable) as uncaught exceptions.
      this.bonjour = new Bonjour({}, (err: Error) => {
        console.error('mDNS discovery stopped:', err.message);
        this.enabled = false;
        this.emit('change');
      });
      this.browser = this.bonjour.find({ type: 'wled' }, (svc) => {
        const ip = svc.addresses?.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? svc.referer?.address;
        if (!ip) return;
        const host = svc.port && svc.port !== 80 ? `${ip}:${svc.port}` : ip;
        void this.probe(host, svc.name);
      });
      // WLED answers queries but rarely announces on its own, so ask again now and then.
      setInterval(() => this.browser?.update(), 60_000).unref();
    } catch (err) {
      console.error('mDNS discovery unavailable:', (err as Error).message);
      this.enabled = false;
    }
  }

  stop() {
    this.browser?.stop();
    this.bonjour?.destroy();
  }

  rescan() {
    this.browser?.update();
  }

  /** Check one host; if it's a WLED controller, remember it. */
  async probe(host: string, fallbackName?: string): Promise<DiscoveredDevice | null> {
    try {
      const info = await getJson<WledInfo>(host, '/json/info', 2000);
      if (!info || typeof info !== 'object' || typeof info.ver !== 'string') return null;
      const dev: DiscoveredDevice = {
        host,
        name: info.name || fallbackName || host,
        mac: info.mac,
        ver: info.ver,
        leds: info.leds?.count,
        lastSeen: new Date().toISOString(),
      };
      this.found.set(host, dev);
      this.emit('found', dev);
      this.emit('change');
      return dev;
    } catch {
      return null;
    }
  }

  /** Probe every address in a /24 (e.g. "192.168.1" or "192.168.1.0/24"). */
  async scanSubnet(subnet?: string): Promise<number> {
    const prefixes = subnet ? [parsePrefix(subnet)].filter((p): p is string => !!p) : localPrefixes();
    if (prefixes.length === 0) throw new Error('Enter a subnet like 192.168.1.0/24');
    if (this.scanning) return 0;
    this.scanning = true;
    this.emit('change');
    let hits = 0;
    try {
      const hosts = prefixes.flatMap((p) => Array.from({ length: 254 }, (_, i) => `${p}.${i + 1}`));
      let next = 0;
      const worker = async () => {
        while (next < hosts.length) {
          const h = hosts[next++];
          if (await this.probe(h)) hits++;
        }
      };
      await Promise.all(Array.from({ length: 48 }, worker));
    } finally {
      this.scanning = false;
      this.emit('change');
    }
    return hits;
  }

  list(controllers: Controller[]): DiscoveredDevice[] {
    return [...this.found.values()]
      .map((d) => {
        const match = controllers.find((c) => (d.mac && c.mac === d.mac) || c.host === d.host);
        return { ...d, controllerId: match?.id };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }
}

function parsePrefix(s: string): string | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\.\d{1,3})?(?:\/24)?$/.exec(s.trim());
  if (!m) return null;
  const parts = m.slice(1, 4).map(Number);
  return parts.every((n) => n <= 255) ? parts.join('.') : null;
}

/** The /24 prefixes of this machine's LAN interfaces. */
export function localPrefixes(): string[] {
  const out = new Set<string>();
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.address.startsWith('169.254.')) continue;
      out.add(a.address.split('.').slice(0, 3).join('.'));
    }
  }
  return [...out];
}
