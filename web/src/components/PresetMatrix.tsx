import { useState } from 'preact/hooks';
import { Icon } from '../icons';
import { mapPreset } from '../../../shared/presets';
import type { Group, PresetMapping, Snapshot } from '../../../shared/types';
import { patch, post } from '../api';
import { controllerName, type PresetRow } from '../model';
import { Collapse, IntInput, useAction } from '../ui';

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
                    <th key={cid}>
                      {controllerName(snap, cid)}
                      {group.presetMap[cid]?.offset ? <span class="badge" style={{ marginLeft: 6 }}>N{group.presetMap[cid].offset > 0 ? '+' : ''}{group.presetMap[cid].offset}</span> : null}
                    </th>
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
                          {name ?? (cid in group.presetMap ? `missing (#${mapPreset(group.presetMap, cid, p.id)})` : 'missing')}
                          {name && p.mappedTo[cid] ? <span class="faint small"> #{p.mappedTo[cid]}</span> : null}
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
            <span class="muted small grow">
              The same number can look different on each controller. That's how the tree and the roofline each get their own version of a scene. If a
              controller's presets are numbered differently, set its numbering.
            </span>
            <NumberingButton group={group} snap={snap} />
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

/** Edit which preset each controller loads for each show preset number. */
function NumberingButton({ group, snap }: { group: Group; snap: Snapshot }) {
  const [open, setOpen] = useState(false);
  const [map, setMap] = useState<Record<string, PresetMapping>>(group.presetMap);
  const { busy, run } = useAction();
  const used = [...new Set([...group.steps.map((s) => s.presetId), ...(group.offAction.type === 'preset' ? [group.offAction.presetId] : [])])].sort((a, b) => a - b);
  const entry = (cid: string): PresetMapping => map[cid] ?? { offset: 0, overrides: {} };
  const setEntry = (cid: string, m: PresetMapping) => setMap({ ...map, [cid]: m });

  if (!open) {
    return (
      <button
        class="btn sm"
        onClick={() => {
          setMap(group.presetMap);
          setOpen(true);
        }}
      >
        Numbering…
      </button>
    );
  }
  return (
    <div class="card" style={{ flexBasis: '100%', marginTop: 8 }}>
      <div class="stack">
        <div class="muted small">
          For each controller: add a number to every preset (Garage uses N+10), and/or pick a different preset for a single step. Leave everything at 0 and
          "same" when a controller uses the show's numbers.
        </div>
        {group.controllerIds.map((cid) => {
          const m = entry(cid);
          const presets = snap.statuses[cid]?.presets ?? [];
          return (
            <div key={cid} class="stack" style={{ gap: 6 }}>
              <div class="row tight">
                <b>{controllerName(snap, cid)}</b>
                <span class="muted">uses preset number N +</span>
                <IntInput min={-249} max={249} value={m.offset} onChange={(n) => setEntry(cid, { ...m, offset: n })} />
              </div>
              {used.length > 0 && (
                <div class="row tight" style={{ flexWrap: 'wrap' }}>
                  {used.map((n) => (
                    <label key={n} class="field small">
                      Show preset {n}
                      <select
                        value={m.overrides[String(n)] ?? ''}
                        onChange={(e) => {
                          const v = (e.target as HTMLSelectElement).value;
                          const overrides = { ...m.overrides };
                          if (v) overrides[String(n)] = Number(v);
                          else delete overrides[String(n)];
                          setEntry(cid, { ...m, overrides });
                        }}
                      >
                        <option value="">same (#{n + m.offset})</option>
                        {presets.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.id} · {p.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              )}
            </div>
          );
        })}
        <div class="row tight">
          <button class="btn ghost sm" onClick={() => setOpen(false)}>
            Cancel
          </button>
          <button
            class="btn primary sm"
            disabled={busy}
            onClick={() =>
              run(async () => {
                await patch(`/api/groups/${group.id}`, { presetMap: map });
                setOpen(false);
              }, 'Numbering saved')
            }
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
