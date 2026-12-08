// Time zone helpers built on Intl, used by the server (schedules, log lines)
// and the web UI (clock display). They work for any IANA zone, whatever the
// zone of the machine running the code.

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(tz, f);
  }
  return f;
}

/** The zone of the machine running this code (TZ in Docker, the browser's zone in the UI). */
export function localZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

/** The canonical name of an IANA zone ("america/new_york" → "America/New_York"), or null if unknown. */
export function canonicalZone(tz: string): string | null {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

export interface WallClock {
  y: number;
  /** 0-based, like Date */
  mo: number;
  d: number;
  h: number;
  mi: number;
  s: number;
}

/** Calendar date and clock time of an instant in a zone. */
export function wallClock(ms: number, tz: string): WallClock {
  const p: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(new Date(ms))) {
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  }
  return { y: p.year, mo: p.month - 1, d: p.day, h: p.hour % 24, mi: p.minute, s: p.second };
}

/** How far the zone's clock is ahead of UTC at an instant, in ms (New York in winter: -5 h). */
export function zoneOffsetMs(ms: number, tz: string): number {
  const w = wallClock(ms, tz);
  return Date.UTC(w.y, w.mo, w.d, w.h, w.mi, w.s) - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant a zone's clock shows a given date and time. Day overflow is
 * allowed (d = 32 is the 1st of the next month). Like `new Date(y, mo, d, h, mi)`
 * in that zone: a time skipped by a DST change moves forward an hour, and a
 * time that happens twice picks the first.
 */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, tz: string): Date {
  const guess = Date.UTC(y, mo, d, h, mi);
  const off1 = zoneOffsetMs(guess, tz);
  const t1 = guess - off1;
  const off2 = zoneOffsetMs(t1, tz);
  if (off2 === off1) return new Date(t1);
  const t2 = guess - off2;
  return new Date(zoneOffsetMs(t2, tz) === off2 ? t2 : t1);
}
