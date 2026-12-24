import { useEffect, useState } from 'preact/hooks';
import type { Group, GroupRuntime, OffAction, Schedule, Snapshot } from '../../../shared/types';
import { patch } from '../api';
import type { PresetRow } from '../model';
import { appZoneOf, fmtClock, IntInput, offsetLabel, useAction, zoneMismatch } from '../ui';

const MODES: { id: Schedule['mode']; label: string }[] = [
  { id: 'sun', label: 'Sunset → sunrise' },
  { id: 'times', label: 'Set times' },
  { id: 'always', label: 'Always' },
  { id: 'manual', label: 'Manual' },
];

export function ScheduleCard(props: { group: Group; rt: GroupRuntime | undefined; snap: Snapshot; presets: Map<number, PresetRow>; goto: (t: string) => void }) {
  const { group, snap, presets } = props;
  const [sched, setSched] = useState<Schedule>(group.schedule);
  const [off, setOff] = useState<OffAction>(group.offAction);
  const [interval, setInterval_] = useState(group.checkInterval);
  const [dirty, setDirty] = useState(false);
  const { busy, run } = useAction();

  useEffect(() => {
    if (!dirty) {
      setSched(group.schedule);
      setOff(group.offAction);
      setInterval_(group.checkInterval);
    }
  }, [group.schedule, group.offAction, group.checkInterval]);

  const set = <K extends keyof Schedule>(k: K, v: Schedule[K]) => {
    setSched((s) => ({ ...s, [k]: v }));
    setDirty(true);
  };

  const offPresets = [...presets.values()].filter((p) => p.playlistOn.length === 0);

  return (
    <div class="card">
      <div class="card-head">
        <h2>Schedule</h2>
        {dirty && (
          <div class="row tight">
            <button
              class="btn ghost sm"
              onClick={() => {
                setSched(group.schedule);
                setOff(group.offAction);
                setInterval_(group.checkInterval);
                setDirty(false);
              }}
            >
              Discard
            </button>
            <button
              class="btn primary sm"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await patch(`/api/groups/${group.id}`, { schedule: sched, offAction: off, checkInterval: interval });
                  setDirty(false);
                }, 'Schedule saved')
              }
            >
              Save
            </button>
          </div>
        )}
      </div>
      <div class="stack">
        <div class="segmented" role="radiogroup" aria-label="Schedule type">
          {MODES.map((m) => (
            <button key={m.id} role="radio" aria-checked={sched.mode === m.id} class={sched.mode === m.id ? 'on' : ''} onClick={() => set('mode', m.id)}>
              {m.label}
            </button>
          ))}
        </div>

        <TimesEditor
          sched={sched}
          snap={snap}
          goto={props.goto}
          dates
          onChange={(p) => {
            setSched((x) => ({ ...x, ...p }));
            setDirty(true);
          }}
        />
        {sched.mode === 'always' && <div class="muted small">The show loops around the clock.</div>}
        {sched.mode === 'manual' && <div class="muted small">The show only runs when you press Start, until you press Stop.</div>}

        <div>
          <div class="field" style={{ marginBottom: '6px' }}>
            When the show ends
          </div>
          <div class="row">
            <div class="segmented">
              <button
                class={off.type === 'power-off' ? 'on' : ''}
                onClick={() => {
                  setOff({ type: 'power-off' });
                  setDirty(true);
                }}
              >
                Turn off
              </button>
              <button
                class={off.type === 'preset' ? 'on' : ''}
                onClick={() => {
                  setOff({ type: 'preset', presetId: off.type === 'preset' ? off.presetId : (offPresets.find((p) => /off/i.test(p.name))?.id ?? offPresets[0]?.id ?? 1) });
                  setDirty(true);
                }}
              >
                Run a preset
              </button>
            </div>
            {off.type === 'preset' && (
              <select
                aria-label="Preset to run when the show ends"
                value={off.presetId}
                onChange={(e) => {
                  setOff({ type: 'preset', presetId: Number((e.target as HTMLSelectElement).value) });
                  setDirty(true);
                }}
              >
                {!presets.has(off.presetId) && <option value={off.presetId}>{off.presetId} · (not found)</option>}
                {offPresets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.id} · {p.name}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>

        <label class="field">
          Re-sync a controller at most every
          <div class="row tight">
            <IntInput
              min={2}
              max={600}
              value={interval}
              onChange={(n) => {
                setInterval_(n);
                setDirty(true);
              }}
            />
            <span class="muted">seconds</span>
          </div>
        </label>
      </div>
    </div>
  );
}

/** Show times for 'sun' and 'times' schedules: offsets or clock times, weekdays and (optionally) dates. */
export function TimesEditor(props: { sched: Schedule; onChange: (p: Partial<Schedule>) => void; snap: Snapshot; goto?: (t: string) => void; dates?: boolean }) {
  const { sched, onChange, snap } = props;
  const set = <K extends keyof Schedule>(k: K, v: Schedule[K]) => onChange({ [k]: v } as Partial<Schedule>);
  const sun = snap.sun;
  const noLocation = snap.settings.latitude == null || snap.settings.longitude == null;
  const zone = appZoneOf(snap);
  // Set times, a set stop time and weekday/date filters all follow the app's clock.
  const usesClock = sched.mode === 'times' || (sched.mode === 'sun' && (sched.sunStop === 'time' || (sched.days ?? []).length < 7 || sched.dateFrom !== null));
  const mismatch = usesClock ? zoneMismatch(zone) : null;
  return (
    <>
    {sched.mode === 'sun' && (
      <>
        {noLocation ? (
          <div class="notice warn">
            <span>
              Set your location first so the conductor can work out sunset and sunrise.{' '}
              <a href="#settings" onClick={() => props.goto?.('settings')}>
                Open Settings
              </a>
            </span>
          </div>
        ) : null}
        <div class="row" style={{ alignItems: 'flex-start' }}>
          <label class="field">
            Start (minutes from sunset)
            <IntInput min={-720} max={720} value={sched.startOffsetMin} onChange={(n) => set('startOffsetMin', n)} />
          </label>
          <div class="field">
            Stop at
            <div class="segmented" role="radiogroup" aria-label="Stop at">
              <button type="button" role="radio" aria-checked={sched.sunStop === 'sunrise'} class={sched.sunStop === 'sunrise' ? 'on' : ''} onClick={() => set('sunStop', 'sunrise')}>
                Sunrise
              </button>
              <button type="button" role="radio" aria-checked={sched.sunStop === 'time'} class={sched.sunStop === 'time' ? 'on' : ''} onClick={() => set('sunStop', 'time')}>
                A set time
              </button>
            </div>
          </div>
          {sched.sunStop === 'time' ? (
            <label class="field">
              Stop time
              <input type="time" value={sched.stopTime} onInput={(e) => set('stopTime', (e.target as HTMLInputElement).value)} />
            </label>
          ) : (
            <label class="field">
              Stop (minutes from sunrise)
              <IntInput min={-720} max={720} value={sched.stopOffsetMin} onChange={(n) => set('stopOffsetMin', n)} />
            </label>
          )}
        </div>
        {sun && sched.sunStop === 'time' && (
          <div class="muted small">
            Sunset {fmtClock(sun.sunset)}
            {sched.startOffsetMin ? ` ${offsetLabel(sched.startOffsetMin)}` : ''} → show starts{' '}
            <b>{fmtClock(new Date(new Date(sun.sunset).getTime() + sched.startOffsetMin * 60000).toISOString())}</b> and ends at <b>{wallTime(sched.stopTime)}</b>{' '}
            ({zone} time). A stop time after noon is the same evening, and there's no show on nights when the show would start after it. A stop
            time before noon is the next morning.
          </div>
        )}
        {sun && sched.sunStop !== 'time' && (
          <div class="muted small">
            Sunset {fmtClock(sun.sunset)}
            {sched.startOffsetMin ? ` ${offsetLabel(sched.startOffsetMin)}` : ''} → show starts{' '}
            <b>{fmtClock(new Date(new Date(sun.sunset).getTime() + sched.startOffsetMin * 60000).toISOString())}</b>. Sunrise {fmtClock(sun.sunrise)}
            {sched.stopOffsetMin ? ` ${offsetLabel(sched.stopOffsetMin)}` : ''} → ends{' '}
            <b>{fmtClock(new Date(new Date(sun.sunrise).getTime() + sched.stopOffsetMin * 60000).toISOString())}</b>. Negative numbers mean earlier.
          </div>
        )}
      </>
    )}

    {sched.mode === 'times' && (
      <div class="row">
        <label class="field">
          Start
          <input type="time" value={sched.startTime} onInput={(e) => set('startTime', (e.target as HTMLInputElement).value)} />
        </label>
        <label class="field">
          Stop
          <input type="time" value={sched.stopTime} onInput={(e) => set('stopTime', (e.target as HTMLInputElement).value)} />
        </label>
        <div class="muted small" style={{ alignSelf: 'flex-end', paddingBottom: '9px' }}>
          {zone} time.
        </div>
      </div>
    )}
    {(sched.mode === 'sun' || sched.mode === 'times') && <DaysAndDates sched={sched} dates={props.dates} onChange={onChange} />}
    {mismatch && (
      <div class="notice warn">
        {mismatch.text} <a href="#settings">Change the time zone in Settings</a>.
      </div>
    )}
    </>
  );
}

/** "23:00" → "11:00 PM" in the browser's format (a clock time, not an instant). */
function wallTime(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  return new Date(Date.UTC(2000, 0, 1, h, m)).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: 'UTC' });
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const pad = (n: number) => String(n).padStart(2, '0');

/** Month and day pickers for a yearly "MM-DD" date. */
export function MonthDay(props: { label: string; value: string; onChange: (v: string) => void }) {
  const [mo, d] = props.value.split('-').map(Number);
  return (
    <div class="row tight" role="group" aria-label={props.label}>
      <select aria-label={`${props.label} month`} value={mo} onChange={(e) => {
        const m = Number((e.target as HTMLSelectElement).value);
        props.onChange(`${pad(m)}-${pad(Math.min(d, DAYS_IN_MONTH[m - 1]))}`);
      }}>
        {MONTHS.map((name, i) => (
          <option key={name} value={i + 1}>
            {name}
          </option>
        ))}
      </select>
      <select aria-label={`${props.label} day`} value={d} onChange={(e) => props.onChange(`${pad(mo)}-${pad(Number((e.target as HTMLSelectElement).value))}`)}>
        {Array.from({ length: DAYS_IN_MONTH[mo - 1] }, (_, i) => (
          <option key={i} value={i + 1}>
            {i + 1}
          </option>
        ))}
      </select>
    </div>
  );
}

/** Which weekdays and which part of the year the show runs. */
function DaysAndDates(props: { sched: Schedule; dates?: boolean; onChange: (p: Partial<Schedule>) => void }) {
  const { sched, onChange } = props;
  const days = sched.days ?? [0, 1, 2, 3, 4, 5, 6];
  const ranged = sched.dateFrom !== null && sched.dateTo !== null;
  const toggle = (d: number) => {
    const next = days.includes(d) ? days.filter((x) => x !== d) : [...days, d].sort();
    if (next.length) onChange({ days: next });
  };
  return (
    <>
      <div class="field">
        Days the show starts
        <div class="segmented" role="group" aria-label="Days the show starts">
          {DAY_NAMES.map((name, i) => (
            <button type="button" key={name} aria-pressed={days.includes(i)} class={days.includes(i) ? 'on' : ''} onClick={() => toggle(i)}>
              {name}
            </button>
          ))}
        </div>
      </div>
      {props.dates && (
        <div class="field">
          Dates
          <div class="row">
            <div class="segmented" role="radiogroup" aria-label="Dates">
              <button type="button" role="radio" aria-checked={!ranged} class={!ranged ? 'on' : ''} onClick={() => onChange({ dateFrom: null, dateTo: null })}>
                All year
              </button>
              <button type="button" role="radio" aria-checked={ranged} class={ranged ? 'on' : ''} onClick={() => !ranged && onChange({ dateFrom: '12-01', dateTo: '01-06' })}>
                Between
              </button>
            </div>
            {ranged && (
              <>
                <MonthDay label="From" value={sched.dateFrom!} onChange={(v) => onChange({ dateFrom: v })} />
                <span class="muted">to</span>
                <MonthDay label="To" value={sched.dateTo!} onChange={(v) => onChange({ dateTo: v })} />
              </>
            )}
          </div>
          {ranged && <div class="muted small">Every year. A show that starts on the last day runs to its normal end.</div>}
        </div>
      )}
    </>
  );
}
