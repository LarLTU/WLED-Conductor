import { useState } from 'preact/hooks';
import type { HealthHour } from '../../../shared/types';

const HOURS = 7 * 24;
/** The dashed guide: below this the conductor calls the signal weak. */
const LOW_LINE = 30;
const HOUR = 3_600_000;

/** "Tue 9 PM" for an hour, in the app's time zone (set on the page). */
const hourLabel = (iso: string, timeZone?: string) => new Date(iso).toLocaleString([], { weekday: 'short', hour: 'numeric', timeZone });

/** One hour's figures as a line of text. */
const describe = (h: HealthHour, timeZone?: string) =>
  [
    hourLabel(h.t, timeZone),
    h.online !== null && h.online < 1 && h.online > 0 ? `online ${Math.round(h.online * 100)}%` : null,
    h.signal !== null ? `Wi-Fi ${h.signal}%${h.signalMin !== null && h.signalMin < h.signal ? ` (low ${h.signalMin}%)` : ''}` : h.online === 0 ? 'offline' : null,
    h.fps !== null ? `${h.fps} fps` : null,
    h.watts !== null ? `${h.watts} W` : null,
    h.restarts ? `restarted ${h.restarts === 1 ? 'once' : `${h.restarts} times`}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

/**
 * A controller's last 7 days: Wi-Fi signal as a line (gaps while offline),
 * restarts as marks, and a line of totals. Point at, tap or arrow-key through
 * the hours to read each one's figures in place of the totals.
 */
export function HealthTrend({ hours: all, timeZone, now = Date.now() }: { hours: HealthHour[] | undefined; timeZone?: string; now?: number }) {
  const [sel, setSel] = useState<number | null>(null);
  const start = Math.floor(now / HOUR) * HOUR - (HOURS - 1) * HOUR;
  // Only the hours on the chart (the figures are fetched every few minutes, the hour moves on sooner).
  const hours = all?.filter((h) => Date.parse(h.t) >= start && Date.parse(h.t) < start + HOURS * HOUR);
  if (!hours || hours.length < 2) return <div class="faint small">Wi-Fi and restarts over the last 7 days show here after the first couple of hours.</div>;
  const x = (iso: string) => (Date.parse(iso) - start) / HOUR + 0.5;
  const y = (sig: number) => 2 + (1 - Math.min(100, Math.max(0, sig)) / 100) * 26;
  // The line breaks where an hour has no signal reading (offline, or not recorded yet).
  const runs: string[] = [];
  let run: string[] = [];
  let prev = -2;
  for (const h of hours) {
    const i = Math.round(x(h.t) - 0.5);
    if (h.signal === null || i !== prev + 1) {
      if (run.length) runs.push(run.join(' '));
      run = [];
    }
    if (h.signal !== null) run.push(`${x(h.t).toFixed(1)},${y(h.signal).toFixed(1)}`);
    prev = i;
  }
  if (run.length) runs.push(run.join(' '));

  const withSig = hours.filter((h) => h.signal !== null);
  const avg = withSig.length ? Math.round(withSig.reduce((a, h) => a + h.signal!, 0) / withSig.length) : null;
  const low = withSig.reduce<number | null>((a, h) => (h.signalMin === null ? a : a === null ? h.signalMin : Math.min(a, h.signalMin)), null);
  const known = hours.filter((h) => h.online !== null);
  const online = known.length ? Math.round((known.reduce((a, h) => a + h.online!, 0) / known.length) * 1000) / 10 : null;
  const restarts = hours.reduce((a, h) => a + h.restarts, 0);
  const withFps = hours.filter((h) => h.fps !== null);
  const fps = withFps.length ? Math.round(withFps.reduce((a, h) => a + h.fps!, 0) / withFps.length) : null;
  const picked = sel !== null ? hours[Math.min(sel, hours.length - 1)] : null;
  // Wired (Ethernet) controllers have no Wi-Fi reading: the chart shows only when it was online and restarted.
  const wifi = withSig.length > 0;
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

  /** The recorded hour nearest a point on the chart. */
  const pick = (ev: PointerEvent) => {
    const r = (ev.currentTarget as SVGElement).getBoundingClientRect();
    const at = start + ((ev.clientX - r.left) / r.width) * HOURS * HOUR;
    let best = 0;
    hours.forEach((h, i) => {
      if (Math.abs(Date.parse(h.t) + HOUR / 2 - at) < Math.abs(Date.parse(hours[best].t) + HOUR / 2 - at)) best = i;
    });
    setSel(best);
  };
  const keys = (ev: KeyboardEvent) => {
    const last = hours.length - 1;
    if (ev.key === 'ArrowLeft') setSel((s) => Math.max(0, (s ?? last + 1) - 1));
    else if (ev.key === 'ArrowRight') setSel((s) => (s === null ? last : Math.min(last, s + 1)));
    else if (ev.key === 'Home') setSel(0);
    else if (ev.key === 'End') setSel(last);
    else if (ev.key === 'Escape') setSel(null);
    else return;
    ev.preventDefault();
  };

  return (
    <div class="trend">
      <div class="row between">
        <span class="faint small">{wifi ? 'Wi-Fi signal, last 7 days' : 'Restarts, last 7 days (no Wi-Fi reading)'}</span>
        {restarts > 0 && (
          <span class="faint small">
            <span class="trend-key" /> restart
          </span>
        )}
      </div>
      <div class="trend-plot">
        <svg
          viewBox={`0 0 ${HOURS} 30`}
          preserveAspectRatio="none"
          role="img"
          tabIndex={0}
          aria-label={`${wifi ? 'Wi-Fi signal' : 'Restarts'} over the last 7 days${avg !== null ? `, about ${avg}% on average` : ''}${restarts ? `, ${plural(restarts, 'restart')}` : ''}. Use the arrow keys to read each hour.`}
          onPointerMove={pick}
          onPointerDown={pick}
          onPointerLeave={(ev) => ev.pointerType === 'mouse' && setSel(null)}
          onKeyDown={keys}
          onBlur={() => setSel(null)}
        >
          {wifi && <line class="trend-grid" x1="0" x2={HOURS} y1={y(LOW_LINE)} y2={y(LOW_LINE)} vector-effect="non-scaling-stroke" />}
          {picked && <rect class="trend-sel" x={x(picked.t) - 0.5} y="0" width="1" height="30" />}
          {hours
            .filter((h) => h.restarts > 0)
            .map((h) => (
              <line key={`r${h.t}`} class="trend-restart" x1={x(h.t)} x2={x(h.t)} y1="0" y2="30" vector-effect="non-scaling-stroke" />
            ))}
          {runs.map((pts, i) =>
            pts.includes(' ') ? (
              <polyline key={i} class="trend-line" points={pts} vector-effect="non-scaling-stroke" />
            ) : (
              // A single hour between gaps: a short dash so it still shows.
              <line key={i} class="trend-line" x1={Number(pts.split(',')[0]) - 0.5} x2={Number(pts.split(',')[0]) + 0.5} y1={pts.split(',')[1]} y2={pts.split(',')[1]} vector-effect="non-scaling-stroke" />
            ),
          )}
        </svg>
        {wifi && (
          <>
            <span class="trend-label" style={{ top: 0 }} aria-hidden="true">
              100%
            </span>
            <span class="trend-label" style={{ top: `${(y(LOW_LINE) / 30) * 100}%` }} aria-hidden="true">
              weak {LOW_LINE}%
            </span>
          </>
        )}
      </div>
      <div class="row between faint small" aria-hidden="true">
        <span>{new Date(start).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', timeZone })}</span>
        <span>now</span>
      </div>
      <div class="muted small" aria-live="polite">
        {picked
          ? describe(picked, timeZone)
          : [
              avg !== null ? `Wi-Fi ${avg}% average${low !== null && low < avg ? `, low ${low}%` : ''}` : null,
              online !== null ? `online ${online}%` : null,
              `${restarts === 0 ? 'no' : restarts} restart${restarts === 1 ? '' : 's'}`,
              fps !== null ? `${fps} fps` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
      </div>
    </div>
  );
}
