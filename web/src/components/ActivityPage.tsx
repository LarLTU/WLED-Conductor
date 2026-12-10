import { fmtCost, fmtEnergy, showWh } from '../../../shared/power';
import { controllerIssues, minutes } from '../../../shared/report';
import type { EnergySettings, ShowRecord, Snapshot } from '../../../shared/types';
import { fmtClock, fmtWhen, fmtStamp } from '../ui';

const duration = (r: ShowRecord) => minutes(((r.end ? Date.parse(r.end) : Date.now()) - Date.parse(r.start)) / 1000);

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

/** Energy over the recorded shows: last 7 days, last 30 days, and all of them. */
function EnergyTotals({ history, energy }: { history: ShowRecord[]; energy: EnergySettings | undefined }) {
  const now = Date.now();
  const sum = (since: number) => history.filter((r) => Date.parse(r.start) >= since).reduce((a, r) => a + (showWh(r) ?? 0), 0);
  const oldest = history.reduce((a, r) => Math.min(a, Date.parse(r.start)), now);
  const rows: [string, number][] = [
    ['Last 7 days', sum(now - 7 * DAY)],
    ['Last 30 days', sum(now - 30 * DAY)],
  ];
  if (oldest < now - 30 * DAY) rows.push([`Since ${new Date(oldest).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`, sum(0)]);
  return (
    <div class="row" style={{ padding: '12px 16px 0', gap: 24, flexWrap: 'wrap' }}>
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

function ShowRow({ r, energy }: { r: ShowRecord; energy: EnergySettings | undefined }) {
  const issues = controllerIssues(r);
  const wh = showWh(r);
  const split = Object.values(r.controllers)
    .filter((c) => typeof c.wh === 'number')
    .map((c) => `${c.name}: ${fmtEnergy(c.wh!)}`)
    .join('\n');
  return (
    <div class="log-row">
      <span class="t">{fmtWhen(r.start)}</span>
      <span class="m">
        <b>{r.group}</b> until {r.end ? fmtClock(r.end) : 'now'} ({duration(r)}){r.manual ? ', started by hand' : ''}
        {r.end === null && <span class="badge accent" style={{ marginLeft: 8 }}>Running</span>}
        {r.endedBy && <span class="muted"> · {r.endedBy}</span>}
        {wh !== null && (
          <>
            {' · '}
            <Energy wh={wh} energy={energy} title={split} />
          </>
        )}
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

export function ActivityPage({ snap }: { snap: Snapshot }) {
  const entries = [...snap.log].reverse();
  const energy = snap.settings.energy;
  const hasEnergy = snap.history.some((r) => showWh(r) !== null);
  return (
    <div class="stack" style={{ gap: 18 }}>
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
          {hasEnergy && <EnergyTotals history={snap.history} energy={energy} />}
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
            <div class="muted small">Scene changes, re-syncs and connection events. Kept across restarts. The same lines go to the server's log (docker logs).</div>
          </div>
        </div>
        <div class="log">
          {entries.length === 0 && <div class="log-row muted">Nothing yet.</div>}
          {entries.map((e, i) => (
            <div key={`${e.at}-${i}`} class={`log-row ${e.level}`}>
              <span class="t">{fmtStamp(e.at)}</span>
              <span class="m">
                {e.msg}
                {e.count && e.count > 1 ? <span class="badge" style={{ marginLeft: 8 }}>×{e.count}</span> : null}
              </span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
