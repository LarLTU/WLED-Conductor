// A sunset show with a set stop time (a curfew). Shared, so the Schedule card's preview says what the server will do.

import { wallClock, zonedTime } from './tz.js';

/** Nights where a sunset → set-time show would be shorter than this are skipped. */
const MIN_CURFEW_SHOW_MS = 15 * 60_000;

/**
 * When a sunset show with a set stop time ends, or null for no show that night.
 * A stop time after noon is for the same evening (no show if the show would
 * start after it); a stop time before noon is the next morning.
 */
export function curfewEnd(start: Date, [h, mi]: [number, number], tz: string): Date | null {
  const w = wallClock(start.getTime(), tz);
  let end: Date | null;
  if (h >= 12) {
    // Same evening. A show starting after midnight (a big offset, or far north
    // in summer) would otherwise run until the next evening.
    end = w.h >= 12 ? zonedTime(w.y, w.mo, w.d, h, mi, tz) : null;
  } else {
    end = zonedTime(w.y, w.mo, w.d, h, mi, tz);
    if (end <= start) end = zonedTime(w.y, w.mo, w.d + 1, h, mi, tz);
  }
  // Skip nights where the show would start after its stop time, or only flash on briefly.
  return end && end.getTime() - start.getTime() >= MIN_CURFEW_SHOW_MS ? end : null;
}
