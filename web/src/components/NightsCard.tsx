import { useEffect, useState } from 'preact/hooks';
import type { Group, NightException, Snapshot, UpcomingNight } from '../../../shared/types';
import { wallClock } from '../../../shared/tz';
import { get, post, useNow } from '../api';
import { appZoneOf, Collapse, Dialog, fmtClock, useAction, useUnsavedFields } from '../ui';

const REASON: Record<NonNullable<UpcomingNight['reason']>, string> = {
  skipped: 'Skipped',
  weekday: 'Not a show day',
  dates: 'Outside the show dates',
  none: 'No show with these times',
  times: 'No show: with these times it would stop before it starts, or run over a day',
  joined: '',
};

/** "YYYY-MM-DD" of an instant in a time zone. */
export function dateIn(ms: number, tz: string): string {
  const w = wallClock(ms, tz);
  return `${w.y}-${String(w.mo + 1).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
}

/** "Today", "Tomorrow" or "Fri, Dec 12" for a "YYYY-MM-DD" date. */
export function fmtDay(date: string, today: string): string {
  const days = Math.round((Date.parse(`${date}T12:00:00Z`) - Date.parse(`${today}T12:00:00Z`)) / 86_400_000);
  if (days === 0) return 'Today';
  if (days === 1) return 'Tomorrow';
  return new Date(`${date}T12:00:00Z`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', year: days > 300 ? 'numeric' : undefined, timeZone: 'UTC' });
}

/** "tonight", "tomorrow" or "on Fri, Dec 12", to follow "No show". */
export function dayPhrase(date: string, today: string): string {
  const d = fmtDay(date, today);
  return d === 'Today' ? 'tonight' : d === 'Tomorrow' ? 'tomorrow' : `on ${d}`;
}

/** Set (or with null, remove) one date's one-off change; the other dates are left alone. */
export const setNight = (groupId: string, date: string, e: NightException | null) => post(`/api/groups/${groupId}/actions`, { action: 'set-night', date, night: e });

/** The next 14 nights of a scheduled show, with one-off changes: skip a night, add one, or change its times. */
export function NightsCard(props: { group: Group; snap: Snapshot }) {
  const { group, snap } = props;
  const zone = appZoneOf(snap);
  const now = useNow(60_000);
  const today = dateIn(now, zone);
  const [nights, setNights] = useState<UpcomingNight[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [editing, setEditing] = useState<{ date: string; fixed: boolean } | null>(null);
  const { busy, run } = useAction();
  const s = snap.settings;
  // Re-read when anything that moves the shows changes, and when the date does.
  const deps = JSON.stringify([group.schedule, group.seasons.map((x) => [x.dateFrom, x.dateTo, x.schedule, x.steps.length, x.name]), group.exceptions, s.latitude, s.longitude, s.timezone, today]);
  useEffect(() => {
    let live = true;
    setFailed(null);
    get<{ nights: UpcomingNight[] }>(`/api/groups/${group.id}/upcoming`)
      .then((r) => live && setNights(r.nights))
      .catch((e: Error) => live && setFailed(e.message || "Couldn't load the next nights"));
    return () => {
      live = false;
    };
  }, [group.id, deps, attempt]);

  const save = (date: string, e: NightException | null, ok: string) => run(() => setNight(group.id, date, e), ok);
  const shown = new Set(nights?.map((n) => n.date));
  const later = (group.exceptions ?? []).filter((e) => e.date >= today && !shown.has(e.date));
  const count = (group.exceptions ?? []).filter((e) => e.date >= today).length;

  return (
    <Collapse title="Next 14 nights" right={count > 0 ? <span class="badge accent">{count} one-off date{count === 1 ? '' : 's'}</span> : undefined}>
      <div class="stack">
        <div class="muted small">When each show starts and stops, and which steps play. Skip a night, add one, or give one night other times; the schedule itself stays as it is.</div>
        {failed && !nights ? (
          <div class="row">
            <span class="muted small">{failed}</span>
            <button class="btn sm" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
          </div>
        ) : !nights ? (
          <div class="muted small">Loading…</div>
        ) : (
          <div class="list">
            {nights.map((n) => {
              const e = n.exception;
              return (
                <div class="list-item" key={n.date}>
                  <div class="grow" style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>
                      {fmtDay(n.date, today)}{' '}
                      {e && !e.off && <span class="badge accent">{e.start || e.stop ? 'Changed' : 'Extra night'}</span>}
                      {n.stepsSeason && <span class="badge">{n.stepsSeason}</span>}
                    </div>
                    <div class={`small ${n.start ? '' : 'muted'}`}>
                      {n.start
                        ? dateIn(Date.parse(n.start), zone) !== n.date
                          ? `Late start: ${fmtClock(n.start)} → ${fmtClock(n.end)} the next morning`
                          : `${fmtClock(n.start)} → ${fmtClock(n.end)}${n.end && dateIn(Date.parse(n.end), zone) !== n.date ? ' (next day)' : ''}`
                        : REASON[n.reason ?? 'none']}
                      {n.reason === 'joined' && <span class="muted"> · runs on from the night before</span>}
                      {n.timesSeason && n.start && !e ? <span class="muted"> · {n.timesSeason} times</span> : null}
                    </div>
                  </div>
                  {e ? (
                    <>
                      {!e.off && (
                        <button class="btn sm ghost" disabled={busy} onClick={() => setEditing({ date: n.date, fixed: true })}>
                          Change…
                        </button>
                      )}
                      <button class="btn sm" disabled={busy} onClick={() => save(n.date, null, e.off ? 'The show is back on' : 'Back to the usual times')}>
                        Undo
                      </button>
                    </>
                  ) : n.start ? (
                    <>
                      <button class="btn sm ghost" disabled={busy} onClick={() => setEditing({ date: n.date, fixed: true })}>
                        Change…
                      </button>
                      <button class="btn sm" disabled={busy} onClick={() => save(n.date, { date: n.date, off: true }, `No show ${dayPhrase(n.date, today)}`)}>
                        Skip
                      </button>
                    </>
                  ) : (
                    <button class="btn sm" disabled={busy} onClick={() => setEditing({ date: n.date, fixed: true })}>
                      Add a show…
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
        {later.length > 0 && (
          <div class="stack tight">
            <div class="field">Later one-off dates</div>
            <div class="list">
              {later.map((e) => (
                <div class="list-item" key={e.date}>
                  <div class="grow">
                    <div style={{ fontWeight: 600 }}>{fmtDay(e.date, today)}</div>
                    <div class="muted small">{describe(e)}</div>
                  </div>
                  {!e.off && (
                    <button class="btn sm ghost" disabled={busy} onClick={() => setEditing({ date: e.date, fixed: true })}>
                      Change…
                    </button>
                  )}
                  <button class="btn sm" disabled={busy} onClick={() => save(e.date, null, 'One-off date removed')}>
                    Remove
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
        <div>
          <button class="btn sm" onClick={() => setEditing({ date: today, fixed: false })}>
            + Add a one-off date
          </button>
        </div>
      </div>
      {editing && <NightDialog group={group} date={editing.date} fixed={editing.fixed} today={today} onClose={() => setEditing(null)} />}
    </Collapse>
  );
}

const describe = (e: NightException) =>
  e.off ? 'No show' : e.start && e.stop ? `Show ${e.start} → ${e.stop}` : e.start ? `Show from ${e.start}, usual stop` : e.stop ? `Show until ${e.stop}, usual start` : 'Show at the usual times';

/** Add or change the one-off change for a date. */
function NightDialog(props: { group: Group; date: string; fixed: boolean; today: string; onClose: () => void }) {
  const { group } = props;
  // A new date starts empty; changing one starts from what it has.
  const had = props.fixed ? group.exceptions?.find((e) => e.date === props.date) : undefined;
  const [date, setDate] = useState(props.date);
  const [off, setOff] = useState(!!had?.off && !props.fixed);
  const [start, setStart] = useState(had?.start ?? '');
  const [stop, setStop] = useState(had?.stop ?? '');
  const unsaved = useUnsavedFields([date, off, start, stop], 'the one-off date');
  const { busy, run } = useAction();
  const submit = async (ev: Event) => {
    ev.preventDefault();
    const e: NightException = off ? { date, off: true } : { date, ...(start ? { start } : {}), ...(stop ? { stop } : {}) };
    // A date picked in the dialog replaces whatever that date had.
    const ok = await run(() => setNight(group.id, date, e), 'One-off date saved');
    if (ok) props.onClose();
  };
  return (
    <Dialog title={props.fixed ? fmtDay(props.date, props.today) : 'Add a one-off date'} onClose={props.onClose} unsaved={unsaved} busy={busy}>
      <form class="stack" onSubmit={submit}>
        {!props.fixed && (
          <>
            <label class="field">
              Date the show starts
              <input type="date" required min={props.today} value={date} onInput={(e) => setDate((e.target as HTMLInputElement).value)} />
            </label>
            <div class="segmented" role="radiogroup" aria-label="That night">
              <button type="button" role="radio" aria-checked={off} class={off ? 'on' : ''} onClick={() => setOff(true)}>
                No show
              </button>
              <button type="button" role="radio" aria-checked={!off} class={!off ? 'on' : ''} onClick={() => setOff(false)}>
                A show
              </button>
            </div>
          </>
        )}
        {!off && (
          <>
            <div class="row">
              <label class="field">
                Start
                <input type="time" value={start} onInput={(e) => setStart((e.target as HTMLInputElement).value)} />
              </label>
              <label class="field">
                Stop
                <input type="time" value={stop} onInput={(e) => setStop((e.target as HTMLInputElement).value)} />
              </label>
            </div>
            <div class="muted small">
              Leave a time empty to use the usual one (sunset, say). A stop time before the start is the next morning. For an evening show, a start
              between midnight and 6:00 (1:00, say) is a late start that night. The show runs that night even if the schedule's days or dates
              would skip it.
            </div>
          </>
        )}
        <div class="row between">
          <span />
          <button class="btn primary" disabled={busy || !date}>
            Save
          </button>
        </div>
      </form>
    </Dialog>
  );
}
