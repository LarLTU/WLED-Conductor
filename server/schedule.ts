// Show-window math: when should a group's show be running?
// All sun math is done in UTC so daylight-saving changes don't matter.

import type { Schedule, Settings } from '../shared/types.js';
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

/** Candidate show windows around `now`, oldest first. */
function sunWindows(now: Date, lat: number, lon: number, startOff: number, stopOff: number): Window[] {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const out: Window[] = [];
  for (let k = -2; k <= 2; k++) {
    const day = new Date(today + k * DAY_MS);
    const sunset = sunEventUtc(day, lat, lon, false);
    if (!sunset) continue;
    // First sunrise after this sunset (works for any longitude / UTC offset).
    let sunrise: Date | null = null;
    for (let j = 0; j <= 2 && !sunrise; j++) {
      const r = sunEventUtc(new Date(today + (k + j) * DAY_MS), lat, lon, true);
      if (r && r > sunset) sunrise = r;
    }
    if (!sunrise) continue;
    const start = new Date(sunset.getTime() + startOff * 60_000);
    const end = new Date(sunrise.getTime() + stopOff * 60_000);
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

/** Candidate windows for fixed clock times in time zone `tz`. */
function timeWindows(now: Date, startTime: string, stopTime: string, tz: string): Window[] | null {
  const s = parseHHMM(startTime);
  const e = parseHHMM(stopTime);
  if (!s || !e) return null;
  const today = wallClock(now.getTime(), tz);
  const at = (dayOffset: number, [h, mi]: [number, number]) => zonedTime(today.y, today.mo, today.d + dayOffset, h, mi, tz);
  const out: Window[] = [];
  for (let k = -1; k <= 1; k++) {
    const start = at(k, s);
    let end = at(k, e);
    if (end <= start) end = at(k + 1, e);
    out.push({ start, end });
  }
  return out;
}

export function computeWindow(schedule: Schedule, settings: Settings, now: Date): WindowResult {
  let windows: Window[];
  switch (schedule.mode) {
    case 'manual':
      return { current: null, next: null };
    case 'always':
      // Anchored at the epoch so the step position is stable across restarts.
      return { current: { start: new Date(0), end: null }, next: null };
    case 'sun': {
      if (settings.latitude == null || settings.longitude == null) {
        return { current: null, next: null, problem: 'Set your location in Settings to use sunset/sunrise.' };
      }
      windows = sunWindows(now, settings.latitude, settings.longitude, schedule.startOffsetMin, schedule.stopOffsetMin);
      break;
    }
    case 'times': {
      const w = timeWindows(now, schedule.startTime, schedule.stopTime, appZone(settings));
      if (!w) return { current: null, next: null, problem: 'Start and stop times must look like 17:30.' };
      windows = w;
      break;
    }
  }
  const merged = mergeWindows(windows);
  const current = merged.find((w) => w.start <= now && (w.end === null || now < w.end)) ?? null;
  const next = merged.find((w) => w.start > now) ?? null;
  if (!current && !next && schedule.mode === 'sun') {
    // Blame the offsets only if they are set and the same schedule without them
    // would have a show now or later.
    const noOffsets = schedule.startOffsetMin === 0 && schedule.stopOffsetMin === 0;
    const polar = noOffsets || !sunWindows(now, settings.latitude!, settings.longitude!, 0, 0).some((w) => w.end === null || w.end > now);
    return {
      current,
      next,
      problem: polar
        ? "The sun doesn't set or doesn't rise at your location right now, so there is no sunset → sunrise show. Use Set times instead."
        : 'With these offsets the show would stop before it starts. Check the start and stop offsets.',
    };
  }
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
