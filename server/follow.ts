// Follows a controller to a new IP address. A controller set by IP that goes
// missing (a router swap, an expired DHCP lease) is matched by its MAC address
// when discovery or a subnet scan sees it answering somewhere else, and its
// address is updated. While one is missing, its old /24 is scanned now and
// then, so this works without mDNS too (e.g. Docker bridge mode).

import type { DiscoveredDevice } from '../shared/types.js';
import type { Devices } from './devices.js';
import type { Discovery } from './discovery.js';
import type { EventLog } from './log.js';
import type { Store } from './store.js';

/** After a controller goes missing, scan its subnet this long after (ms); the last gap then repeats. Only tests change it. */
export const scanAfter = [2, 10, 30, 120].map((m) => m * 60_000);
const CHECK_MS = 30_000;
/** Stop scanning for a controller after it has been missing this long. */
const GIVE_UP_MS = 7 * 86_400_000;

/** How long after a controller goes missing its nth (0-based) scan is due. */
function dueAfter(n: number): number {
  let t = 0;
  for (let i = 0; i <= n; i++) t += scanAfter[Math.min(i, scanAfter.length - 1)];
  return t;
}

/** "AA:BB:CC:DD:EE:FF", "aabbccddeeff" → "aabbccddeeff"; null if it isn't a usable MAC. */
export function normMac(mac: string | undefined | null): string | null {
  const m = (mac ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  return m.length === 12 && m !== '000000000000' ? m : null;
}

/** The IP of an "IPv4[:port]" host; null for a hostname, which DNS keeps up to date instead. */
export function ipOf(host: string): string | null {
  const m = /^(\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?$/.exec(host);
  return m ? m[1] : null;
}

type DiscoveryLike = Pick<Discovery, 'on' | 'off' | 'scanSubnet' | 'scanning'>;

export class Follower {
  /** Per controller id: when it was first seen missing, and how many scans have run since. */
  private missing = new Map<string, { since: number; scans: number }>();
  private timer: NodeJS.Timeout | null = null;
  private onFound = (dev: DiscoveredDevice) => this.seen(dev);

  constructor(
    private store: Store,
    private devices: Pick<Devices, 'get' | 'sync'>,
    private discovery: DiscoveryLike,
    private log: EventLog,
  ) {}

  start() {
    this.discovery.on('found', this.onFound);
    this.timer = setInterval(() => void this.check(), CHECK_MS);
    this.timer.unref?.();
  }

  stop() {
    this.discovery.off('found', this.onFound);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private get enabled() {
    return this.store.data.settings.followMac !== false;
  }

  /** Not reachable at its address, or something else (another MAC) answers there. */
  private lost(id: string): boolean {
    const c = this.store.data.controllers.find((x) => x.id === id);
    const conn = this.devices.get(id);
    if (!c || !conn) return false;
    if (!conn.online) return true;
    const there = normMac(conn.info?.mac);
    const known = normMac(c.mac);
    return !!known && !!there && there !== known;
  }

  /** A WLED answered at dev.host: if it is a missing controller, move that controller there. */
  seen(dev: DiscoveredDevice) {
    const mac = normMac(dev.mac);
    if (!this.enabled || !mac) return;
    const c = this.store.data.controllers.find((x) => normMac(x.mac) === mac);
    if (!c || c.host === dev.host || !ipOf(c.host) || !this.lost(c.id)) return;
    const holder = this.store.data.controllers.find((x) => x.id !== c.id && x.host === dev.host);
    // Another controller is set to that address and really is there: don't take it over.
    if (holder && !this.lost(holder.id)) return;
    const from = c.host;
    // Two controllers never share an address: one set to the new address that isn't there gets the
    // old one (two swapped IPs swap back; otherwise it stays missing until it is seen again).
    this.store.update(() => {
      c.host = dev.host;
      if (holder) holder.host = from;
    });
    this.missing.delete(c.id);
    // The holder is still missing: it keeps its give-up clock rather than starting another week of scans.
    this.devices.sync();
    this.log.info(`${c.name} moved from ${from} to ${dev.host} (found by its MAC address); now using the new address`);
    if (holder) this.log.info(`${holder.name} is no longer at ${dev.host}; trying ${from} until it is found again`);
  }

  /** Scan the old subnet of controllers that have been missing for a while. */
  async check(now = Date.now()) {
    if (this.discovery.scanning) return; // a scan is already running; look again on the next check
    const due = new Set<string>();
    for (const c of this.store.data.controllers) {
      const ip = ipOf(c.host);
      if (!this.enabled || !ip || !normMac(c.mac) || !this.lost(c.id)) {
        this.missing.delete(c.id);
        continue;
      }
      let m = this.missing.get(c.id);
      if (!m) this.missing.set(c.id, (m = { since: now, scans: 0 }));
      // A controller missing for a week is likely unplugged or packed away: stop scanning for it
      // (discovery still finds it, and the scans start again once it has been back).
      if (now - m.since > GIVE_UP_MS || now - m.since < dueAfter(m.scans)) continue;
      m.scans++;
      due.add(ip.split('.').slice(0, 3).join('.'));
    }
    for (const prefix of due) {
      // Each probe that finds a WLED emits 'found', which lands in seen().
      await this.discovery.scanSubnet(prefix).catch(() => 0);
    }
  }
}
