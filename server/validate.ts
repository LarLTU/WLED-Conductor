// Validation for API input. Everything from the browser is treated as untrusted.

import { randomUUID } from 'node:crypto';
import { DEFAULT_ALERTS, DEFAULT_MQTT, DEFAULT_SCHEDULE, type MqttSettings, type AlertFormat, type AlertSettings, type EnergySettings, type Group, type NightException, type OffAction, type PresetMapping, type Schedule, type Season, type Settings, type ShowStep } from '../shared/types.js';
import { MASKED, maskAlertUrl, maskMqtt, needsPasswordAgain } from '../shared/mask.js';
import { TELEGRAM_CHAT, telegramToken } from '../shared/telegram.js';
import { canonicalZone } from '../shared/tz.js';
import { DEFAULT_ENERGY } from '../shared/power.js';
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

/** Seasonal shows: name, yearly date range and steps each. */
export function seasons(v: unknown): Season[] {
  if (!Array.isArray(v)) throw new BadRequest('seasons must be a list');
  if (v.length > 20) throw new BadRequest('A group can have at most 20 seasons');
  const out = v.map((s, i): Season => {
    if (!isObj(s)) throw new BadRequest(`Season ${i + 1} is invalid`);
    const label = typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, 60) : `Season ${i + 1}`;
    if (s.dateFrom == null || s.dateTo == null || s.dateFrom === '' || s.dateTo === '') throw new BadRequest(`${label}: set both dates`);
    let st: ShowStep[];
    try {
      st = steps(s.steps ?? []);
    } catch (err) {
      throw new BadRequest(`${label}: ${(err as Error).message}`);
    }
    let sched: Schedule | null = null;
    if (s.schedule != null) {
      try {
        sched = schedule(s.schedule, DEFAULT_SCHEDULE);
      } catch (err) {
        throw new BadRequest(`${label} show times: ${(err as Error).message}`);
      }
      if (sched.mode !== 'sun' && sched.mode !== 'times') throw new BadRequest(`${label}: a season's own show times must be sunset or set times`);
      // The season's dates decide the days; its show times only add weekdays.
      sched.dateFrom = null;
      sched.dateTo = null;
    }
    return {
      id: typeof s.id === 'string' && /^[a-z0-9-]{1,40}$/i.test(s.id) ? s.id : randomUUID(),
      name: name(s.name, 'Season name'),
      dateFrom: monthDay(s.dateFrom, `${label} start date`),
      dateTo: monthDay(s.dateTo, `${label} end date`),
      steps: st,
      schedule: sched,
    };
  });
  if (new Set(out.map((s) => s.id)).size !== out.length) throw new BadRequest('Two seasons have the same id');
  return out;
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
  if (v.sunStop !== undefined) {
    if (v.sunStop !== 'sunrise' && v.sunStop !== 'time') throw new BadRequest('sunStop must be "sunrise" or "time"');
    out.sunStop = v.sunStop;
  }
  if (v.days !== undefined) {
    if (!Array.isArray(v.days) || !v.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) throw new BadRequest('days must be a list of weekdays 0-6');
    if (v.days.length === 0) throw new BadRequest('Pick at least one day of the week');
    out.days = [...new Set(v.days as number[])].sort();
  }
  for (const k of ['dateFrom', 'dateTo'] as const) {
    if (v[k] === undefined) continue;
    if (v[k] === null || v[k] === '') out[k] = null;
    else out[k] = monthDay(v[k], k === 'dateFrom' ? 'Start date' : 'End date');
  }
  if ((out.dateFrom === null) !== (out.dateTo === null)) throw new BadRequest('Set both dates of the date range, or neither');
  return out;
}

const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** "MM-DD" for a yearly date (Feb 29 allowed). */
function monthDay(v: unknown, what: string): string {
  const m = typeof v === 'string' ? /^(\d{1,2})-(\d{1,2})$/.exec(v.trim()) : null;
  const mo = m ? Number(m[1]) : 0;
  const d = m ? Number(m[2]) : 0;
  if (!m || mo < 1 || mo > 12 || d < 1 || d > DAYS_IN_MONTH[mo - 1]) throw new BadRequest(`${what} must be a month and day like 12-01`);
  return `${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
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
  if (v.setupDone !== undefined) {
    if (typeof v.setupDone !== 'boolean') throw new BadRequest('setupDone must be true or false');
    out.setupDone = v.setupDone;
  }
  if (v.presetMap !== undefined) out.presetMap = presetMap(v.presetMap);
  if (v.seasons !== undefined) out.seasons = seasons(v.seasons);
  if (v.resumeAfterMin !== undefined) out.resumeAfterMin = v.resumeAfterMin === null ? null : int(v.resumeAfterMin, 'Resume after (minutes)', 1, 1440);
  if (v.exceptions !== undefined) out.exceptions = exceptions(v.exceptions);
  return out;
}

/** "YYYY-MM-DD" for a real calendar date. */
export function isoDay(v: unknown, what = 'Date'): string {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim()) : null;
  const y = m ? Number(m[1]) : 0;
  const mo = m ? Number(m[2]) : 0;
  const d = m ? Number(m[3]) : 0;
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (!m || y < 2000 || y > 2200 || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) throw new BadRequest(`${what} must be a date like 2026-12-24`);
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** One-off dates, sorted by date: no show, or a show with its own (or the usual) times. */
export function exceptions(v: unknown): NightException[] {
  if (!Array.isArray(v)) throw new BadRequest('exceptions must be a list');
  if (v.length > 100) throw new BadRequest('A group can have at most 100 one-off dates');
  const out = v.map((e, i): NightException => {
    if (!isObj(e)) throw new BadRequest(`One-off date ${i + 1} is invalid`);
    const date = isoDay(e.date, `One-off date ${i + 1}`);
    if (e.off !== undefined && typeof e.off !== 'boolean') throw new BadRequest(`${date}: off must be true or false`);
    if (e.off) return { date, off: true };
    const x: NightException = { date };
    for (const k of ['start', 'stop'] as const) {
      if (e[k] == null || e[k] === '') continue;
      if (typeof e[k] !== 'string' || !parseHHMM(e[k] as string)) throw new BadRequest(`${date}: the ${k} time must look like 17:30`);
      x[k] = (e[k] as string).trim().padStart(5, '0');
    }
    if (x.start && x.start === x.stop) throw new BadRequest(`${date}: the show can't start and stop at the same time`);
    return x;
  });
  if (new Set(out.map((e) => e.date)).size !== out.length) throw new BadRequest('A date is listed twice in the one-off dates');
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/** Per-controller preset numbering. Entries that change nothing are dropped. */
export function presetMap(v: unknown): Record<string, PresetMapping> {
  if (!isObj(v)) throw new BadRequest('presetMap must be an object');
  const out: Record<string, PresetMapping> = {};
  for (const [id, m] of Object.entries(v)) {
    if (!/^[a-z0-9-]{1,64}$/i.test(id) || id in Object.prototype || !isObj(m)) throw new BadRequest('presetMap entries must be controller id → { offset, overrides }');
    const offset = m.offset === undefined ? 0 : int(m.offset, 'Preset number offset', -249, 249);
    const overrides: Record<string, number> = {};
    if (m.overrides !== undefined) {
      if (!isObj(m.overrides) || Object.keys(m.overrides).length > 250) throw new BadRequest('overrides must map preset numbers to preset numbers');
      for (const [k, to] of Object.entries(m.overrides)) {
        const from = presetId(Number(k), 'Show preset');
        overrides[String(from)] = presetId(to, `Preset used for ${from}`);
      }
    }
    if (offset !== 0 || Object.keys(overrides).length) out[id] = { offset, overrides };
  }
  return out;
}

export function settingsPatch(v: unknown, current: Settings = { latitude: null, longitude: null, timezone: null, alerts: DEFAULT_ALERTS, mqtt: DEFAULT_MQTT }): Partial<Settings> {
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
  if (v.alerts !== undefined) out.alerts = alerts(v.alerts, current.alerts);
  if (v.mqtt !== undefined) out.mqtt = mqtt(v.mqtt, current.mqtt);
  if (v.energy !== undefined) out.energy = energy(v.energy, current.energy ?? DEFAULT_ENERGY);
  if (v.followMac !== undefined) {
    if (typeof v.followMac !== 'boolean') throw new BadRequest('followMac must be true or false');
    out.followMac = v.followMac;
  }
  return out;
}

function energy(v: unknown, current: EnergySettings): EnergySettings {
  if (!isObj(v)) throw new BadRequest('energy must be an object');
  const out = { ...current };
  if (v.price !== undefined) {
    if (v.price === null || v.price === '') out.price = null;
    else if (typeof v.price !== 'number' || !Number.isFinite(v.price) || v.price < 0 || v.price > 1_000_000) throw new BadRequest('The price per kWh must be a number from 0 to 1,000,000');
    else out.price = Math.round(v.price * 1e4) / 1e4;
  }
  if (v.currency !== undefined) {
    const code = typeof v.currency === 'string' ? v.currency.trim().toUpperCase() : '';
    let ok = /^[A-Z]{3}$/.test(code);
    try {
      if (ok) new Intl.NumberFormat('en', { style: 'currency', currency: code });
    } catch {
      ok = false;
    }
    if (!ok) throw new BadRequest('Enter a currency code like USD or EUR');
    out.currency = code;
  }
  return out;
}

/** Controller LED supply voltage: 1-60 V. */
export function volts(v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 1 || v > 60) throw new BadRequest('The LED voltage must be a number from 1 to 60');
  return Math.round(v * 10) / 10;
}

/**
 * The new address, or the saved one when the browser sends back the masked version it was given.
 * A masked address that was edited is refused: filling in the saved secret could send it to another server.
 */
function unmask(url: unknown, masked: string | null, saved: string | null): unknown {
  if (typeof url !== 'string') return url;
  if (url.trim() === masked) return saved;
  // Not only all eight asterisks: one may have been deleted, or something typed between them. A single one is fine in a real password.
  if (!url.includes(masked === saved ? MASKED : '**')) return url;
  throw new BadRequest(`Part of the saved address is hidden (${MASKED}). To change it, enter the whole address again.`);
}

function mqtt(v: unknown, current: MqttSettings): MqttSettings {
  if (!isObj(v)) throw new BadRequest('mqtt must be an object');
  const out = { ...current };
  if (v.url !== undefined) {
    const url = unmask(v.url, maskMqtt(current).url, current.url);
    if (url === null || url === '') out.url = null;
    else {
      let u: URL | null = null;
      try {
        u = typeof url === 'string' && url.length <= 300 ? new URL(url.trim()) : null;
      } catch {
        // handled below
      }
      if (!u || !['mqtt:', 'mqtts:', 'ws:', 'wss:'].includes(u.protocol) || !u.hostname) {
        throw new BadRequest('The MQTT broker address must look like mqtt://192.168.1.10:1883 (or mqtts://, ws://, wss://)');
      }
      out.url = u.toString().replace(/\/$/, '');
    }
  }
  for (const k of ['username', 'password'] as const) {
    if (v[k] === undefined || (k === 'password' && v[k] === MASKED)) continue;
    if (typeof v[k] !== 'string' || (v[k] as string).length > 200) throw new BadRequest(`MQTT ${k} must be text`);
    out[k] = v[k] as string;
  }
  if ((v.password === undefined || v.password === MASKED) && needsPasswordAgain(out.url, current)) {
    throw new BadRequest(`${current.url ? 'The saved MQTT password isn’t sent to a new broker address.' : 'MQTT was off.'} Enter the password again, or leave it empty if this broker needs none.`);
  }
  if (v.prefix !== undefined) {
    if (typeof v.prefix !== 'string' || !/^[A-Za-z0-9_-][A-Za-z0-9_/-]{0,62}$/.test(v.prefix) || v.prefix.endsWith('/')) {
      throw new BadRequest('The MQTT topic prefix may use letters, numbers, - _ and /');
    }
    out.prefix = v.prefix;
  }
  if (v.homeAssistant !== undefined) {
    if (typeof v.homeAssistant !== 'boolean') throw new BadRequest('homeAssistant must be true or false');
    out.homeAssistant = v.homeAssistant;
  }
  return out;
}

function alerts(v: unknown, current: AlertSettings): AlertSettings {
  if (!isObj(v)) throw new BadRequest('alerts must be an object');
  const out = { ...current };
  if (v.url !== undefined) {
    const url = unmask(v.url, maskAlertUrl(current), current.url);
    if (url === null || url === '') out.url = null;
    else {
      let u: URL | null = null;
      try {
        u = typeof url === 'string' && url.length <= 500 ? new URL(url.trim()) : null;
      } catch {
        // handled below
      }
      if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) throw new BadRequest('The alert address must be a web address starting with http:// or https://');
      out.url = u.toString();
    }
  }
  if (v.format !== undefined) {
    if (!['ntfy', 'discord', 'json', 'telegram'].includes(v.format as string)) throw new BadRequest('Unknown alert format');
    out.format = v.format as AlertFormat;
  }
  if (v.chatId !== undefined) {
    if (typeof v.chatId !== 'string' || v.chatId.length > 40) throw new BadRequest('chatId must be text');
    out.chatId = v.chatId.trim();
  }
  // A bot address under another format would post the wrong body to Telegram and fail every time.
  if (out.format !== 'telegram' && telegramToken(out.url)) throw new BadRequest('That is a Telegram bot address: choose the Telegram format for it.');
  if (out.format === 'telegram' && out.url) {
    // Only Telegram's own server: the token goes nowhere else.
    if (!telegramToken(out.url)) throw new BadRequest('That is not a Telegram bot token. It looks like 123456789:AAH… and comes from @BotFather.');
    if (!TELEGRAM_CHAT.test(out.chatId)) throw new BadRequest('Set the Telegram chat ID: a number such as 123456789 or -1001234567890, or a channel’s @name.');
  }
  // ntfy addresses are shown with their path, so a hidden webhook address can't just become one.
  const hidden = maskAlertUrl(current);
  const kept = v.url === undefined || (typeof v.url === 'string' && v.url.trim() === hidden);
  if (kept && out.format === 'ntfy' && current.format !== 'ntfy' && hidden !== current.url) {
    throw new BadRequest('Enter the whole address again to use it with ntfy.');
  }
  if (v.afterMinutes !== undefined) out.afterMinutes = int(v.afterMinutes, 'Alert delay (minutes)', 1, 120);
  if (v.summary !== undefined) {
    if (typeof v.summary !== 'boolean') throw new BadRequest('summary must be true or false');
    out.summary = v.summary;
  }
  return out;
}
