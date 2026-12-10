// Keeps one live DeviceConnection per configured controller.

import { EventEmitter } from 'node:events';
import type { ControllerStatus } from '../shared/types.js';
import { normMac } from './follow.js';
import type { EventLog } from './log.js';
import type { Store } from './store.js';
import { DeviceConnection } from './wled/connection.js';

export class Devices extends EventEmitter {
  private conns = new Map<string, DeviceConnection>();

  constructor(
    private store: Store,
    private log: EventLog,
  ) {
    super();
  }

  /** Create, update or drop connections so they match the stored controllers. */
  sync() {
    const wanted = new Map(this.store.data.controllers.map((c) => [c.id, c]));
    for (const [id, conn] of this.conns) {
      if (!wanted.has(id)) {
        conn.stop();
        conn.removeAllListeners();
        this.conns.delete(id);
      }
    }
    for (const c of wanted.values()) {
      const existing = this.conns.get(c.id);
      if (existing) {
        existing.setHost(c.host);
        continue;
      }
      const conn = new DeviceConnection(c.id, c.host);
      conn.on('change', () => this.emit('change'));
      conn.on('state', () => this.emit('state', c.id));
      conn.on('online', () => {
        this.log.info(`${this.nameOf(c.id)} is online (${conn.host})`);
        this.learnMac(c.id, conn);
        this.emit('online', c.id);
      });
      conn.on('mac', () => this.learnMac(c.id, conn));
      conn.on('presets', () => this.emit('presets', c.id));
      conn.on('rebooted', () => {
        this.log.warn(`${this.nameOf(c.id)} restarted`);
        this.emit('rebooted', c.id);
      });
      conn.on('offline', () => {
        this.log.warn(`${this.nameOf(c.id)} went offline${conn.error ? ` (${conn.error})` : ''}`);
        this.emit('offline', c.id);
      });
      this.conns.set(c.id, conn);
      conn.start();
    }
  }

  get(id: string): DeviceConnection | undefined {
    return this.conns.get(id);
  }

  nameOf(id: string): string {
    return this.store.data.controllers.find((c) => c.id === id)?.name ?? id;
  }

  statuses(): Record<string, ControllerStatus> {
    const out: Record<string, ControllerStatus> = {};
    for (const [id, conn] of this.conns) out[id] = conn.status();
    return out;
  }

  stopAll() {
    for (const conn of this.conns.values()) conn.stop();
  }

  /** Check again whether the controller at a connection's address is the one it was added as. */
  checkMac(id: string) {
    const conn = this.conns.get(id);
    if (conn?.online) this.learnMac(id, conn);
  }

  private learnMac(id: string, conn: DeviceConnection) {
    const mac = normMac(conn.info?.mac);
    const c = this.store.data.controllers.find((x) => x.id === id);
    if (!c || !mac) return;
    const known = normMac(c.mac);
    if (!known) {
      this.store.update(() => (c.mac = conn.info!.mac));
      return;
    }
    // Keep the MAC it was added with: a different one means another controller now has this
    // address (e.g. two swapped IPs after a router change), and the MAC is how it's found again.
    // Until then the conductor leaves the device there alone, so it doesn't play this controller's show.
    const wrong = known !== mac ? `A different WLED controller (${conn.info?.name || 'unnamed'}, MAC ${mac}) answers at this address` : null;
    if (wrong && !conn.wrongDevice) {
      this.log.warn(`${c.name}: a different WLED controller (${conn.info?.name || 'unnamed'}, MAC ${mac}) now answers at ${conn.host}, so it is left alone. If ${c.name} was replaced, open it on the Controllers tab and choose "Use this controller".`);
    }
    if (wrong !== conn.wrongDevice) {
      conn.wrongDevice = wrong;
      this.emit('change');
    }
  }
}
