import { Icon } from '../icons';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Group, GroupRuntime, Schedule, Season, ShowStep, Snapshot } from '../../../shared/types';
import { patch, post } from '../api';
import { controllerName, type PresetRow } from '../model';
import { Dialog, fmtDur, parseDur, useAction, useEdited, useUnsaved, useUnsavedFields } from '../ui';
import { MONTHS, MonthDay, TimesEditor } from './ScheduleCard';

const NO_STEPS: ShowStep[] = [];
/** A new step's id, kept when it is saved. (crypto.randomUUID needs https, which most setups don't have.) */
const newId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');

export function StepsEditor(props: { group: Group; rt: GroupRuntime | undefined; snap: Snapshot; presets: Map<number, PresetRow> }) {
  const { group, rt, snap, presets } = props;
  // Which steps are being edited: a season's (by id) or the everyday steps (null).
  // The steps playing (or next to play): a season without steps of its own plays the everyday steps.
  const playingView = rt?.seasonId && group.seasons.find((x) => x.id === rt.seasonId)?.steps.length ? rt.seasonId : null;
  const [view, setView] = useState<string | null>(playingView);
  const season = view ? group.seasons.find((x) => x.id === view) : undefined;
  // A season added a moment ago isn't in the snapshot yet: show it empty, never the everyday steps.
  const source = view ? (season?.steps ?? NO_STEPS) : group.steps;
  const seen = useRef<string | null>(null);
  if (season) seen.current = season.id;
  const [draft, setDraft] = useState<ShowStep[]>(source);
  const [dirty, setDirty, saveDraft] = useEdited(draft, source);
  useUnsaved(dirty, 'the show steps');
  const [importing, setImporting] = useState(false);
  const [editingSeason, setEditingSeason] = useState<Season | 'new' | null>(null);
  const { busy, run } = useAction();

  useEffect(() => {
    if (view && !season && seen.current === view) {
      // The season was deleted (here or elsewhere): its unsaved draft must not land on the everyday steps.
      setView(null);
      setDraft(group.steps);
      setDirty(false);
    }
  }, [view, season]);
  // Before the paint: an edit made right after a live update must not be overwritten by it.
  useLayoutEffect(() => {
    if (!dirty) setDraft(source);
  }, [source]);

  const pick = (id: string | null) => {
    if (id === view) return;
    if (dirty && !confirm('Discard the unsaved changes to these steps?')) return;
    setView(id);
    setDraft((id ? group.seasons.find((x) => x.id === id)?.steps : null) ?? group.steps);
    setDirty(false);
  };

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
  // Highlight the playing step only when these are the steps playing.
  const showing = (rt?.phase === 'show' || rt?.phase === 'rehearsal') && !dirty && playingView === view;

  const save = () =>
    run(async () => {
      if (view && !season) throw new Error('That season is still being saved. Try again in a moment.');
      const body = season ? { seasons: group.seasons.map((x) => (x.id === season.id ? { ...x, steps: draft } : x)) } : { steps: draft };
      await saveDraft(() => patch(`/api/groups/${group.id}`, body));
    }, 'Show saved');

  return (
    <div class="card" id="steps" tabIndex={-1}>
      <div class="card-head">
        <div>
          <h2>Show steps</h2>
          <div class="muted small">
            {season ? `${season.name} (${seasonDates(season)}) · ` : ''}
            {draft.length} step{draft.length === 1 ? '' : 's'} · loops every {fmtDur(total)}
          </div>
        </div>
        <button class="btn sm" onClick={() => setImporting(true)} disabled={group.controllerIds.length === 0 || (view !== null && !season)}>
          Import WLED playlist…
        </button>
      </div>

      <div class="pills seasons" role="tablist" aria-label="Seasons">
        {[null, ...group.seasons.map((x) => x.id)].map((id) => {
          const x = id ? group.seasons.find((y) => y.id === id) : undefined;
          const live = playingView === id;
          return (
            <button key={id ?? 'everyday'} role="tab" aria-selected={view === id} class={`pill ${view === id ? 'active' : ''}`} onClick={() => pick(id)}>
              {live && <span class={`dot ${rt?.phase === 'show' ? 'ok' : ''}`} title={rt?.phase === 'show' ? 'Playing now' : 'Plays at the next show'} />}
              {x ? x.name : 'Everyday'}
            </button>
          );
        })}
        {season && (
          <button class="btn ghost sm" onClick={() => setEditingSeason(season)}>
            Edit season
          </button>
        )}
        <button
          class="btn ghost sm"
          onClick={() => {
            // Adding a season switches to it, so unsaved steps would be lost.
            if (dirty && !confirm('Discard the unsaved changes to these steps?')) return;
            setEditingSeason('new');
          }}
          disabled={group.seasons.length >= 20}
        >
          + Season
        </button>
      </div>
      {season && season.steps.length === 0 && draft.length === 0 && (
        <div class="notice small">
          {season.schedule
            ? `${season.name} has no steps of its own, so the everyday steps play on its dates (at its own show times). Add steps to give it its own show.`
            : `A season with no steps is skipped, so the everyday steps keep playing on its dates. Add steps to give ${season.name} its own show.`}
        </div>
      )}
      {view === null && group.seasons.length > 0 && (
        <div class="muted small" style={{ marginBottom: '10px' }}>
          These play on dates outside every season.
        </div>
      )}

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

      <div class="row between" style={{ marginTop: '14px' }}>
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
                setDraft(source);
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

      {importing && (
        <ImportDialog group={group} season={season} current={source.length} snap={snap} onClose={() => setImporting(false)} onDone={() => setDirty(false)} />
      )}
      {editingSeason && (
        <SeasonDialog
          group={group}
          snap={snap}
          season={editingSeason === 'new' ? null : editingSeason}
          onClose={() => setEditingSeason(null)}
          onSaved={(id) => {
            // Renaming or re-dating the season being edited keeps any unsaved step changes.
            if (id === view) return;
            setView(id);
            setDraft(id ? (group.seasons.find((x) => x.id === id)?.steps ?? NO_STEPS) : group.steps);
            setDirty(false);
          }}
        />
      )}
    </div>
  );
}

const fmtMonthDay = (md: string) => {
  const [m, d] = md.split('-').map(Number);
  return `${MONTHS[m - 1]} ${d}`;
};
const seasonDates = (s: Season) => `${fmtMonthDay(s.dateFrom)} – ${fmtMonthDay(s.dateTo)}`;

/** Add, rename, re-date, reorder or delete a season. */
function SeasonDialog(props: { group: Group; snap: Snapshot; season: Season | null; onClose: () => void; onSaved: (id: string | null) => void }) {
  const { group, snap, season, onClose, onSaved } = props;
  const [name, setName] = useState(season?.name ?? (group.seasons.length === 0 ? 'Christmas' : ''));
  const [from, setFrom] = useState(season?.dateFrom ?? '12-01');
  const [to, setTo] = useState(season?.dateTo ?? '12-31');
  // null = the group's usual show times.
  const [times, setTimes] = useState<Schedule | null>(season?.schedule ?? null);
  const unsaved = useUnsavedFields([name, from, to, times], 'the season');
  const scheduled = group.schedule.mode === 'sun' || group.schedule.mode === 'times';
  const { busy, run } = useAction();
  const index = season ? group.seasons.findIndex((x) => x.id === season.id) : -1;
  const overlaps = group.seasons.filter((x) => x.id !== season?.id && rangesOverlap(from, to, x.dateFrom, x.dateTo));

  const send = async (seasons: Season[], ok: string, pickId: () => string | null) => {
    if (await run(() => patch(`/api/groups/${group.id}`, { seasons }), ok)) {
      onClose();
      onSaved(pickId());
    }
  };
  const save = () => {
    if (season) {
      void send(
        group.seasons.map((x) => (x.id === season.id ? { ...x, name, dateFrom: from, dateTo: to, schedule: times } : x)),
        'Season saved',
        () => season.id,
      );
    } else {
      const id = crypto.randomUUID?.() ?? `s-${Date.now().toString(36)}`;
      void send([...group.seasons, { id, name, dateFrom: from, dateTo: to, steps: [], schedule: times }], 'Season added', () => id);
    }
  };
  const move = (d: number) => {
    const list = [...group.seasons];
    const j = index + d;
    [list[index], list[j]] = [list[j], list[index]];
    void send(list, 'Order saved', () => season!.id);
  };

  return (
    <Dialog title={season ? `Edit ${season.name}` : 'New season'} onClose={onClose} unsaved={unsaved} busy={busy}>
      <form
        class="stack"
        onSubmit={(e) => {
          e.preventDefault();
          save();
        }}
      >
        <p class="muted small" style={{ margin: 0 }}>
          On these dates, every year, the show plays this season's steps instead of the everyday steps, and can run at its own times. A show that runs
          past midnight keeps the steps it started with.
        </p>
        <label class="field">
          Name
          <input type="text" value={name} maxLength={60} placeholder="Halloween" onInput={(e) => setName((e.target as HTMLInputElement).value)} autoFocus />
        </label>
        <div class="row" style={{ flexWrap: 'wrap' }}>
          <MonthDay label="From" value={from} onChange={setFrom} />
          <span class="muted">to</span>
          <MonthDay label="To" value={to} onChange={setTo} />
        </div>
        {overlaps.length > 0 && (
          <div class="notice warn small">
            Overlaps {overlaps.map((x) => x.name).join(', ')}. Where seasons overlap, the steps come from the highest one in the list that has steps, and the show times from the highest one that has its own times.
          </div>
        )}
        <div class="field">
          Show times
          <div class="segmented" role="radiogroup" aria-label="Show times">
            {(
              [
                [null, 'Usual times'],
                ['sun', 'Sunset → sunrise'],
                ['times', 'Set times'],
              ] as const
            ).map(([mode, label]) => {
              const on = (times?.mode ?? null) === mode;
              return (
                <button
                  key={label}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  class={on ? 'on' : ''}
                  onClick={() =>
                    setTimes((t) => {
                      if (mode === null) return null;
                      // Start from the group's own times, so only what differs needs changing.
                      const base = t ?? (scheduled ? group.schedule : { ...group.schedule, startTime: '17:00', stopTime: '23:00' });
                      return { ...base, mode, dateFrom: null, dateTo: null };
                    })
                  }
                >
                  {label}
                </button>
              );
            })}
          </div>
        </div>
        {times && <TimesEditor sched={times} snap={snap} onChange={(p) => setTimes((t) => (t ? { ...t, ...p } : t))} />}
        {times && !scheduled && (
          <div class="notice warn small">
            This group's schedule is {group.schedule.mode === 'always' ? 'Always' : 'Manual'}, so its seasons' own show times aren't used. Pick Sunset → sunrise
            or Set times in the Schedule card to use them.
          </div>
        )}
        <div class="row between" style={{ flexWrap: 'wrap' }}>
          <div class="row tight">
            {season && (
              <>
                <button
                  type="button"
                  class="btn danger sm"
                  disabled={busy}
                  onClick={() => {
                    if (!confirm(`Delete the season “${season.name}” and its ${season.steps.length} steps?`)) return;
                    void send(
                      group.seasons.filter((x) => x.id !== season.id),
                      'Season deleted',
                      () => null,
                    );
                  }}
                >
                  Delete
                </button>
                {group.seasons.length > 1 && (
                  <>
                    <button type="button" class="btn ghost icon sm" aria-label="Move up in the list" disabled={busy || !!unsaved || index === 0} title={unsaved ? 'Save first' : undefined} onClick={() => move(-1)}>
                      <Icon name="up" />
                    </button>
                    <button
                      type="button"
                      class="btn ghost icon sm"
                      aria-label="Move down in the list"
                      disabled={busy || !!unsaved || index === group.seasons.length - 1} title={unsaved ? 'Save first' : undefined}
                      onClick={() => move(1)}
                    >
                      <Icon name="down" />
                    </button>
                  </>
                )}
              </>
            )}
          </div>
          <div class="row tight">
            <button type="button" class="btn ghost" onClick={onClose}>
              Cancel
            </button>
            <button class="btn primary" disabled={busy || !name.trim()}>
              {season ? 'Save' : 'Add season'}
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}

/** Whether two yearly date ranges share at least one day. */
function rangesOverlap(a1: string, a2: string, b1: string, b2: string): boolean {
  const days = (from: string, to: string) => {
    const out = new Set<number>();
    let [m, d] = from.split('-').map(Number);
    const [tm, td] = to.split('-').map(Number);
    for (let i = 0; i < 400; i++) {
      out.add(m * 100 + d);
      if (m === tm && d === td) break;
      d++;
      if (d > DAYS[m - 1]) {
        d = 1;
        m = (m % 12) + 1;
      }
    }
    return out;
  };
  const a = days(a1, a2);
  for (const x of days(b1, b2)) if (a.has(x)) return true;
  return false;
}
const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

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

function ImportDialog(props: { group: Group; season: Season | undefined; current: number; snap: Snapshot; onClose: () => void; onDone: () => void }) {
  const { group, season, current, snap, onClose, onDone } = props;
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
        {current > 0 && (
          <div class="notice warn">
            This replaces the {current} {season ? `${season.name} ` : ''}steps you have now.
          </div>
        )}
        <div class="row" style={{ justifyContent: 'flex-end' }}>
          <button class="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            class="btn primary"
            disabled={busy || !pick}
            onClick={async () => {
              const [controllerId, presetId] = pick.split(':');
              if (await run(() => post(`/api/groups/${group.id}/import-playlist`, { controllerId, presetId: Number(presetId), seasonId: season?.id ?? null }), 'Playlist imported')) {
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
