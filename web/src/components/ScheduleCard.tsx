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

  const sun = snap.sun;
  const noLocation = snap.settings.latitude == null || snap.settings.longitude == null;
  const zone = appZoneOf(snap);
  const mismatch = sched.mode === 'times' ? zoneMismatch(zone) : null;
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

        {sched.mode === 'sun' && (
          <>
            {noLocation ? (
              <div class="notice warn">
                <span>
                  Set your location first so the conductor can work out sunset and sunrise.{' '}
                  <a href="#settings" onClick={() => props.goto('settings')}>
                    Open Settings
                  </a>
                </span>
              </div>
            ) : null}
            <div class="row">
              <label class="field">
                Start (minutes from sunset)
                <IntInput min={-720} max={720} value={sched.startOffsetMin} onChange={(n) => set('startOffsetMin', n)} />
              </label>
              <label class="field">
                Stop (minutes from sunrise)
                <IntInput min={-720} max={720} value={sched.stopOffsetMin} onChange={(n) => set('stopOffsetMin', n)} />
              </label>
            </div>
            {sun && (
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
            <div class="muted small" style={{ alignSelf: 'flex-end', paddingBottom: 9 }}>
              Every day, {zone} time.
            </div>
          </div>
        )}
        {mismatch && (
          <div class="notice warn">
            {mismatch.text} <a href="#settings">Change the time zone in Settings</a>.
          </div>
        )}
        {sched.mode === 'always' && <div class="muted small">The show loops around the clock.</div>}
        {sched.mode === 'manual' && <div class="muted small">The show only runs when you press Start, until you press Stop.</div>}

        <div>
          <div class="field" style={{ marginBottom: 6 }}>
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
