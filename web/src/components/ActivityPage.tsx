import type { Snapshot } from '../../../shared/types';

export function ActivityPage({ snap }: { snap: Snapshot }) {
  const entries = [...snap.log].reverse();
  return (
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
            <span class="t">{new Date(e.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' })}</span>
            <span class="m">
              {e.msg}
              {e.count && e.count > 1 ? <span class="badge" style={{ marginLeft: 8 }}>×{e.count}</span> : null}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}
