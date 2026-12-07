import { Icon } from '../icons';
import { useEffect, useState } from 'preact/hooks';
import type { Group, GroupRuntime, ShowStep, Snapshot } from '../../../shared/types';
import { patch, post } from '../api';
import { controllerName, type PresetRow } from '../model';
import { Dialog, fmtDur, parseDur, useAction } from '../ui';

let tmpId = 0;
const newId = () => `new-${Date.now().toString(36)}-${tmpId++}`;

export function StepsEditor(props: { group: Group; rt: GroupRuntime | undefined; snap: Snapshot; presets: Map<number, PresetRow> }) {
  const { group, rt, snap, presets } = props;
  const [draft, setDraft] = useState<ShowStep[]>(group.steps);
  const [dirty, setDirty] = useState(false);
  const [importing, setImporting] = useState(false);
  const { busy, run } = useAction();

  useEffect(() => {
    if (!dirty) setDraft(group.steps);
  }, [group.steps]);

  const update = (fn: (s: ShowStep[]) => ShowStep[]) => {
    setDraft((cur) => fn(cur.map((s) => ({ ...s }))));
    setDirty(true);
  };
  const move = (i: number, d: number) =>
    update((s) => {
      const j = i + d;
      if (j < 0 || j >= s.length) return s;
      [s[i], s[j]] = [s[j], s[i]];
      return s;
    });

  const total = draft.reduce((a, s) => a + s.duration, 0);
  const options = [...presets.values()].filter((p) => p.playlistOn.length === 0);
  const firstPreset = options[0]?.id ?? 1;
  const showing = rt?.phase === 'show' && !dirty;

  const save = () =>
    run(async () => {
      await patch(`/api/groups/${group.id}`, { steps: draft.map((s) => ({ ...s, id: s.id.startsWith('new-') ? undefined : s.id })) });
      setDirty(false);
    }, 'Show saved');

  return (
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Show steps</h2>
          <div class="muted small">
            {draft.length} step{draft.length === 1 ? '' : 's'} · loops every {fmtDur(total)}
          </div>
        </div>
        <button class="btn sm" onClick={() => setImporting(true)} disabled={group.controllerIds.length === 0}>
          Import WLED playlist…
        </button>
      </div>

      {draft.length === 0 ? (
        <div class="notice">
          Add steps by hand, or import the playlist you already built in WLED. For example, your “Christmas Show” playlist becomes these steps and the
          conductor takes over the timing.
        </div>
      ) : (
        <div class="table-wrap">
          <table class="steps">
            <thead>
              <tr>
                <th>#</th>
                <th>Preset</th>
                <th>Time</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {draft.map((s, i) => {
                const row = presets.get(s.presetId);
                const current = showing && rt?.stepIndex === i;
                return (
                  <tr key={s.id} class={current ? 'current' : ''}>
                    <td class="num">{current ? <Icon name="play" size={14} fill /> : i + 1}</td>
                    <td class="preset">
                      <select
                        aria-label={`Preset for step ${i + 1}`}
                        value={s.presetId}
                        onChange={(e) => update((all) => ((all[i].presetId = Number((e.target as HTMLSelectElement).value)), all))}
                      >
                        {!row && <option value={s.presetId}>{s.presetId} · (not found)</option>}
                        {row && row.playlistOn.length > 0 && (
                          <option value={s.presetId}>
                            {s.presetId} · {row.name} (playlist)
                          </option>
                        )}
                        {options.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.id} · {p.name}
                          </option>
                        ))}
                      </select>
                      {row && row.missingOn.length > 0 && (
                        <div class="step-warn">Missing on {row.missingOn.map((id) => controllerName(snap, id)).join(', ')}</div>
                      )}
                      {row && row.playlistOn.length > 0 && <div class="step-warn">This is a playlist. Use regular presets as steps.</div>}
                      {!row && group.controllerIds.length > 0 && <div class="step-warn">No controller in this group has preset {s.presetId}</div>}
                    </td>
                    <td class="dur">
                      <DurationInput value={s.duration} onChange={(v) => update((all) => ((all[i].duration = v), all))} />
                    </td>
                    <td class="acts">
                      {showing && !current && (
                        <button
                          class="btn ghost icon sm"
                          title="Jump to this step"
                          aria-label={`Jump to step ${i + 1}`}
                          disabled={busy}
                          onClick={() => run(() => post(`/api/groups/${group.id}/actions`, { action: 'jump', index: i }))}
                        >
                          <Icon name="play" size={14} />
                        </button>
                      )}
                      <button class="btn ghost icon sm" aria-label="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
                        <Icon name="up" />
                      </button>
                      <button class="btn ghost icon sm" aria-label="Move down" disabled={i === draft.length - 1} onClick={() => move(i, 1)}>
                        <Icon name="down" />
                      </button>
                      <button class="btn ghost icon sm" aria-label="Remove step" onClick={() => update((all) => all.filter((_, j) => j !== i))}>
                        <Icon name="x" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <div class="row between" style={{ marginTop: 14 }}>
        <button
          class="btn sm"
          onClick={() =>
            update((all) => [...all, { id: newId(), presetId: all.length ? all[all.length - 1].presetId : firstPreset, duration: all.length ? all[all.length - 1].duration : 60 }])
          }
        >
          + Add step
        </button>
        {dirty && (
          <div class="row tight">
            <button
              class="btn ghost sm"
              onClick={() => {
                setDraft(group.steps);
                setDirty(false);
              }}
            >
              Discard
            </button>
            <button class="btn primary sm" disabled={busy} onClick={save}>
              Save show
            </button>
          </div>
        )}
      </div>

      {importing && <ImportDialog group={group} snap={snap} onClose={() => setImporting(false)} onDone={() => setDirty(false)} />}
    </div>
  );
}

function DurationInput({ value, onChange }: { value: number; onChange: (v: number) => void }) {
  const [text, setText] = useState(fmtDur(value));
  const [bad, setBad] = useState(false);
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    if (!focused) setText(fmtDur(value));
  }, [value, focused]);
  return (
    <input
      type="text"
      inputMode="numeric"
      aria-label="Duration (m:ss)"
      title="Minutes:seconds, or plain seconds"
      value={text}
      style={bad ? { borderColor: 'var(--bad)' } : undefined}
      onFocus={() => setFocused(true)}
      onInput={(e) => {
        const t = (e.target as HTMLInputElement).value;
        setText(t);
        const v = parseDur(t);
        setBad(v === null);
        if (v !== null && v !== value) onChange(v);
      }}
      onBlur={() => {
        setFocused(false);
        setBad(false);
        setText(fmtDur(value));
      }}
    />
  );
}

function ImportDialog({ group, snap, onClose, onDone }: { group: Group; snap: Snapshot; onClose: () => void; onDone: () => void }) {
  const candidates = group.controllerIds.flatMap((cid) =>
    (snap.statuses[cid]?.presets ?? []).filter((p) => p.playlist).map((p) => ({ cid, presetId: p.id, name: p.name })),
  );
  const [pick, setPick] = useState(candidates[0] ? `${candidates[0].cid}:${candidates[0].presetId}` : '');
  const { busy, run } = useAction();
  return (
    <Dialog title="Import a WLED playlist" onClose={onClose}>
      <div class="stack">
        <p class="muted" style={{ margin: 0 }}>
          The playlist's presets and durations become this show's steps. The conductor then times the show itself, so set your controllers to boot into
          your “Off” preset instead of the playlist.
        </p>
        {candidates.length === 0 ? (
          <div class="notice warn">None of this group's controllers have a playlist preset.</div>
        ) : (
          <label class="field">
            Playlist
            <select value={pick} onChange={(e) => setPick((e.target as HTMLSelectElement).value)}>
              {candidates.map((c) => (
                <option key={`${c.cid}:${c.presetId}`} value={`${c.cid}:${c.presetId}`}>
                  {c.name} (preset {c.presetId} on {controllerName(snap, c.cid)})
                </option>
              ))}
            </select>
          </label>
        )}
        {group.steps.length > 0 && <div class="notice warn">This replaces the {group.steps.length} steps you have now.</div>}
        <div class="row" style={{ justifyContent: 'flex-end' }}>
          <button class="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            class="btn primary"
            disabled={busy || !pick}
            onClick={async () => {
              const [controllerId, presetId] = pick.split(':');
              if (await run(() => post(`/api/groups/${group.id}/import-playlist`, { controllerId, presetId: Number(presetId) }), 'Playlist imported')) {
                onDone();
                onClose();
              }
            }}
          >
            Import
          </button>
        </div>
      </div>
    </Dialog>
  );
}
