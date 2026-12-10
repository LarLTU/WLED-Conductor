// Power and energy estimates from WLED's own current estimate (info.leds.pwr,
// in mA). WLED only reports it with its brightness limiter (ABL) on, and it is
// the current at the LED supply voltage, which WLED doesn't know, so each
// controller has a voltage setting (5 V unless set).

import type { ControllerInfo, EnergySettings, ShowRecord } from './types.js';

export const DEFAULT_VOLTS = 5;
export const VOLT_CHOICES = [5, 12, 24, 48];
export const DEFAULT_ENERGY: EnergySettings = { price: null, currency: 'USD' };

/** Estimated watts, or null when WLED doesn't report a current (brightness limiter off, or older firmware). */
export function watts(info: Pick<ControllerInfo, 'pwr'> | null | undefined, volts: number | undefined): number | null {
  const ma = info?.pwr;
  return typeof ma === 'number' && ma > 0 ? (ma * (volts || DEFAULT_VOLTS)) / 1000 : null;
}

/** The brightness limiter is holding the lights back: the estimate is at (nearly) the limit. */
export function atPowerLimit(info: Pick<ControllerInfo, 'pwr' | 'maxpwr'> | null | undefined): boolean {
  const max = info?.maxpwr ?? 0;
  return max > 0 && (info?.pwr ?? 0) >= max * 0.95;
}

/** A show's energy in Wh, over the controllers that reported power; null if none did. */
export function showWh(rec: ShowRecord): number | null {
  let total: number | null = null;
  for (const c of Object.values(rec.controllers)) if (typeof c.wh === 'number') total = (total ?? 0) + c.wh;
  return total;
}

/** 840 → "840 Wh", 1234 → "1.23 kWh". */
export function fmtEnergy(wh: number): string {
  return wh < 1000 ? `${Math.round(wh)} Wh` : `${(wh / 1000).toFixed(2)} kWh`;
}

/** What the energy costs at the price per kWh, e.g. "$0.19"; null without a price. */
export function fmtCost(wh: number, e: EnergySettings | undefined, locale?: string): string | null {
  if (!e || e.price === null) return null;
  const cost = (wh / 1000) * e.price;
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency: e.currency, maximumFractionDigits: cost < 10 ? 2 : 0 }).format(cost);
  } catch {
    return `${cost.toFixed(2)} ${e.currency}`;
  }
}

export interface EnergyTotals {
  /** Watt-hours over the shows that started in the last 7 and 30 days, and over every recorded show. */
  week: number;
  month: number;
  all: number;
  /** Start of the oldest recorded show (ISO), or null when there are none. */
  since: string | null;
}

/** Energy over recorded shows, by when each started. */
export function energyTotals(history: ShowRecord[], now = Date.now()): EnergyTotals {
  const DAY = 86_400_000;
  const out: EnergyTotals = { week: 0, month: 0, all: 0, since: null };
  for (const r of history) {
    const t = Date.parse(r.start);
    const wh = showWh(r) ?? 0;
    out.all += wh;
    if (t >= now - 30 * DAY) out.month += wh;
    if (t >= now - 7 * DAY) out.week += wh;
    if (!out.since || t < Date.parse(out.since)) out.since = r.start;
  }
  return out;
}

/** "1.23 kWh (about $0.19)" or "1.23 kWh". */
export function fmtEnergyCost(wh: number, e: EnergySettings | undefined, locale?: string): string {
  const cost = fmtCost(wh, e, locale);
  return cost ? `${fmtEnergy(wh)} (about ${cost})` : fmtEnergy(wh);
}
