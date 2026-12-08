// Validation for API input. Everything from the browser is treated as untrusted.

import { randomUUID } from 'node:crypto';
import type { Group, OffAction, Schedule, Settings, ShowStep } from '../shared/types.js';
import { canonicalZone } from '../shared/tz.js';
import { parseHHMM } from './schedule.js';

export class BadRequest extends Error {
  statusCode = 400;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function int(v: unknown, name: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new BadRequest(`${name} must be a whole number from ${min} to ${max}`);
  }
  return v;
}

export function name(v: unknown, what = 'Name'): string {
  if (typeof v !== 'string' || !v.trim()) throw new BadRequest(`${what} is required`);
  const s = v.trim();
  if (s.length > 60) throw new BadRequest(`${what} is too long (60 characters max)`);
  return s;
}

export const presetId = (v: unknown, what = 'Preset') => int(v, what, 1, 250);

export function steps(v: unknown): ShowStep[] {
  if (!Array.isArray(v)) throw new BadRequest('steps must be a list');
  if (v.length > 200) throw new BadRequest('A show can have at most 200 steps');
  return v.map((s, i) => {
    if (!isObj(s)) throw new BadRequest(`Step ${i + 1} is invalid`);
    return {
      id: typeof s.id === 'string' && /^[a-z0-9-]{1,40}$/i.test(s.id) ? s.id : randomUUID(),
      presetId: presetId(s.presetId, `Step ${i + 1} preset`),
      duration: int(s.duration, `Step ${i + 1} duration (seconds)`, 1, 86_400),
    };
  });
}

export function schedule(v: unknown, current: Schedule): Schedule {
  if (!isObj(v)) throw new BadRequest('schedule must be an object');
  const out = { ...current };
  if (v.mode !== undefined) {
    if (!['sun', 'times', 'always', 'manual'].includes(v.mode as string)) throw new BadRequest('Unknown schedule mode');
    out.mode = v.mode as Schedule['mode'];
  }
  if (v.startOffsetMin !== undefined) out.startOffsetMin = int(v.startOffsetMin, 'Start offset', -720, 720);
  if (v.stopOffsetMin !== undefined) out.stopOffsetMin = int(v.stopOffsetMin, 'Stop offset', -720, 720);
  for (const k of ['startTime', 'stopTime'] as const) {
    if (v[k] !== undefined) {
      if (typeof v[k] !== 'string' || !parseHHMM(v[k] as string)) throw new BadRequest(`${k === 'startTime' ? 'Start' : 'Stop'} time must look like 17:30`);
      out[k] = (v[k] as string).trim().padStart(5, '0');
    }
  }
  return out;
}

export function offAction(v: unknown): OffAction {
  if (!isObj(v)) throw new BadRequest('offAction must be an object');
  if (v.type === 'power-off') return { type: 'power-off' };
  if (v.type === 'preset') return { type: 'preset', presetId: presetId(v.presetId, 'Off preset') };
  throw new BadRequest('Unknown off action');
}

/** Validate a partial group update. Controller ids are checked by the caller. */
export function groupPatch(v: unknown, current: Group): Partial<Group> {
  if (!isObj(v)) throw new BadRequest('Expected an object');
  const out: Partial<Group> = {};
  if (v.name !== undefined) out.name = name(v.name, 'Group name');
  if (v.controllerIds !== undefined) {
    if (!Array.isArray(v.controllerIds) || !v.controllerIds.every((x) => typeof x === 'string')) {
      throw new BadRequest('controllerIds must be a list of ids');
    }
    out.controllerIds = [...new Set(v.controllerIds as string[])];
  }
  if (v.steps !== undefined) out.steps = steps(v.steps);
  if (v.schedule !== undefined) out.schedule = schedule(v.schedule, current.schedule);
  if (v.offAction !== undefined) out.offAction = offAction(v.offAction);
  if (v.brightness !== undefined) out.brightness = v.brightness === null ? null : int(v.brightness, 'Brightness', 1, 255);
  if (v.checkInterval !== undefined) out.checkInterval = int(v.checkInterval, 'Check interval', 2, 600);
  if (v.enabled !== undefined) {
    if (typeof v.enabled !== 'boolean') throw new BadRequest('enabled must be true or false');
    out.enabled = v.enabled;
  }
  return out;
}

export function settingsPatch(v: unknown): Partial<Settings> {
  if (!isObj(v)) throw new BadRequest('Expected an object');
  const out: Partial<Settings> = {};
  const coord = (x: unknown, what: string, lim: number) => {
    if (x === null) return null;
    if (typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) > lim) throw new BadRequest(`${what} must be a number between -${lim} and ${lim}`);
    return Math.round(x * 1e5) / 1e5;
  };
  if (v.latitude !== undefined) out.latitude = coord(v.latitude, 'Latitude', 90);
  if (v.longitude !== undefined) out.longitude = coord(v.longitude, 'Longitude', 180);
  if (v.timezone !== undefined) {
    if (v.timezone === null || v.timezone === '') out.timezone = null;
    else {
      const tz = typeof v.timezone === 'string' ? canonicalZone(v.timezone.trim()) : null;
      if (!tz) throw new BadRequest(`Unknown time zone ${JSON.stringify(v.timezone)}. Use a name like America/New_York.`);
      out.timezone = tz;
    }
  }
  return out;
}
