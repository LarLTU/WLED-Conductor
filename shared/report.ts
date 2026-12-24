// Text for a show's per-controller problems, shared by the end-of-show report
// and the Activity tab.

import type { ShowNight, ShowRecord } from './types.js';

/** 7180 → "2 h 0 min" (rounds to whole minutes first, so never "1 h 60 min"). */
export function minutes(sec: number): string {
  const total = Math.max(0, Math.round(sec / 60));
  const h = Math.floor(total / 60);
  return h ? `${h} h ${total % 60} min` : `${total} min`;
}

/** "Garage: offline 5 min, out of step 12 min, 3 re-syncs", one line per controller with problems. */
export function controllerIssues(rec: ShowRecord): string[] {
  return Object.values(rec.controllers)
    .map((c) => {
      const parts: string[] = [];
      if (c.offlineSec >= 60) parts.push(`offline ${minutes(c.offlineSec)}`);
      if ((c.outOfStepSec ?? 0) >= 60) parts.push(`out of step ${minutes(c.outOfStepSec!)}`);
      if (c.resyncs) parts.push(`${c.resyncs} re-sync${c.resyncs === 1 ? '' : 's'}`);
      return parts.length ? `${c.name}: ${parts.join(', ')}` : null;
    })
    .filter((x): x is string => !!x);
}

const breakMs = (b: ShowNight['breaks'][number]) => Date.parse(b.to) - Date.parse(b.from);

/** The breaks worth telling: a minute or longer. */
export const longBreaks = (n: ShowNight) => n.breaks.filter((b) => breakMs(b) >= 60_000);

/**
 * Each pause or stop ends a show's record. Put the records of one night (the same group and scheduled
 * window) together again, with the time in between as breaks. Records without a window stay on their
 * own: those of an old version, and of a show that is always on, which has no nights.
 */
export function showNights(history: ShowRecord[]): ShowNight[] {
  const nights: ShowNight[] = [];
  const byWindow = new Map<string, ShowNight>();
  for (const r of history) {
    const key = r.window ? `${r.groupId}|${r.window}` : null;
    const night = key ? byWindow.get(key) : undefined;
    if (!night) {
      const n: ShowNight = { ...r, controllers: copyControllers(r), breaks: [] };
      nights.push(n);
      if (key) byWindow.set(key, n);
      continue;
    }
    if (night.end) night.breaks.push({ from: night.end, to: r.start, reason: night.endedBy });
    night.group = r.group;
    night.end = r.end;
    night.endedBy = r.endedBy;
    night.seen = r.seen;
    night.manual = night.manual && r.manual;
    for (const [id, c] of Object.entries(copyControllers(r))) {
      const sum = night.controllers[id];
      if (!sum) {
        night.controllers[id] = c;
        continue;
      }
      sum.name = c.name;
      sum.resyncs += c.resyncs;
      sum.offlineSec += c.offlineSec;
      if (c.outOfStepSec !== undefined) sum.outOfStepSec = (sum.outOfStepSec ?? 0) + c.outOfStepSec;
      if (c.wh !== undefined) sum.wh = (sum.wh ?? 0) + c.wh;
    }
  }
  return nights;
}

const copyControllers = (r: ShowRecord): ShowRecord['controllers'] => Object.fromEntries(Object.entries(r.controllers).map(([id, c]) => [id, { ...c }]));

/** Seconds a night's show played, up to `now` while it runs, without the breaks. */
export function playedSec(n: ShowNight, now = Date.now()): number {
  const total = (n.end ? Date.parse(n.end) : now) - Date.parse(n.start);
  return n.breaks.reduce((ms, b) => ms - breakMs(b), total) / 1000;
}
