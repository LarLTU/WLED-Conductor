// Show-window math: when should a group's show be running?
// All sun math is done in UTC so daylight-saving changes don't matter.

import { timesSeasonOn, usesSeasonTimes } from '../shared/seasons.js';
import { ALL_DAYS, type Group, type Schedule, type Season, type Settings } from '../shared/types.js';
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
  // ut is a time of day, so it wraps at 24 h. Pick the day it belongs to: the one nearest the rough
  // estimate the algorithm started from (6:00 / 18:00 local solar time). Otherwise, where the event
  // is near 00:00 UTC (sunset in the Americas in spring and summer), it lands a day early on some
  // days and two evenings' sunsets fall a minute apart.
  const guess = (rising ? 6 : 18) - lngHour;
  const hours = [ut - 24, ut, ut + 24].reduce((best, x) => (Math.abs(x - guess) < Math.abs(best - guess) ? x : best));
  return new Date(dayUtcMidnight.getTime() + hours * 3_600_000);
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
  /** Every window found from two days back to two days ahead, ended ones too (for joining schedules). */
  windows?: Window[];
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

/**
 * An extra rule for which calendar dates a schedule may start a show on (the
 * dates a season does or doesn't cover). `key` identifies the rule for caching.
 */
export interface DateFilter {
  key: string;
  /** month 1-12 */
  allow: (month: number, day: number) => boolean;
}

/** Whether the show may start on the calendar day (in `tz`) that `start` falls on. */
function dayAllowed(start: Date, s: Schedule, tz: string, extra?: DateFilter): boolean {
  const w = wallClock(start.getTime(), tz);
  return dateAllowed(w.y, w.mo, w.d, s, extra);
}

/** Whether the show may start on this calendar date (day overflow allowed: d = 32 is the 1st of next month). */
function dateAllowed(y: number, mo: number, d: number, s: Schedule, extra?: DateFilter): boolean {
  const date = new Date(Date.UTC(y, mo, d));
  const days = s.days ?? ALL_DAYS;
  if (days.length < 7 && !days.includes(date.getUTCDay())) return false;
  if (extra && !extra.allow(date.getUTCMonth() + 1, date.getUTCDate())) return false;
  const from = monthDay(s.dateFrom ?? null);
  const to = monthDay(s.dateTo ?? null);
  if (from === null || to === null) return true;
  const md = (date.getUTCMonth() + 1) * 100 + date.getUTCDate();
  return from <= to ? md >= from && md <= to : md >= from || md <= to;
}

/** Next-show answers from the year look-ahead, by schedule + location + zone. */
const lookAheadCache = new Map<string, { next: Window | null; scannedAt: number; recheckAt: number }>();

const hasDayFilter = (s: Schedule) => (s.days ?? ALL_DAYS).length < 7 || (monthDay(s.dateFrom ?? null) !== null && monthDay(s.dateTo ?? null) !== null);

export function computeWindow(schedule: Schedule, settings: Settings, now: Date, extra?: DateFilter): WindowResult {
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
      const allow = hasDayFilter(schedule) || extra ? (y: number, mo: number, d: number) => dateAllowed(y, mo, d, schedule, extra) : undefined;
      candidates = (from, to) => timeWindows(now, schedule.startTime, schedule.stopTime, tz, from, to, allow)!;
      break;
    }
  }
  const filtered = hasDayFilter(schedule) || !!extra;
  const keep = (ws: Window[]) => (filtered ? ws.filter((w) => dayAllowed(w.start, schedule, tz, extra)) : ws);
  const merged = mergeWindows(keep(candidates(-2, 2)));
  const current = merged.find((w) => w.start <= now && (w.end === null || now < w.end)) ?? null;
  let next = merged.find((w) => w.start > now) ?? null;
  const curfew = schedule.mode === 'sun' && schedule.sunStop === 'time';
  if (!next && (filtered || curfew)) {
    // The next show may be weeks away (a date range, or a stop time that is
    // before sunset in summer): look ahead up to a year. That is slow-ish, so
    // the answer is cached until it passes.
    const key = JSON.stringify([schedule, settings.latitude, settings.longitude, tz, extra?.key ?? null]);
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
  return { current, next, windows: merged };
}

/**
 * A group's show windows. On the dates of a season with its own show times the
 * season's times are used, on all other dates the group's own schedule. Which
 * schedule applies is decided by the date a show starts on, like its steps.
 * Seasons' show times are only used when the group runs on a schedule.
 */
export function groupWindow(g: Pick<Group, 'schedule' | 'seasons'>, settings: Settings, now: Date): WindowResult {
  const own = usesSeasonTimes(g) ? (g.seasons ?? []).filter((s) => s.schedule) : [];
  if (own.length === 0) return strip(computeWindow(g.schedule, settings, now));

  // Which season's times apply on a date depends only on the seasons that have times, in order.
  const rules = JSON.stringify(own.map((s) => [s.id, s.dateFrom, s.dateTo]));
  const plans = [
    { name: null as string | null, schedule: g.schedule, allow: (mo: number, d: number) => !timesSeasonOn(g, mo, d), key: 'everyday' },
    ...own.map((s) => ({ name: s.name, schedule: s.schedule!, allow: (mo: number, d: number) => timesSeasonOn(g, mo, d)?.id === s.id, key: s.id })),
  ];
  /** All windows of every part around `at`, joined where they overlap; `tag` keeps look-ahead caches apart. */
  const joinedAt = (at: Date, tag: string) => {
    let problem: string | undefined;
    const windows: Window[] = [];
    for (const plan of plans) {
      const r = computeWindow(plan.schedule, settings, at, { key: `${plan.key}${tag} ${rules}`, allow: plan.allow });
      windows.push(...(r.windows ?? []), ...(r.current ? [r.current] : []), ...(r.next ? [r.next] : []));
      if (!r.problem || problem) continue;
      // No show on these dates. Is the schedule itself the problem (no location, a bad time, polar night)?
      const alone = computeWindow(plan.schedule, settings, at).problem;
      if (alone) problem = plan.name ? `${plan.name}: ${alone}` : alone;
      // The everyday times may have no dates left when seasons cover the whole year; that's fine.
      else if (plan.name) problem = seasonHidden(g, own.find((x) => x.id === plan.key)!) ?? `${plan.name}: no show on the season's dates with these show times and days.`;
    }
    // Join windows that overlap (an everyday show running into a season's first night). Ended windows
    // are included, so a joined show keeps its start after the part it started with has ended.
    windows.sort((a, b) => a.start.getTime() - b.start.getTime());
    const joined: Window[] = [];
    for (const w of windows) {
      const last = joined[joined.length - 1];
      if (last && (last.end === null || w.start < last.end)) {
        if (last.end !== null && (w.end === null || w.end > last.end)) last.end = w.end;
        continue;
      }
      joined.push({ ...w });
    }
    return { joined, problem };
  };

  const { joined, problem: found } = joinedAt(now, '');
  let problem = found;
  const current = joined.find((w) => w.start <= now && (w.end === null || now < w.end)) ?? null;
  let next = joined.find((w) => w.start > now) ?? null;
  // A part's upcoming window may have been joined into the running show, and that part's following
  // window may be further out than this look covered: find the next show from where this one ends.
  // (current.end doesn't change during the show, so its look-ahead is cached like any other.)
  if (current?.end) {
    const end = current.end;
    next = joinedAt(end, '@end').joined.find((w) => w.start >= end) ?? null;
  }
  if (!problem && !current && !next) problem = 'No show in the next year with these days and dates.';
  return problem ? { current, next, problem } : { current, next };
}

/** Why a season's own times never apply because seasons above it with times cover all its dates, if so. */
function seasonHidden(g: Pick<Group, 'schedule' | 'seasons'>, s: Season): string | null {
  const above = new Set<string>();
  let [m, d] = s.dateFrom.split('-').map(Number);
  for (let i = 0; i < 370; i++) {
    const who = timesSeasonOn(g, m, d);
    if (who?.id === s.id) return null;
    if (who) above.add(who.name);
    if (`${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` === s.dateTo) break;
    d++;
    if (d > [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]) {
      d = 1;
      m = (m % 12) + 1;
    }
  }
  return above.size ? `${s.name}: its dates are covered by ${[...above].join(', ')}, higher in the list, so its own show times never apply. Move it up to use them.` : null;
}

/** A result without the window list (callers only need current, next and the problem). */
function strip(r: WindowResult): WindowResult {
  const { windows: _w, ...rest } = r;
  return rest;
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
