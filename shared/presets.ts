// Preset numbering per controller. A group's steps use one set of preset
// numbers; a controller whose presets are numbered differently gets an offset
// ("Garage uses N+10") and/or single overrides ("show preset 4 = Garage's 17").

import type { Group } from './types.js';

/** The preset a controller should load for show preset `presetId`. */
export function mapPreset(map: Group['presetMap'] | undefined, controllerId: string, presetId: number): number {
  const m = map?.[controllerId];
  if (!m) return presetId;
  const o = m.overrides?.[String(presetId)];
  if (o !== undefined) return o;
  return presetId + (m.offset ?? 0);
}

/** Whether a controller's presets are numbered differently from the show's. */
export const isMapped = (map: Group['presetMap'] | undefined, controllerId: string) => {
  const m = map?.[controllerId];
  return !!m && (m.offset !== 0 || Object.keys(m.overrides ?? {}).length > 0);
};
