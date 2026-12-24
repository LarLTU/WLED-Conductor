// What a group needs before its show can run (the setup checklist on the Shows page).

import { hasAnySteps } from './seasons.js';
import type { Group, Settings } from './types.js';

/** Does the schedule, or a season's own show times, follow the sun? Then a location is needed. */
export const usesSun = (g: Pick<Group, 'schedule' | 'seasons'>) =>
  g.schedule.mode === 'sun' || (g.schedule.mode === 'times' && g.seasons.some((s) => s.schedule?.mode === 'sun'));

export const hasLocation = (s: Pick<Settings, 'latitude' | 'longitude'>) => s.latitude != null && s.longitude != null;

/** Everything but turning the conductor on. */
export const readyToRun = (g: Pick<Group, 'controllerIds' | 'steps' | 'schedule' | 'seasons'>, s: Pick<Settings, 'latitude' | 'longitude'>) =>
  g.controllerIds.length > 0 && hasAnySteps(g) && (!usesSun(g) || hasLocation(s));
