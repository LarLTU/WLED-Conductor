// Derived data helpers for the UI.

import { isMapped, mapPreset } from '../../shared/presets';
import type { Group, Snapshot } from '../../shared/types';

export interface PresetRow {
  id: number;
  name: string;
  /** Name on each member, undefined where the preset is missing. */
  byController: Record<string, string | undefined>;
  /** The member's own preset number for this show preset, where it differs (numbering offsets/overrides). */
  mappedTo: Record<string, number>;
  playlistOn: string[]; // controller ids where it is a playlist
  missingOn: string[]; // controller ids (with loaded presets) that lack it
}

/**
 * Union of the presets on a group's members, keyed by show preset number.
 * For a member with its own numbering, its presets appear under the show
 * number that maps to them.
 */
export function groupPresets(g: Group, snap: Snapshot): Map<number, PresetRow> {
  const rows = new Map<number, PresetRow>();
  for (const cid of g.controllerIds) {
    const own = new Map((snap.statuses[cid]?.presets ?? []).map((p) => [p.id, p]));
    const mapped = isMapped(g.presetMap, cid);
    for (let n = 1; n <= 250; n++) {
      const target = mapped ? mapPreset(g.presetMap, cid, n) : n;
      const p = own.get(target);
      if (!p) continue;
      let r = rows.get(n);
      if (!r) rows.set(n, (r = { id: n, name: p.name, byController: {}, mappedTo: {}, playlistOn: [], missingOn: [] }));
      r.byController[cid] = p.name;
      if (target !== n) r.mappedTo[cid] = target;
      if (p.playlist) r.playlistOn.push(cid);
    }
  }
  for (const r of rows.values()) {
    r.missingOn = g.controllerIds.filter((cid) => (snap.statuses[cid]?.presets.length ?? 0) > 0 && !r.byController[cid]);
  }
  return new Map([...rows.entries()].sort((a, b) => a[0] - b[0]));
}

export function presetName(id: number | null | undefined, rows: Map<number, PresetRow>): string {
  if (id == null) return '';
  return rows.get(id)?.name ?? `Preset ${id}`;
}

export const controllerName = (snap: Snapshot, id: string) => snap.controllers.find((c) => c.id === id)?.name ?? 'Unknown';

export const groupOfController = (snap: Snapshot, id: string) => snap.groups.find((g) => g.controllerIds.includes(id));

export function wledUrl(host: string) {
  return `http://${host}`;
}
