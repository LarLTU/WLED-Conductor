// Export and import of the app's whole setup (controllers, groups, settings),
// for moving to another machine or keeping a copy off the server.

import { hasAnySteps } from '../shared/seasons.js';
import { DEFAULT_ALERTS, DEFAULT_MQTT, DEFAULT_SCHEDULE, type Controller, type Group, type Settings } from '../shared/types.js';
import type { Store } from './store.js';
import * as v from './validate.js';
import { BadRequest } from './validate.js';
import { normalizeHost } from './wled/client.js';

export interface SetupFile {
  app: 'wled-conductor';
  format: 1;
  exportedAt: string;
  version: string;
  controllers: Controller[];
  groups: Group[];
  settings: Settings;
}

export function exportSetup(store: Store, version: string): SetupFile {
  const { controllers, groups, settings } = structuredClone(store.data);
  return { app: 'wled-conductor', format: 1, exportedAt: new Date().toISOString(), version, controllers, groups, settings };
}

const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
const ID_RE = /^[a-z0-9-]{1,64}$/i;
/** Ids are used as object keys, so names like "constructor" are refused. */
const validId = (x: unknown): x is string => typeof x === 'string' && ID_RE.test(x) && !(x in Object.prototype);

/**
 * Check an exported setup (or a conductor.json from DATA_DIR) and return clean
 * controllers, groups and settings. Throws BadRequest naming the first problem.
 */
export function parseSetup(text: string): Pick<SetupFile, 'controllers' | 'groups' | 'settings'> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new BadRequest('That file is not valid JSON');
  }
  if (!isObj(raw) || !Array.isArray(raw.controllers) || !Array.isArray(raw.groups)) {
    throw new BadRequest("That doesn't look like a WLED Conductor setup file");
  }
  if (raw.controllers.length > 200 || raw.groups.length > 100) throw new BadRequest('That setup file is too large');

  const controllers: Controller[] = raw.controllers.map((c, i) => {
    if (!isObj(c) || !validId(c.id)) throw new BadRequest(`Controller ${i + 1} has no valid id`);
    const host = typeof c.host === 'string' ? normalizeHost(c.host) : null;
    if (!host) throw new BadRequest(`Controller ${i + 1} has no valid address`);
    return {
      id: c.id,
      name: v.name(c.name, `Controller ${i + 1} name`),
      host,
      ...(typeof c.mac === 'string' && /^[0-9a-f]{12}$/i.test(c.mac) ? { mac: c.mac.toLowerCase() } : {}),
      ...(c.volts !== undefined ? { volts: v.volts(c.volts) } : {}),
      addedAt: typeof c.addedAt === 'string' ? c.addedAt : new Date().toISOString(),
    };
  });
  const ids = new Set(controllers.map((c) => c.id));
  if (ids.size !== controllers.length) throw new BadRequest('Two controllers in the file have the same id');

  const groups: Group[] = raw.groups.map((g, i) => {
    if (!isObj(g) || !validId(g.id)) throw new BadRequest(`Group ${i + 1} has no valid id`);
    const base: Group = {
      id: g.id,
      name: v.name(g.name, `Group ${i + 1} name`),
      controllerIds: [],
      steps: [],
      schedule: { ...DEFAULT_SCHEDULE },
      offAction: { type: 'power-off' },
      brightness: null,
      checkInterval: 10,
      enabled: false,
      createdAt: typeof g.createdAt === 'string' ? g.createdAt : new Date().toISOString(),
      presetMap: {},
      seasons: [],
      resumeAfterMin: null,
      setupDone: false,
    };
    try {
      const patch = v.groupPatch({ ...g, name: base.name }, base);
      const out = { ...base, ...patch };
      // Files from older versions don't say.
      if (patch.setupDone === undefined) out.setupDone = hasAnySteps(out);
      out.controllerIds = out.controllerIds.filter((id) => ids.has(id));
      out.presetMap = Object.fromEntries(Object.entries(out.presetMap).filter(([id]) => ids.has(id)));
      return out;
    } catch (err) {
      throw new BadRequest(`${base.name}: ${(err as Error).message}`);
    }
  });
  if (new Set(groups.map((g) => g.id)).size !== groups.length) throw new BadRequest('Two groups in the file have the same id');
  // A controller follows one show: if the file puts it in two groups, the first keeps it.
  const taken = new Set<string>();
  for (const g of groups) {
    g.controllerIds = g.controllerIds.filter((id) => !taken.has(id));
    for (const id of g.controllerIds) taken.add(id);
  }

  const empty: Settings = { latitude: null, longitude: null, timezone: null, alerts: { ...DEFAULT_ALERTS }, mqtt: { ...DEFAULT_MQTT } };
  const settings: Settings = { ...empty, ...(isObj(raw.settings) ? v.settingsPatch(raw.settings, empty) : {}) };
  return { controllers, groups, settings };
}
