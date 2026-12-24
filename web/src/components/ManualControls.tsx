import { useEffect, useMemo, useState } from 'preact/hooks';
import { colorToHex, hexToColor, isReservedName, parseFxData } from '../../../shared/look';
import type { Catalog, Group, GroupRuntime, LookPatch } from '../../../shared/types';
import { get, post } from '../api';
import type { PresetRow } from '../model';
import { Collapse, Slider, toastError, useAction } from '../ui';

export function ManualControls({ group, rt, presets }: { group: Group; rt: GroupRuntime | undefined; presets: Map<number, PresetRow> }) {
  const { busy, run } = useAction();
  const options = [...presets.values()];
  const [picked, setPreset] = useState<number | null>(null);
  // Presets load after the first render; fall back to the first one that exists.
  const preset = picked !== null && options.some((p) => p.id === picked) ? picked : (options[0]?.id ?? 1);
  const act = (body: Record<string, unknown>) => run(() => post(`/api/groups/${group.id}/actions`, body));
  const live = rt?.phase === 'show' || rt?.phase === 'rehearsal';
  // The group's resume timer runs out before this show ends (or there is no show with an end).
  const timerFirst = group.resumeAfterMin !== null && (!rt?.windowEnd || Date.now() + group.resumeAfterMin * 60_000 < Date.parse(rt.windowEnd));

  return (
    <Collapse title="Test & manual control" right={rt?.phase === 'hold' && !rt.hold?.stopped ? <span class="badge hold">paused</span> : null}>
      <div class="stack">
        {live && (
          <div class="notice">
            Using these pauses the show so it won't undo your changes. Press Resume when you're done
            {timerFirst ? `, or it resumes by itself after ${group.resumeAfterMin} minutes` : rt?.windowEnd ? ', or the pause ends when this show does' : group.schedule.mode === 'sun' || group.schedule.mode === 'times' ? ', or it resumes by itself at the next show' : ''}.
          </div>
        )}
        <div class="row">
          <button class="btn" disabled={busy} onClick={() => act({ action: 'power', on: true })}>
            Power on
          </button>
          <button class="btn" disabled={busy} onClick={() => act({ action: 'power', on: false })}>
            Power off
          </button>
          <div class="row tight grow" style={{ minWidth: 'min(260px, 100%)' }}>
            <select aria-label="Preset" class="grow" value={preset} onChange={(e) => setPreset(Number((e.target as HTMLSelectElement).value))}>
              {options.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.id} · {p.name}
                  {p.playlistOn.length ? ' (playlist)' : ''}
                </option>
              ))}
            </select>
            <button class="btn" disabled={busy || options.length === 0} onClick={() => act({ action: 'preset', presetId: preset })}>
              Apply to all
            </button>
          </div>
        </div>
        <QuickLook group={group} />
      </div>
    </Collapse>
  );
}

/** Push one effect / palette / color to every segment of every controller in the group. */
function QuickLook({ group }: { group: Group }) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [open, setOpen] = useState(false);
  const [look, setLook] = useState({ fx: 0, pal: 0, sx: 128, ix: 128, c1: 128, c2: 128, c3: 16, col: [[255, 160, 0], [0, 0, 0], [0, 0, 0]] as number[][] });

  useEffect(() => {
    if (open && !catalog) get<Catalog>(`/api/groups/${group.id}/catalog`).then(setCatalog, toastError);
  }, [open]);

  const send = (p: LookPatch) => post(`/api/groups/${group.id}/actions`, { action: 'look', patch: { on: true, ...p } }).catch(toastError);
  const change = (p: Partial<typeof look>) => {
    setLook((l) => ({ ...l, ...p }));
    void send(p as LookPatch);
  };

  const effects = useMemo(
    () =>
      (catalog?.effects ?? [])
        .map((name, id) => ({ id, name }))
        .filter((e) => !isReservedName(e.name))
        .sort((a, b) => (a.id === 0 ? -1 : b.id === 0 ? 1 : a.name.localeCompare(b.name))),
    [catalog],
  );
  const meta = parseFxData(catalog?.fxdata[look.fx], look.fx);

  if (!open) {
    return (
      <div>
        <button class="btn ghost sm" onClick={() => setOpen(true)}>
          + Quick look: one effect on every segment
        </button>
      </div>
    );
  }
  return (
    <div class="stack" style={{ borderTop: '1px solid var(--border)', paddingTop: '14px' }}>
      <div class="muted small">
        Sends one effect to every segment of every controller. Handy for checking wiring. Your presets aren't changed.
      </div>
      {!catalog ? (
        <div class="muted">Loading effects…</div>
      ) : (
        <>
          <div class="row">
            <label class="field grow">
              Effect
              <select value={look.fx} onChange={(e) => change({ fx: Number((e.target as HTMLSelectElement).value) })}>
                {effects.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name}
                  </option>
                ))}
              </select>
            </label>
            {meta.palette && (
              <label class="field grow">
                Palette
                <select value={look.pal} onChange={(e) => change({ pal: Number((e.target as HTMLSelectElement).value) })}>
                  {catalog.palettes.map((p, i) => (
                    <option key={i} value={i}>
                      {p}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {meta.colors.length > 0 && (
            <div class="row">
              {meta.colors.map((c) => (
                <label key={c.index} class="field">
                  {c.label}
                  <input
                    type="color"
                    value={colorToHex(look.col[c.index])}
                    onChange={(e) => {
                      const col = look.col.map((x) => [...x]);
                      col[c.index] = hexToColor((e.target as HTMLInputElement).value);
                      change({ col });
                    }}
                  />
                </label>
              ))}
            </div>
          )}
          {meta.sliders.map((s) => (
            <div class="slider-row" key={s.key}>
              <span class="muted">{s.label}</span>
              <Slider label={s.label} value={look[s.key]} max={s.key === 'c3' ? 31 : 255} onCommit={(v) => change({ [s.key]: v })} />
              <span class="v">{look[s.key]}</span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
