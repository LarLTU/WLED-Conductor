import { useEffect, useMemo, useState } from 'preact/hooks';
import type { Group, Snapshot } from '../../../shared/types';
import { del, patch, post } from '../api';
import { groupPresets } from '../model';
import type { TabId } from '../app';
import { Dialog, okToLeave, useAction, useUnsaved, useUnsavedFields } from '../ui';
import { BrightnessCard } from './BrightnessCard';
import { HeroCard } from './HeroCard';
import { ManualControls } from './ManualControls';
import { PresetMatrix } from './PresetMatrix';
import { NightsCard } from './NightsCard';
import { ScheduleCard } from './ScheduleCard';
import { StepsEditor } from './StepsEditor';

const LS_KEY = 'wc.selectedGroup';
const readLS = () => {
  try {
    return localStorage.getItem(LS_KEY);
  } catch {
    return null;
  }
};
const writeLS = (v: string) => {
  try {
    localStorage.setItem(LS_KEY, v);
  } catch {
    /* private mode */
  }
};

export function ShowsPage({ snap, goto }: { snap: Snapshot; goto: (tab: TabId) => void }) {
  const [selected, setSelected] = useState<string | null>(readLS());
  const [creating, setCreating] = useState(false);
  const group = snap.groups.find((g) => g.id === selected) ?? snap.groups[0];

  useEffect(() => {
    if (group) writeLS(group.id);
  }, [group?.id]);

  if (snap.groups.length === 0) {
    return (
      <>
        <div class="card empty">
          <div class="big">🎄</div>
          <h2>Create your first show</h2>
          <p class="muted" style={{ maxWidth: '520px', margin: '8px auto 18px' }}>
            A show group is a set of WLED controllers that always run the same preset number at the same moment. Each controller keeps its own presets, so
            preset 1 can look different on the tree and the roofline.
          </p>
          {snap.controllers.length === 0 ? (
            <button class="btn primary big" onClick={() => goto('controllers')}>
              Add your controllers first
            </button>
          ) : (
            <button class="btn primary big" onClick={() => setCreating(true)}>
              New show group
            </button>
          )}
        </div>
        {creating && <NewGroupDialog onClose={() => setCreating(false)} onCreated={(id) => setSelected(id)} />}
      </>
    );
  }

  return (
    <>
      {(
        <div class="pills">
          {snap.groups.map((g) => {
            const rt = snap.runtime[g.id];
            return (
              <button key={g.id} class={`pill ${g.id === group.id ? 'active' : ''}`} onClick={() => g.id !== group.id && okToLeave() && setSelected(g.id)}>
                <span class={`dot ${rt?.phase === 'show' && rt.stepIndex !== null ? 'ok' : rt?.phase === 'rehearsal' ? 'accent' : rt?.phase === 'hold' && !rt.hold?.stopped ? 'warn' : ''}`} />
                {g.name}
              </button>
            );
          })}
          <button class="btn ghost sm" onClick={() => setCreating(true)}>
            + New group
          </button>
        </div>
      )}
      <GroupView key={group.id} group={group} snap={snap} />
      {creating && <NewGroupDialog onClose={() => setCreating(false)} onCreated={(id) => okToLeave() && setSelected(id)} />}
    </>
  );
}

function GroupView({ group, snap }: { group: Group; snap: Snapshot }) {
  const rt = snap.runtime[group.id];
  const presets = useMemo(() => groupPresets(group, snap), [group, snap.statuses]);
  const [editingMembers, setEditingMembers] = useState(false);

  return (
    <div class="stack" style={{ gap: '18px' }}>
      <HeroCard group={group} rt={rt} snap={snap} presets={presets} onEditMembers={() => setEditingMembers(true)} />
      <div class="grid-2">
        <StepsEditor group={group} rt={rt} snap={snap} presets={presets} />
        <div class="stack" style={{ gap: '18px' }}>
          <ScheduleCard group={group} rt={rt} snap={snap} presets={presets} />
          {(group.schedule.mode === 'sun' || group.schedule.mode === 'times') && <NightsCard key={group.id} group={group} snap={snap} />}
          <BrightnessCard group={group} />
        </div>
      </div>
      <ManualControls group={group} rt={rt} presets={presets} />
      <PresetMatrix group={group} snap={snap} presets={presets} />
      <GroupSettings group={group} />
      {editingMembers && <MembersDialog group={group} snap={snap} onClose={() => setEditingMembers(false)} />}
    </div>
  );
}

function NewGroupDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [name, setName] = useState('Christmas Show');
  const { busy, run } = useAction();
  const submit = async (e: Event) => {
    e.preventDefault();
    let id = '';
    if (await run(async () => (id = (await post<Group>('/api/groups', { name })).id))) {
      onCreated(id);
      onClose();
    }
  };
  return (
    <Dialog title="New show group" onClose={onClose}>
      <form class="stack" onSubmit={submit}>
        <label class="field">
          Name
          <input type="text" value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} autoFocus />
        </label>
        <p class="muted small" style={{ margin: 0 }}>
          New groups start switched off, so adding controllers won't change your lights until you turn the conductor on.
        </p>
        <div class="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" class="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button class="btn primary" disabled={busy || !name.trim()}>
            Create
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function MembersDialog({ group, snap, onClose }: { group: Group; snap: Snapshot; onClose: () => void }) {
  const [ids, setIds] = useState<string[]>(group.controllerIds);
  useUnsavedFields([...ids].sort(), 'the group’s controllers');
  const { busy, run } = useAction();
  const toggle = (id: string) => setIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  return (
    <Dialog title={`Controllers in ${group.name}`} onClose={onClose}>
      {snap.controllers.length === 0 ? (
        <p class="muted">No controllers yet. Add them on the Controllers tab.</p>
      ) : (
        <div class="list">
          {snap.controllers.map((c) => {
            const other = snap.groups.find((g) => g.id !== group.id && g.controllerIds.includes(c.id));
            const st = snap.statuses[c.id];
            return (
              <label key={c.id} class="list-item" style={{ cursor: 'pointer' }}>
                <input type="checkbox" checked={ids.includes(c.id)} onChange={() => toggle(c.id)} style={{ width: '18px', height: '18px' }} />
                <span class={`dot ${st?.online ? 'ok' : 'bad'}`} />
                <div class="grow">
                  <div style={{ fontWeight: 600 }}>{c.name}</div>
                  <div class="muted small">
                    {c.host}
                    {other && ids.includes(c.id) ? ` · will move out of “${other.name}”` : other ? ` · in “${other.name}”` : ''}
                  </div>
                </div>
              </label>
            );
          })}
        </div>
      )}
      <div class="row" style={{ justifyContent: 'flex-end', marginTop: '16px' }}>
        <button class="btn ghost" onClick={onClose}>
          Cancel
        </button>
        <button
          class="btn primary"
          disabled={busy}
          onClick={async () => {
            if (await run(() => patch(`/api/groups/${group.id}`, { controllerIds: ids }), 'Members updated')) onClose();
          }}
        >
          Save
        </button>
      </div>
    </Dialog>
  );
}

const RESUME_CHOICES: [number | null, string][] = [
  [null, 'Never (press Resume)'],
  [15, 'After 15 minutes'],
  [30, 'After 30 minutes'],
  [60, 'After 1 hour'],
  [120, 'After 2 hours'],
  [240, 'After 4 hours'],
  [480, 'After 8 hours'],
];

function GroupSettings({ group }: { group: Group }) {
  const [name, setName] = useState(group.name);
  const { busy, run } = useAction();
  useEffect(() => setName(group.name), [group.name]);
  useUnsaved(name.trim() !== group.name, 'the group name');
  const scheduled = group.schedule.mode === 'sun' || group.schedule.mode === 'times';
  const choices = RESUME_CHOICES.some(([m]) => m === group.resumeAfterMin)
    ? RESUME_CHOICES
    : [...RESUME_CHOICES, [group.resumeAfterMin, `After ${group.resumeAfterMin} minutes`] as [number | null, string]];
  return (
    <div class="card">
      <label class="field" style={{ marginBottom: '16px' }}>
        Resume a paused show
        <select
          style={{ maxWidth: '320px' }}
          value={group.resumeAfterMin ?? ''}
          disabled={busy}
          onChange={(e) => {
            const v = (e.target as HTMLSelectElement).value;
            void run(() => patch(`/api/groups/${group.id}`, { resumeAfterMin: v === '' ? null : Number(v) }), 'Saved');
          }}
        >
          {choices.map(([m, label]) => (
            <option key={label} value={m ?? ''}>
              {m === null && scheduled ? 'At the next show' : label}
            </option>
          ))}
        </select>
        <span class="muted small">
          Counted from the last pause or manual change.
          {scheduled ? ' A paused show still ends at its usual time, the way it normally does.' : ''} Stop is not timed: it keeps the lights off
          {scheduled ? ' until the next show' : ' until you press Start'}.
        </span>
      </label>
      <div class="row between">
        <div class="row">
          <label class="field">
            Group name
            <div class="row tight">
              <input type="text" value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
              <button
                class="btn"
                disabled={busy || !name.trim() || name === group.name}
                onClick={() => run(() => patch(`/api/groups/${group.id}`, { name }), 'Renamed')}
              >
                Rename
              </button>
            </div>
          </label>
        </div>
        <button
          class="btn danger"
          disabled={busy}
          onClick={() => {
            if (confirm(`Delete the group “${group.name}”? The controllers and their presets are not affected.`)) {
              void run(() => del(`/api/groups/${group.id}`), 'Group deleted');
            }
          }}
        >
          Delete group
        </button>
      </div>
    </div>
  );
}
