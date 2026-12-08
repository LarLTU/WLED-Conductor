// Preset numbering per controller. A group's steps use one set of preset
// numbers; a controller whose presets are numbered differently gets an offset
// ("Garage uses N+10") and/or single overrides ("show preset 4 = Garage's 17").

import type { Group } from './types.js';

/** The preset a controller should load for show preset `presetId`. */
export function mapPreset(map: Group['presetMap'] | undefined, controllerId: string, presetId: number): number {
  const m = map && Object.hasOwn(map, controllerId) ? map[controllerId] : undefined;
  if (!m) return presetId;
  const o = m.overrides && Object.hasOwn(m.overrides, String(presetId)) ? m.overrides[String(presetId)] : undefined;
  if (o !== undefined) return o;
  return presetId + (m.offset ?? 0);
}

/** Whether a controller's presets are numbered differently from the show's. */
export const isMapped = (map: Group['presetMap'] | undefined, controllerId: string) => {
  const m = map && Object.hasOwn(map, controllerId) ? map[controllerId] : undefined;
  return !!m && (m.offset !== 0 || Object.keys(m.overrides ?? {}).length > 0);
};

/** WLED preset slots are 1-250; an offset can push a number outside them. */
export const validPreset = (n: number) => Number.isInteger(n) && n >= 1 && n <= 250;
