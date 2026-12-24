import { useEffect, useState } from 'preact/hooks';
import { Icon } from '../icons';
import type { CompareResult } from '../../../shared/compare';
import { mapPreset, validPreset } from '../../../shared/presets';
import type { Group, PresetMapping, Snapshot } from '../../../shared/types';
import { get, patch, post } from '../api';
import { controllerName, type PresetRow } from '../model';
import { Collapse, Dialog, IntInput, Switch, useAction, useUnsaved } from '../ui';

/** Which preset numbers exist on which controller: spot gaps before showtime. */
export function PresetMatrix({ group, snap, presets }: { group: Group; snap: Snapshot; presets: Map<number, PresetRow> }) {
  const { busy, run } = useAction();
  const [comparing, setComparing] = useState<PresetRow | null>(null);
  const used = new Set([...group.steps, ...group.seasons.flatMap((x) => x.steps)].map((s) => s.presetId));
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
                      {group.presetMap[cid]?.offset ? <span class="badge" style={{ marginLeft: '6px' }}>N{group.presetMap[cid].offset > 0 ? '+' : ''}{group.presetMap[cid].offset}</span> : null}
                    </th>
                  ))}
                  <th>In show</th>
                </tr>
              </thead>
              <tbody>
                {[...presets.values()].map((p) => (
                  <tr key={p.id} class={used.has(p.id) ? 'used' : ''}>
                    <td class="mono">
                      {p.id}
                      {group.controllerIds.length > 1 && Object.keys(p.byController).length > 0 && (
                        <button class="btn ghost sm" style={{ marginLeft: '6px' }} title={`Compare preset ${p.id} on each controller`} onClick={() => setComparing(p)}>
                          Compare
                        </button>
                      )}
                    </td>
                    {group.controllerIds.map((cid) => {
                      const name = p.byController[cid];
                      return (
                        <td key={cid} class={name ? '' : 'missing'}>
                          {name ?? (Object.hasOwn(group.presetMap, cid) ? `missing (#${mapPreset(group.presetMap, cid, p.id)})` : 'missing')}
                          {!name && (
                            <CopyButton
                              row={p}
                              to={cid}
                              group={group}
                              snap={snap}
                              busy={busy}
                              run={(fn, ok) => run(fn, ok)}
                            />
                          )}
                          {name && p.mappedTo[cid] ? <span class="faint small"> #{p.mappedTo[cid]}</span> : null}
                          {name && p.playlistOn.includes(cid) ? <span class="badge" style={{ marginLeft: '6px' }}>playlist</span> : null}
                        </td>
                      );
                    })}
                    <td>{used.has(p.id) ? <Icon name="check" /> : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div class="row" style={{ marginTop: '12px' }}>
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
      {comparing && <CompareDialog group={group} row={comparing} onClose={() => setComparing(null)} />}
    </Collapse>
  );
}

/** One preset on every controller, side by side, with the differences marked. */
function CompareDialog({ group, row, onClose }: { group: Group; row: PresetRow; onClose: () => void }) {
  const [data, setData] = useState<CompareResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [onlyDiff, setOnlyDiff] = useState(true);
  useEffect(() => {
    let live = true;
    get<CompareResult>(`/api/groups/${group.id}/compare/${row.id}`).then(
      (r) => live && setData(r),
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [group.id, row.id]);

  const diffs = data?.rows.filter((r) => r.differs).length ?? 0;
  const absent = data?.columns.filter((c) => c.status !== 'ok') ?? [];
  const missing = absent.filter((c) => c.status === 'missing').map((c) => c.name);
  const unread = absent.filter((c) => c.status === 'unknown').map((c) => c.name);
  const summary = diffs
    ? { cls: 'warn', text: `${diffs} difference${diffs === 1 ? '' : 's'}` }
    : absent.length
      ? { cls: 'warn', text: [missing.length ? `Not on ${missing.join(', ')}` : '', unread.length ? `Couldn't check ${unread.join(', ')}` : ''].filter(Boolean).join(' · ') }
      : { cls: 'ok', text: 'The same everywhere' };
  const rows = data ? data.rows.filter((r) => !onlyDiff || r.differs) : [];
  let section = '';
  return (
    <Dialog title={`Preset ${row.id} on each controller`} onClose={onClose} wide>
      <div class="stack">
        {error && <div class="notice bad">{error}</div>}
        {!data && !error && <div class="muted">Reading the presets…</div>}
        {data && (
          <>
            <div class="row between" style={{ flexWrap: 'wrap' }}>
              <span class={`badge ${summary.cls}`}>{summary.text}</span>
              <Switch checked={onlyDiff} onChange={setOnlyDiff} label="Only differences" />
            </div>
            <div class="table-wrap">
              <table class="matrix compare">
                <thead>
                  <tr>
                    <th>Setting</th>
                    {data.columns.map((c, i) => (
                      <th key={i}>
                        {c.name} <span class="faint">#{c.presetId}</span>
                        {c.status !== 'ok' && <div class="bad-text small">{c.status === 'missing' ? 'Missing' : c.note}</div>}
                        {c.status === 'ok' && c.note && <div class="faint small" style={{ textTransform: 'none', letterSpacing: 0 }}>{c.note}</div>}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && (
                    <tr>
                      <td colSpan={data.columns.length + 1} class="muted">
                        {onlyDiff ? (absent.length ? 'No differences between the controllers that could be compared.' : 'No differences.') : 'Nothing to compare.'}
                      </td>
                    </tr>
                  )}
                  {rows.map((r) => {
                    const head = r.section !== section;
                    section = r.section;
                    return [
                      head && (
                        <tr key={`${r.section}-head`} class="section">
                          <td colSpan={data.columns.length + 1}>{r.section}</td>
                        </tr>
                      ),
                      <tr key={`${r.section}-${r.label}`} class={r.differs ? 'differs' : ''}>
                        <td class="muted">{r.label}</td>
                        {r.values.map((v, i) => (
                          <td key={i}>{r.label === 'Colors' ? <Colors value={v} /> : v}</td>
                        ))}
                      </tr>,
                    ];
                  })}
                </tbody>
              </table>
            </div>
            <div class="muted small">
              Read from each controller's saved presets. LED ranges usually differ between controllers; that's expected. To make one match another,
              use Copy on a controller that is missing the preset, or change it in WLED.
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

/** "#ff0000 #ffffff w20 #000000" as swatches with the hex values. */
function Colors({ value }: { value: string }) {
  const parts = value.match(/#[0-9a-f]{6,8}( w\d+)?/gi);
  if (!parts) return <>{value}</>;
  return (
    <span class="swatches" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
      {parts.map((c, i) => (
        <span key={i} class="row tight" style={{ gap: '4px' }}>
          <span class="swatch" style={{ background: c.slice(0, 7) }} />
          <span class="mono small">{c}</span>
        </span>
      ))}
    </span>
  );
}

/** Edit which preset each controller loads for each show preset number. */
function NumberingButton({ group, snap }: { group: Group; snap: Snapshot }) {
  const [open, setOpen] = useState(false);
  const [map, setMap] = useState<Record<string, PresetMapping>>(group.presetMap);
  const { busy, run } = useAction();
  const used = [
    ...new Set([
      ...[...group.steps, ...group.seasons.flatMap((x) => x.steps)].map((s) => s.presetId),
      ...(group.offAction.type === 'preset' ? [group.offAction.presetId] : []),
    ]),
  ].sort((a, b) => a - b);
  const empty: PresetMapping = { offset: 0, overrides: {} };
  const entry = (cid: string): PresetMapping => map[cid] ?? empty;
  // Built from the latest state, so two changes in one render both count.
  const setEntry = (cid: string, fn: (m: PresetMapping) => PresetMapping) => setMap((cur) => ({ ...cur, [cid]: fn(cur[cid] ?? empty) }));

  // An entry that maps nothing is the same as no entry.
  const mapped = (x: Record<string, PresetMapping>) =>
    JSON.stringify(Object.entries(x).filter(([, m]) => m.offset !== 0 || Object.keys(m.overrides).length > 0).sort(([a], [b]) => a.localeCompare(b)));
  const [opened, setOpened] = useState(group.presetMap); // what the edits started from
  useUnsaved(open && mapped(map) !== mapped(opened), 'the preset numbering');

  if (!open) {
    return (
      <button
        class="btn sm"
        onClick={() => {
          setMap(group.presetMap);
          setOpened(group.presetMap);
          setOpen(true);
        }}
      >
        Numbering…
      </button>
    );
  }
  return (
    <div class="card" style={{ flexBasis: '100%', marginTop: '8px' }}>
      <div class="stack">
        <div class="muted small">
          For each controller: add a number to every preset (Garage uses N+10), and/or pick a different preset for a single step. Leave everything at 0 and
          "same" when a controller uses the show's numbers.
        </div>
        {group.controllerIds.map((cid) => {
          const m = entry(cid);
          const presets = snap.statuses[cid]?.presets ?? [];
          return (
            <div key={cid} class="stack" style={{ gap: '6px' }}>
              <div class="row tight">
                <b>{controllerName(snap, cid)}</b>
                <span class="muted">uses preset number N +</span>
                <IntInput min={-249} max={249} value={m.offset} onChange={(n) => setEntry(cid, (cur) => ({ ...cur, offset: n }))} />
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
                          setEntry(cid, (cur) => {
                            const overrides = { ...cur.overrides };
                            if (v) overrides[String(n)] = Number(v);
                            else delete overrides[String(n)];
                            return { ...cur, overrides };
                          });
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

/** "Copy from Tree": put the missing preset on this controller, copied from one that has it. */
function CopyButton(props: {
  row: PresetRow;
  to: string;
  group: Group;
  snap: Snapshot;
  busy: boolean;
  run: (fn: () => Promise<unknown>, ok: string) => unknown;
}) {
  const { row, to, group, snap } = props;
  const from = group.controllerIds.find((cid) => cid !== to && row.byController[cid] && !row.playlistOn.includes(cid));
  if (!from) return null;
  const toPreset = mapPreset(group.presetMap, to, row.id);
  const fromPreset = mapPreset(group.presetMap, from, row.id);
  if (!validPreset(toPreset) || !validPreset(fromPreset)) return null; // the numbering points outside 1-250
  const toName = controllerName(snap, to);
  const fromName = controllerName(snap, from);
  return (
    <button
      class="btn sm ghost"
      style={{ marginLeft: '6px' }}
      disabled={props.busy}
      title={`Copy “${row.byController[from]}” from ${fromName}`}
      onClick={() => {
        if (
          !confirm(
            `Copy “${row.byController[from]}” (preset ${fromPreset}) from ${fromName} to ${toName} as preset ${toPreset}?\n\n` +
              `The effect, colors and palette are copied; ${toName} keeps its own LED segments. ${toName}'s presets are backed up first.`,
          )
        )
          return;
        props.run(
          () => post(`/api/controllers/${to}/copy-preset`, { fromControllerId: from, fromPresetId: fromPreset, toPresetId: toPreset }),
          `Copied to ${toName}`,
        );
      }}
    >
      Copy from {fromName}
    </button>
  );
}
