// Derived data helpers for the UI.

import type { Group, Snapshot } from '../../shared/types';

export interface PresetRow {
  id: number;
  name: string;
  /** Name on each member, undefined where the preset is missing. */
  byController: Record<string, string | undefined>;
  playlistOn: string[]; // controller ids where it is a playlist
  missingOn: string[]; // controller ids (with loaded presets) that lack it
}

/** Union of the presets on a group's members, keyed by preset id. */
export function groupPresets(g: Group, snap: Snapshot): Map<number, PresetRow> {
  const rows = new Map<number, PresetRow>();
  for (const cid of g.controllerIds) {
    for (const p of snap.statuses[cid]?.presets ?? []) {
      let r = rows.get(p.id);
      if (!r) rows.set(p.id, (r = { id: p.id, name: p.name, byController: {}, playlistOn: [], missingOn: [] }));
      r.byController[cid] = p.name;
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
