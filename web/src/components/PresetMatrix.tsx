import { Icon } from '../icons';
import type { Group, Snapshot } from '../../../shared/types';
import { post } from '../api';
import { controllerName, type PresetRow } from '../model';
import { Collapse, useAction } from '../ui';

/** Which preset numbers exist on which controller: spot gaps before showtime. */
export function PresetMatrix({ group, snap, presets }: { group: Group; snap: Snapshot; presets: Map<number, PresetRow> }) {
  const { busy, run } = useAction();
  const used = new Set(group.steps.map((s) => s.presetId));
  if (group.offAction.type === 'preset') used.add(group.offAction.presetId);
  const problems = [...presets.values()].filter((p) => used.has(p.id) && p.missingOn.length > 0).length + [...used].filter((id) => !presets.has(id)).length;

  return (
    <Collapse
      title="Presets on each controller"
      right={problems > 0 ? <span class="badge bad">{problems} missing</span> : presets.size > 0 ? <span class="badge ok">all set</span> : null}
    >
      {group.controllerIds.length === 0 ? (
        <div class="muted">Add controllers to this group to compare their presets.</div>
      ) : (
        <>
          <div class="table-wrap">
            <table class="matrix">
              <thead>
                <tr>
                  <th>#</th>
                  {group.controllerIds.map((cid) => (
                    <th key={cid}>{controllerName(snap, cid)}</th>
                  ))}
                  <th>In show</th>
                </tr>
              </thead>
              <tbody>
                {[...presets.values()].map((p) => (
                  <tr key={p.id} class={used.has(p.id) ? 'used' : ''}>
                    <td class="mono">{p.id}</td>
                    {group.controllerIds.map((cid) => {
                      const name = p.byController[cid];
                      return (
                        <td key={cid} class={name ? '' : 'missing'}>
                          {name ?? 'missing'}
                          {name && p.playlistOn.includes(cid) ? <span class="badge" style={{ marginLeft: 6 }}>playlist</span> : null}
                        </td>
                      );
                    })}
                    <td>{used.has(p.id) ? <Icon name="check" /> : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div class="row" style={{ marginTop: 12 }}>
            <span class="muted small grow">The same number can look different on each controller. That's how the tree and the roofline each get their own version of a scene.</span>
            <button
              class="btn sm"
              disabled={busy}
              onClick={() => run(() => Promise.all(group.controllerIds.map((cid) => post(`/api/controllers/${cid}/refresh-presets`))), 'Presets reloaded')}
            >
              Reload presets
            </button>
          </div>
        </>
      )}
    </Collapse>
  );
}
