import type { Group } from '../../../shared/types';
import { patch } from '../api';
import { Slider, Switch, useAction } from '../ui';

export function BrightnessCard({ group }: { group: Group }) {
  const { busy, run } = useAction();
  const on = group.brightness != null;
  const set = (brightness: number | null) => run(() => patch(`/api/groups/${group.id}`, { brightness }));
  return (
    <div class="card">
      <div class="card-head" style={{ marginBottom: on ? '10px' : '4px' }}>
        <h2>Master brightness</h2>
        <Switch checked={on} disabled={busy} onChange={(v) => set(v ? 180 : null)} />
      </div>
      {on ? (
        <div class="slider-row">
          <span class="muted">Brightness</span>
          <Slider label="Master brightness" value={group.brightness!} min={1} max={255} onCommit={(v) => set(v)} />
          <span class="v">{Math.round((group.brightness! / 255) * 100)}%</span>
        </div>
      ) : (
        <div class="muted small">Off: each preset uses its own brightness. Turn this on to dim or brighten every controller at once, on top of every preset.</div>
      )}
    </div>
  );
}
