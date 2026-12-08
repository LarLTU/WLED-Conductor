// Seasonal shows. A group can have seasons (Halloween, Christmas…), each with a
// yearly date range and its own steps. On a date inside a season's range the
// show plays that season's steps; on other dates it plays the group's everyday
// steps. The first matching season in the list wins, and a season without
// steps is skipped.

import type { Group, Season, ShowStep } from './types.js';
import { wallClock } from './tz.js';

const md = (s: string) => Number(s.slice(0, 2)) * 100 + Number(s.slice(3, 5));

/** Whether month (1-12) and day fall in a yearly "MM-DD" range; ranges may wrap past New Year. */
export function inYearlyRange(from: string, to: string, month: number, day: number): boolean {
  const x = month * 100 + day;
  const a = md(from);
  const b = md(to);
  return a <= b ? x >= a && x <= b : x >= a || x <= b;
}

/** The season that applies at an instant (by its calendar date in `tz`), or null for everyday. */
export function seasonAt(g: Pick<Group, 'seasons'>, at: Date, tz: string): Season | null {
  if (!g.seasons?.length) return null;
  const w = wallClock(at.getTime(), tz);
  return g.seasons.find((s) => s.steps.length > 0 && inYearlyRange(s.dateFrom, s.dateTo, w.mo + 1, w.d)) ?? null;
}

/** The steps of a season by id, or the everyday steps for null or an unknown id. */
export function stepsOf(g: Pick<Group, 'steps' | 'seasons'>, seasonId: string | null | undefined): ShowStep[] {
  return (seasonId && g.seasons?.find((s) => s.id === seasonId)?.steps) || g.steps;
}

/** Whether the group has any steps at all, everyday or seasonal. */
export const hasAnySteps = (g: Pick<Group, 'steps' | 'seasons'>) => g.steps.length > 0 || !!g.seasons?.some((s) => s.steps.length > 0);
