import { useLayoutEffect, useState } from 'preact/hooks';
import { curfewEnd } from '../../../shared/curfew';
import type { Group, GroupRuntime, OffAction, Schedule, Snapshot } from '../../../shared/types';
import { patch } from '../api';
import type { PresetRow } from '../model';
import { appZoneOf, fmtClock, IntInput, useAction, useEdited, useUnsaved, zoneMismatch } from '../ui';

const MODES: { id: Schedule['mode']; label: string }[] = [
  { id: 'sun', label: 'Sunset → sunrise' },
  { id: 'times', label: 'Set times' },
  { id: 'always', label: 'Always' },
  { id: 'manual', label: 'Manual' },
];

export function ScheduleCard(props: { group: Group; rt: GroupRuntime | undefined; snap: Snapshot; presets: Map<number, PresetRow> }) {
  const { group, snap, presets } = props;
  const [sched, setSched] = useState<Schedule>(group.schedule);
  const [off, setOff] = useState<OffAction>(group.offAction);
  const [interval, setInterval_] = useState(group.checkInterval);
  const [dirty, setDirty, saveDraft] = useEdited([sched, off, interval], [group.schedule, group.offAction, group.checkInterval]);
  useUnsaved(dirty, 'the schedule');
  const { busy, run } = useAction();

  // Before the paint: an edit made right after a live update must not be overwritten by it.
  useLayoutEffect(() => {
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
                run(() => saveDraft(() => patch(`/api/groups/${group.id}`, { schedule: sched, offAction: off, checkInterval: interval })), 'Schedule saved')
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

        <details class="advanced">
          <summary>Advanced</summary>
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
          <div class="muted small">A controller that restarted or was changed by hand is put back on the show. This is the shortest time between two tries.</div>
        </details>
      </div>
    </div>
  );
}

/** A time before or after sunset or sunrise: "15 minutes before sunset". Stored as minutes, negative = before. */
function OffsetInput(props: { label: string; event: 'sunset' | 'sunrise'; value: number; onChange: (n: number) => void }) {
  const { label, event, value, onChange } = props;
  const when = value === 0 ? 'at' : value < 0 ? 'before' : 'after';
  const mins = Math.abs(value);
  const signed = (w: string, n: number) => (w === 'at' || n === 0 ? 0 : w === 'before' ? -n : n);
  return (
    <div class="row tight" role="group" aria-label={`${label} time`}>
      {/* 0 means "at", and a typed "-15" means 15 before. */}
      {when !== 'at' && <IntInput min={-720} max={720} value={mins} label={`${label}: minutes ${when} ${event}`} onChange={(n) => onChange(n < 0 ? n : signed(when, n))} />}
      <select aria-label={`${label}: at, before or after ${event}`} value={when} onChange={(e) => onChange(signed((e.target as HTMLSelectElement).value, mins || 15))}>
        <option value="at">At {event}</option>
        <option value="before">{when === 'at' ? 'Before' : `${mins === 1 ? 'minute' : 'minutes'} before`} {event}</option>
        <option value="after">{when === 'at' ? 'After' : `${mins === 1 ? 'minute' : 'minutes'} after`} {event}</option>
      </select>
    </div>
  );
}

/** Show times for 'sun' and 'times' schedules: offsets or clock times, weekdays and (optionally) dates. */
export function TimesEditor(props: { sched: Schedule; onChange: (p: Partial<Schedule>) => void; snap: Snapshot; dates?: boolean }) {
  const { sched, onChange, snap } = props;
  const set = <K extends keyof Schedule>(k: K, v: Schedule[K]) => onChange({ [k]: v } as Partial<Schedule>);
  const sun = snap.sun;
  const sunStart = sun && new Date(Date.parse(sun.sunset) + sched.startOffsetMin * 60_000);
  const [stopH, stopMin] = sched.stopTime.split(':').map(Number);
  // An unfinished stop time has nothing to compare yet.
  const runsTonight = !sunStart || !Number.isFinite(stopH) || !Number.isFinite(stopMin) || curfewEnd(sunStart, [stopH, stopMin], appZoneOf(snap)) !== null;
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
              <a href="#settings">Open Settings</a>
            </span>
          </div>
        ) : null}
        <div class="row" style={{ alignItems: 'flex-start' }}>
          <div class="field">
            Start
            <OffsetInput label="Start" event="sunset" value={sched.startOffsetMin} onChange={(n) => set('startOffsetMin', n)} />
          </div>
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
            {sched.sunStop === 'time' ? (
              <input type="time" aria-label="Stop time" value={sched.stopTime} onInput={(e) => set('stopTime', (e.target as HTMLInputElement).value)} />
            ) : (
              <OffsetInput label="Stop" event="sunrise" value={sched.stopOffsetMin} onChange={(n) => set('stopOffsetMin', n)} />
            )}
          </div>
        </div>
        {sun && sched.sunStop === 'time' && (
          <div class="muted small">
            {runsTonight ? (
              <>
                Sunset is at {fmtClock(sun.sunset)}, so the show runs from <b>{fmtClock(sunStart!.toISOString())}</b> to <b>{wallTime(sched.stopTime)}</b> ({zone} time).
              </>
            ) : (
              <>
                Sunset is at {fmtClock(sun.sunset)}, so the show would start at <b>{fmtClock(sunStart!.toISOString())}</b>, too late to stop at{' '}
                <b>{wallTime(sched.stopTime)}</b> ({zone} time): there is <b>no show</b> on a night like this.
              </>
            )}{' '}
            A stop time before noon is the next morning. One after noon is the same evening, and nights when the show would start later than that
            are skipped.
          </div>
        )}
        {sun && sched.sunStop !== 'time' && (
          <div class="muted small">
            Sunset is at {fmtClock(sun.sunset)} and sunrise at {fmtClock(sun.sunrise)}, so the show runs from{' '}
            <b>{fmtClock(sunStart!.toISOString())}</b> to{' '}
            <b>{fmtClock(new Date(new Date(sun.sunrise).getTime() + sched.stopOffsetMin * 60000).toISOString())}</b>.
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
