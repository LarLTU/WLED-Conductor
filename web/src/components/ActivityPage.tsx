import type { ShowRecord, Snapshot } from '../../../shared/types';
import { fmtClock, fmtWhen, fmtStamp } from '../ui';

/** Rounds to whole minutes first, so never "1 h 60 min". */
function mins(sec: number): string {
  const total = Math.max(0, Math.round(sec / 60));
  const h = Math.floor(total / 60);
  return h ? `${h} h ${total % 60} min` : `${total} min`;
}

const duration = (r: ShowRecord) => mins(((r.end ? Date.parse(r.end) : Date.now()) - Date.parse(r.start)) / 1000);

function ShowRow({ r }: { r: ShowRecord }) {
  const issues = Object.values(r.controllers)
    .map((c) => {
      const parts: string[] = [];
      if (c.offlineSec >= 60) parts.push(`offline ${mins(c.offlineSec)}`);
      if (c.resyncs) parts.push(`${c.resyncs} re-sync${c.resyncs === 1 ? '' : 's'}`);
      return parts.length ? `${c.name}: ${parts.join(', ')}` : null;
    })
    .filter(Boolean);
  return (
    <div class="log-row">
      <span class="t">{fmtWhen(r.start)}</span>
      <span class="m">
        <b>{r.group}</b> until {r.end ? fmtClock(r.end) : 'now'} ({duration(r)}){r.manual ? ', started by hand' : ''}
        {r.end === null && <span class="badge accent" style={{ marginLeft: 8 }}>Running</span>}
        {r.endedBy && <span class="muted"> · {r.endedBy}</span>}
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
  return (
    <div class="stack" style={{ gap: 18 }}>
      {snap.history.length > 0 && (
        <div class="card flush">
          <div class="card-head" style={{ padding: '16px 16px 0' }}>
            <div>
              <h2>Recent shows</h2>
              <div class="muted small">When each show ran, and any controller that dropped out or had to be put back on the show.</div>
            </div>
          </div>
          <div class="log">
            {snap.history.map((r) => (
              <ShowRow key={r.id} r={r} />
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
