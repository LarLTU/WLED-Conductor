import { useEffect, useRef, useState } from 'preact/hooks';
import { fmtCost, fmtEnergy, showWh } from '../../../shared/power';
import { controllerIssues, longBreaks, minutes, playedSec } from '../../../shared/report';
import type { EnergySettings, LogEntry, ShowNight, Snapshot } from '../../../shared/types';
import { get } from '../api';
import { fmtClock, fmtWhen, fmtStamp } from '../ui';

/** "8:15 PM to 8:40 PM (Paused by user)" */
const breakText = (b: ShowNight['breaks'][number]) => `${fmtClock(b.from)} to ${fmtClock(b.to)}${b.reason ? ` (${b.reason})` : ''}`;

/** When a night's show was paused or stopped for a while; many breaks fold away. */
function Breaks({ breaks }: { breaks: ShowNight['breaks'] }) {
  if (breaks.length <= 3) {
    return (
      <div class="muted small">
        {breaks.length === 1 ? 'Break' : 'Breaks'}: {breaks.map(breakText).join(', ')}
      </div>
    );
  }
  return (
    <details class="muted small">
      <summary>{breaks.length} breaks</summary>
      {breaks.map((b) => (
        <div key={b.from}>{breakText(b)}</div>
      ))}
    </details>
  );
}

/** "1.23 kWh · $0.19", with the per-controller split as a tooltip. */
function Energy({ wh, energy, title }: { wh: number; energy: EnergySettings | undefined; title?: string }) {
  const cost = fmtCost(wh, energy);
  return (
    <span class="muted" title={title}>
      {fmtEnergy(wh)}
      {cost ? ` · ${cost}` : ''}
    </span>
  );
}

const DAY = 86_400_000;

/** Energy over the recorded shows: last 7 days, last 30 days, and all of them (totals from the server, over every recorded show). */
function EnergyTotals({ totals, energy }: { totals: Snapshot['energy']; energy: EnergySettings | undefined }) {
  const rows: [string, number][] = [
    ['Last 7 days', totals.week],
    ['Last 30 days', totals.month],
  ];
  const oldest = totals.since ? Date.parse(totals.since) : Date.now();
  if (oldest < Date.now() - 30 * DAY) rows.push([`Since ${new Date(oldest).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`, totals.all]);
  return (
    <div class="row" style={{ padding: '12px 16px 0', gap: '24px', flexWrap: 'wrap' }}>
      {rows.map(([label, wh]) => (
        <div key={label}>
          <div class="faint small">{label}</div>
          <div style={{ fontWeight: 600 }}>
            {fmtEnergy(wh)}
            {fmtCost(wh, energy) ? <span class="muted"> · {fmtCost(wh, energy)}</span> : null}
          </div>
        </div>
      ))}
    </div>
  );
}

function ShowRow({ r, energy }: { r: ShowNight; energy: EnergySettings | undefined }) {
  const issues = controllerIssues(r);
  const breaks = longBreaks(r);
  const wh = showWh(r);
  const split = Object.values(r.controllers)
    .filter((c) => typeof c.wh === 'number')
    .map((c) => `${c.name}: ${fmtEnergy(c.wh!)}`)
    .join('\n');
  return (
    <div class="log-row">
      <span class="t">{fmtWhen(r.start)}</span>
      <span class="m">
        <b>{r.group}</b> until {r.end ? fmtClock(r.end) : 'now'} ({breaks.length ? 'played ' : ''}{minutes(playedSec(r))}){r.manual ? ', started by hand' : ''}
        {r.end === null && <span class="badge accent" style={{ marginLeft: '8px' }}>Running</span>}
        {r.endedBy && <span class="muted"> · {r.endedBy}</span>}
        {wh !== null && (
          <>
            {' · '}
            <Energy wh={wh} energy={energy} title={split} />
          </>
        )}
        {breaks.length > 0 && <Breaks breaks={breaks} />}
        <div class="small">
          {issues.length ? (
            <span class="badge warn">{issues.join(' · ')}</span>
          ) : r.end ? (
            <span class="badge ok">All controllers stayed in step</span>
          ) : (
            <span class="muted">No problems so far</span>
          )}
        </div>
      </span>
    </div>
  );
}

/**
 * The latest warnings and errors, oldest first. The snapshot's log only covers a few hours of a busy
 * show, so the older ones are fetched, again whenever there is a new problem or the connection is back.
 */
function useProblems(snap: Snapshot, on: boolean, connected: boolean) {
  const [fetched, setFetched] = useState<LogEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const asked = useRef(0);
  const answered = useRef(0);
  useEffect(() => {
    if (!on) return;
    const n = ++asked.current;
    setFailed(false);
    get<LogEntry[]>('/api/log/problems').then(
      (l) => {
        // Use every answer newer than the last one, also when another request has started since:
        // with problems coming in faster than the answers, there would never be a list otherwise.
        if (n < answered.current) return;
        answered.current = n;
        setFetched(l);
      },
      () => n === asked.current && setFailed(true),
    );
  }, [on, snap.lastProblem, attempt]);
  const retry = () => setAttempt((n) => n + 1);
  const was = useRef(connected);
  useEffect(() => {
    if (connected && !was.current) retry();
    was.current = connected;
  }, [connected]);

  const latest = fetched?.[fetched.length - 1]?.at ?? '';
  if (fetched && latest >= (snap.lastProblem ?? '')) return { problems: fetched, loading: false, failed: false, retry };
  // There are newer ones than were fetched: take what the snapshot's log covers from there.
  const from = snap.log[0]?.at ?? '';
  const older = (fetched ?? []).filter((e) => e.at < from);
  return { problems: [...older, ...snap.log.filter((e) => e.level !== 'info')], loading: !failed, failed, retry };
}

export function ActivityPage({ snap, connected }: { snap: Snapshot; connected: boolean }) {
  const [problemsOnly, setProblemsOnly] = useState(false);
  const { problems, loading, failed, retry } = useProblems(snap, problemsOnly, connected);
  const entries = [...(problemsOnly ? problems : snap.log)].reverse();
  const energy = snap.settings.energy;
  const hasEnergy = snap.energy.all > 0 || snap.history.some((r) => showWh(r) !== null);
  return (
    <div class="stack" style={{ gap: '18px' }}>
      {snap.history.length > 0 && (
        <div class="card flush">
          <div class="card-head" style={{ padding: '16px 16px 0' }}>
            <div>
              <h2>Recent shows</h2>
              <div class="muted small">
                When each show ran, and any controller that dropped out or had to be put back on the show.
                {hasEnergy ? " Energy is WLED's own estimate, so treat it as approximate." : ''}
              </div>
            </div>
          </div>
          {hasEnergy && <EnergyTotals totals={snap.energy} energy={energy} />}
          <div class="log">
            {snap.history.map((r) => (
              <ShowRow key={r.id} r={r} energy={energy} />
            ))}
          </div>
        </div>
      )}
      <div class="card flush">
        <div class="card-head" style={{ padding: '16px 16px 0' }}>
          <div>
            <h2>Activity</h2>
            <div class="muted small">
              {problemsOnly ? 'The latest warnings and errors, further back than the full list goes.' : "The latest scene changes, re-syncs and connection events. The same lines go to the server's log (docker logs)."}
            </div>
          </div>
          <div class="segmented" role="radiogroup" aria-label="Show in the list">
            <button type="button" role="radio" aria-checked={!problemsOnly} class={!problemsOnly ? 'on' : ''} onClick={() => setProblemsOnly(false)}>
              Everything
            </button>
            <button type="button" role="radio" aria-checked={problemsOnly} class={problemsOnly ? 'on' : ''} onClick={() => setProblemsOnly(true)}>
              Problems only
            </button>
          </div>
        </div>
        <div class="log">
          {problemsOnly && failed && (
            <div class="row" style={{ padding: '7px 14px' }}>
              Couldn't load the older problems.
              <button class="btn sm" onClick={retry}>
                Try again
              </button>
            </div>
          )}
          {entries.length === 0 && !(problemsOnly && failed) && (
            <div class="muted" style={{ padding: '7px 14px' }}>{!problemsOnly ? 'Nothing yet.' : loading ? 'Loading…' : 'No problems.'}</div>
          )}
          {entries.map((e, i) => (
            <div key={`${e.at}-${i}`} class={`log-row ${e.level}`}>
              <span class="t">{fmtStamp(e.at)}</span>
              <span class="m">
                {e.msg}
                {e.count && e.count > 1 ? <span class="badge" style={{ marginLeft: '8px' }}>×{e.count}</span> : null}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
