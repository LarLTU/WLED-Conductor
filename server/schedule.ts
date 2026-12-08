// Show-window math: when should a group's show be running?
// All sun math is done in UTC so daylight-saving changes don't matter.

import { ALL_DAYS, type Schedule, type Settings } from '../shared/types.js';
import { canonicalZone, localZone, wallClock, zonedTime } from '../shared/tz.js';

const DAY_MS = 86_400_000;
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;
const mod = (a: number, n: number) => ((a % n) + n) % n;

/**
 * Sunrise or sunset for a UTC calendar day (NOAA / Almanac for Computers
 * algorithm, accurate to a minute or two). Returns null when the sun doesn't
 * rise or set that day (polar regions).
 */
export function sunEventUtc(dayUtcMidnight: Date, lat: number, lon: number, rising: boolean, zenith = 90.833): Date | null {
  const y = dayUtcMidnight.getUTCFullYear();
  const n = Math.floor((dayUtcMidnight.getTime() - Date.UTC(y, 0, 1)) / DAY_MS) + 1;
  const lngHour = lon / 15;
  const t = n + ((rising ? 6 : 18) - lngHour) / 24;

  const m = 0.9856 * t - 3.289;
  const l = mod(m + 1.916 * Math.sin(rad(m)) + 0.02 * Math.sin(rad(2 * m)) + 282.634, 360);

  let ra = mod(deg(Math.atan(0.91764 * Math.tan(rad(l)))), 360);
  ra += Math.floor(l / 90) * 90 - Math.floor(ra / 90) * 90;
  ra /= 15;

  const sinDec = 0.39782 * Math.sin(rad(l));
  const cosDec = Math.cos(Math.asin(sinDec));
  const cosH = (Math.cos(rad(zenith)) - sinDec * Math.sin(rad(lat))) / (cosDec * Math.cos(rad(lat)));
  if (cosH > 1 || cosH < -1) return null;

  let h = rising ? 360 - deg(Math.acos(cosH)) : deg(Math.acos(cosH));
  h /= 15;

  const localMean = h + ra - 0.06571 * t - 6.622;
  const ut = mod(localMean - lngHour, 24);
  return new Date(dayUtcMidnight.getTime() + ut * 3_600_000);
}

export interface Window {
  start: Date;
  /** null = runs until stopped */
  end: Date | null;
}

export interface WindowResult {
  current: Window | null;
  next: Window | null;
  /** Human-readable reason when the schedule can't produce windows. */
  problem?: string;
}

/** Nights where a sunset → set-time show would be shorter than this are skipped. */
const MIN_CURFEW_SHOW_MS = 15 * 60_000;

/**
 * When a sunset show with a set stop time ends, or null for no show that night.
 * A stop time after noon is for the same evening (no show if the show would
 * start after it); a stop time before noon is the next morning.
 */
function curfewEnd(start: Date, [h, mi]: [number, number], tz: string): Date | null {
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

/** Candidate sun windows for UTC days `from`..`to` relative to today, oldest first. */
function sunWindows(now: Date, lat: number, lon: number, s: Schedule, tz: string, from = -2, to = 2, ignoreOffsets = false): Window[] {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const startOff = ignoreOffsets ? 0 : s.startOffsetMin;
  const stopOff = ignoreOffsets ? 0 : s.stopOffsetMin;
  const curfew = s.sunStop === 'time' ? parseHHMM(s.stopTime) : null;
  const out: Window[] = [];
  for (let k = from; k <= to; k++) {
    const day = new Date(today + k * DAY_MS);
    const sunset = sunEventUtc(day, lat, lon, false);
    if (!sunset) continue;
    const start = new Date(sunset.getTime() + startOff * 60_000);
    let end: Date;
    if (curfew) {
      const e = curfewEnd(start, curfew, tz);
      if (!e) continue; // stop time is before the show starts: no show that night
      end = e;
    } else {
      // First sunrise after this sunset (works for any longitude / UTC offset).
      let sunrise: Date | null = null;
      for (let j = 0; j <= 2 && !sunrise; j++) {
        const r = sunEventUtc(new Date(today + (k + j) * DAY_MS), lat, lon, true);
        if (r && r > sunset) sunrise = r;
      }
      if (!sunrise) continue;
      end = new Date(sunrise.getTime() + stopOff * 60_000);
    }
    if (end > start) out.push({ start, end });
  }
  return out;
}

export function parseHHMM(s: string): [number, number] | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return [h, mi];
}

/** The time zone the app runs on: the one chosen in Settings, else the server's. */
export function appZone(settings: Settings): string {
  // A saved zone this Node build doesn't know (shouldn't happen) falls back to the server's.
  return (settings.timezone && canonicalZone(settings.timezone)) || localZone();
}

/**
 * Candidate windows for fixed clock times in time zone `tz`, for days
 * `from`..`to` relative to today. `allow` skips days cheaply, before the time
 * zone math.
 */
function timeWindows(now: Date, startTime: string, stopTime: string, tz: string, from = -1, to = 1, allow?: (y: number, mo: number, d: number) => boolean): Window[] | null {
  const s = parseHHMM(startTime);
  const e = parseHHMM(stopTime);
  if (!s || !e) return null;
  const today = wallClock(now.getTime(), tz);
  const at = (dayOffset: number, [h, mi]: [number, number]) => zonedTime(today.y, today.mo, today.d + dayOffset, h, mi, tz);
  const out: Window[] = [];
  for (let k = from; k <= to; k++) {
    if (allow && !allow(today.y, today.mo, today.d + k)) continue;
    const start = at(k, s);
    let end = at(k, e);
    if (end <= start) end = at(k + 1, e);
    out.push({ start, end });
  }
  return out;
}

const monthDay = (s: string | null) => {
  const m = s ? /^(\d{2})-(\d{2})$/.exec(s) : null;
  return m ? Number(m[1]) * 100 + Number(m[2]) : null;
};

/** Whether the show may start on the calendar day (in `tz`) that `start` falls on. */
export function dayAllowed(start: Date, s: Schedule, tz: string): boolean {
  const w = wallClock(start.getTime(), tz);
  return dateAllowed(w.y, w.mo, w.d, s);
}

/** Whether the show may start on this calendar date (day overflow allowed: d = 32 is the 1st of next month). */
function dateAllowed(y: number, mo: number, d: number, s: Schedule): boolean {
  const date = new Date(Date.UTC(y, mo, d));
  const days = s.days ?? ALL_DAYS;
  if (days.length < 7 && !days.includes(date.getUTCDay())) return false;
  const from = monthDay(s.dateFrom ?? null);
  const to = monthDay(s.dateTo ?? null);
  if (from === null || to === null) return true;
  const md = (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
  return from <= to ? md >= from && md <= to : md >= from || md <= to;
}

/** Next-show answers from the year look-ahead, by schedule + location + zone. */
const lookAheadCache = new Map<string, { next: Window | null; scannedAt: number; recheckAt: number }>();

const hasDayFilter = (s: Schedule) => (s.days ?? ALL_DAYS).length < 7 || (monthDay(s.dateFrom ?? null) !== null && monthDay(s.dateTo ?? null) !== null);

export function computeWindow(schedule: Schedule, settings: Settings, now: Date): WindowResult {
  const tz = appZone(settings);
  let candidates: (from: number, to: number) => Window[];
  switch (schedule.mode) {
    case 'manual':
      return { current: null, next: null };
    case 'always':
      // Anchored at the epoch so the step position is stable across restarts.
      return { current: { start: new Date(0), end: null }, next: null };
    case 'sun': {
      const { latitude: lat, longitude: lon } = settings;
      if (lat == null || lon == null) {
        return { current: null, next: null, problem: 'Set your location in Settings to use sunset/sunrise.' };
      }
      if (schedule.sunStop === 'time' && !parseHHMM(schedule.stopTime)) return { current: null, next: null, problem: 'The stop time must look like 23:00.' };
      candidates = (from, to) => sunWindows(now, lat, lon, schedule, tz, from, to);
      break;
    }
    case 'times': {
      if (!parseHHMM(schedule.startTime) || !parseHHMM(schedule.stopTime)) return { current: null, next: null, problem: 'Start and stop times must look like 17:30.' };
      const allow = hasDayFilter(schedule) ? (y: number, mo: number, d: number) => dateAllowed(y, mo, d, schedule) : undefined;
      candidates = (from, to) => timeWindows(now, schedule.startTime, schedule.stopTime, tz, from, to, allow)!;
      break;
    }
  }
  const filtered = hasDayFilter(schedule);
  const keep = (ws: Window[]) => (filtered ? ws.filter((w) => dayAllowed(w.start, schedule, tz)) : ws);
  const merged = mergeWindows(keep(candidates(-2, 2)));
  const current = merged.find((w) => w.start <= now && (w.end === null || now < w.end)) ?? null;
  let next = merged.find((w) => w.start > now) ?? null;
  const curfew = schedule.mode === 'sun' && schedule.sunStop === 'time';
  if (!next && (filtered || curfew)) {
    // The next show may be weeks away (a date range, or a stop time that is
    // before sunset in summer): look ahead up to a year. That is slow-ish, so
    // the answer is cached until it passes.
    const key = JSON.stringify([schedule, settings.latitude, settings.longitude, tz]);
    const hit = lookAheadCache.get(key);
    // Only trust it for times after the scan (the clock may have been set back).
    const usable = hit && now.getTime() >= hit.scannedAt && (hit.next ? hit.next.start > now : now.getTime() < hit.recheckAt);
    if (hit && usable) next = hit.next;
    else {
      for (let from = 3; from <= 372 && !next; from += 7) {
        next = keep(candidates(from, from + 6)).find((w) => w.start > now) ?? null;
      }
      if (lookAheadCache.size > 200) lookAheadCache.clear();
      lookAheadCache.set(key, { next, scannedAt: now.getTime(), recheckAt: now.getTime() + 3_600_000 });
    }
  }
  if (!current && !next && schedule.mode === 'sun') {
    // Polar day/night if even the plain sunset → sunrise show (no offsets, any day) can't run.
    const plain = { ...schedule, sunStop: 'sunrise' as const };
    const polar = !sunWindows(now, settings.latitude!, settings.longitude!, plain, tz, -2, 2, true).some((w) => w.end === null || w.end > now);
    const noOffsets = schedule.startOffsetMin === 0 && (curfew || schedule.stopOffsetMin === 0);
    return {
      current,
      next,
      problem:
        polar || (noOffsets && !curfew && !filtered)
          ? "The sun doesn't set or doesn't rise at your location right now, so there is no sunset → sunrise show. Use Set times instead."
          : curfew
            ? 'With this stop time there is no show in the next year: the show would always start after it stops. Check the stop time and start offset.'
            : filtered
              ? 'No show in the next year with these days and dates.'
              : 'With these offsets the show would stop before it starts. Check the start and stop offsets.',
    };
  }
  if (!current && !next && filtered) return { current, next, problem: 'No show in the next year with these days and dates.' };
  return { current, next };
}

/**
 * Sort windows and join any that overlap (possible with large offsets). Only a
 * few days of candidates are computed, so the true start of a run of joined
 * windows is unknown; it is pinned to the epoch (like "always") so the show's
 * position doesn't jump every day. Windows that merely touch stay separate.
 */
function mergeWindows(windows: Window[]): Window[] {
  const sorted = [...windows].sort((a, b) => a.start.getTime() - b.start.getTime());
  const out: Window[] = [];
  for (const w of sorted) {
    const last = out[out.length - 1];
    if (last && (last.end === null || w.start < last.end)) {
      last.start = new Date(0);
      if (last.end !== null && (w.end === null || w.end > last.end)) last.end = w.end;
      continue;
    }
    out.push({ ...w });
  }
  return out;
}

export interface StepPosition {
  index: number;
  cycle: number; // how many full loops have completed
  stepStart: Date;
  stepEnd: Date;
}

/** Which step should be showing at `now`, counting from `anchor`. */
export function stepAt(durations: number[], anchor: Date, now: Date): StepPosition | null {
  const total = durations.reduce((a, b) => a + b, 0) * 1000;
  if (durations.length === 0 || total <= 0) return null;
  const elapsed = Math.max(0, now.getTime() - anchor.getTime());
  const cycle = Math.floor(elapsed / total);
  let pos = elapsed - cycle * total;
  const cycleStart = anchor.getTime() + cycle * total;
  let offset = 0;
  for (let i = 0; i < durations.length; i++) {
    const d = durations[i] * 1000;
    if (pos < d) {
      return { index: i, cycle, stepStart: new Date(cycleStart + offset), stepEnd: new Date(cycleStart + offset + d) };
    }
    pos -= d;
    offset += d;
  }
  // Floating point edge: treat as the first step of the next loop.
  const d0 = durations[0] * 1000;
  return { index: 0, cycle: cycle + 1, stepStart: new Date(cycleStart + total), stepEnd: new Date(cycleStart + total + d0) };
}

/** Offset into the cycle (ms) at which step `index` begins. */
export function stepOffsetMs(durations: number[], index: number): number {
  let ms = 0;
  for (let i = 0; i < index && i < durations.length; i++) ms += durations[i] * 1000;
  return ms;
}
