// Seasonal shows. A group can have seasons (Halloween, Christmas…), each with a
// yearly date range and its own steps. On a date inside a season's range the
// show plays that season's steps (and, if it has its own show times, runs at
// those times); on other dates it plays the group's everyday steps at the
// usual times. Steps come from the first season in the list that has steps
// for the date, and show times from the first that has times for it, so a
// season with only times keeps the steps of whichever season (or everyday)
// would play anyway.

import type { Group, Schedule, Season, ShowStep } from './types.js';
import { wallClock } from './tz.js';

const md = (s: string) => Number(s.slice(0, 2)) * 100 + Number(s.slice(3, 5));

/** Whether month (1-12) and day fall in a yearly "MM-DD" range; ranges may wrap past New Year. */
export function inYearlyRange(from: string, to: string, month: number, day: number): boolean {
  const x = month * 100 + day;
  const a = md(from);
  const b = md(to);
  return a <= b ? x >= a && x <= b : x >= a || x <= b;
}

/** The group fields that decide which season applies (without a schedule, seasons' show times count). */
type SeasonGroup = Pick<Group, 'seasons'> & { schedule?: Schedule };

/** Seasons' own show times are only used when the group itself runs on a schedule. */
export const usesSeasonTimes = (g: SeasonGroup) => !g.schedule || g.schedule.mode === 'sun' || g.schedule.mode === 'times';

const inRange = (s: Season, month: number, day: number) => inYearlyRange(s.dateFrom, s.dateTo, month, day);

/** The season whose steps play on a date: the first in the list that has steps and covers it. */
export const stepsSeasonOn = (g: SeasonGroup, month: number, day: number): Season | null =>
  g.seasons?.find((s) => s.steps.length > 0 && inRange(s, month, day)) ?? null;

/** The season whose show times apply on a date: the first in the list that has times and covers it. */
export const timesSeasonOn = (g: SeasonGroup, month: number, day: number): Season | null =>
  usesSeasonTimes(g) ? (g.seasons?.find((s) => !!s.schedule && inRange(s, month, day)) ?? null) : null;

/**
 * The season for a calendar date (month 1-12), or null for everyday: the one whose steps play,
 * else the one whose show times apply. Steps and times are picked separately, so one season's
 * times (Christmas Eve, later) can go with another's steps (Christmas).
 */
export function seasonOn(g: SeasonGroup, month: number, day: number): Season | null {
  return stepsSeasonOn(g, month, day) ?? timesSeasonOn(g, month, day);
}

/** The season that applies at an instant (by its calendar date in `tz`), or null for everyday. */
export function seasonAt(g: SeasonGroup, at: Date, tz: string): Season | null {
  if (!g.seasons?.length) return null;
  const w = wallClock(at.getTime(), tz);
  return seasonOn(g, w.mo + 1, w.d);
}

/** The steps a season plays: its own, or the everyday steps when it has none (or for null). */
export const seasonSteps = (g: Pick<Group, 'steps'>, s: Season | null | undefined): ShowStep[] => (s && s.steps.length > 0 ? s.steps : g.steps);

/** The steps of a season by id, or the everyday steps for null, an unknown id or a season without steps. */
export function stepsOf(g: Pick<Group, 'steps' | 'seasons'>, seasonId: string | null | undefined): ShowStep[] {
  return seasonSteps(g, seasonId ? g.seasons?.find((s) => s.id === seasonId) : null);
}

/** Whether the group has any steps at all, everyday or seasonal. */
export const hasAnySteps = (g: Pick<Group, 'steps' | 'seasons'>) => g.steps.length > 0 || !!g.seasons?.some((s) => s.steps.length > 0);
