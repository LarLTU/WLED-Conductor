import { useEffect, useState } from 'preact/hooks';
import { hasAnySteps } from '../../../shared/seasons';
import type { Group, Snapshot } from '../../../shared/types';
import { patch } from '../api';
import type { TabId } from '../app';
import { Icon } from '../icons';
import { useAction } from '../ui';

interface Item {
  title: string;
  hint: string;
  done: boolean;
  /** Left out while an earlier step has to come first. */
  action?: { label: string; run: () => void };
}

// Per group, in this browser: "open" keeps the list up until the conductor is turned on, "hidden" keeps it away.
const LS_KEY = 'wc.setup';
type Flag = 'open' | 'hidden';
const readFlags = (): Record<string, Flag> => {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(LS_KEY) ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, Flag>) : {};
  } catch {
    return {};
  }
};
const writeFlag = (id: string, flag: Flag | null) => {
  try {
    const { [id]: _, ...rest } = readFlags();
    localStorage.setItem(LS_KEY, JSON.stringify(flag ? { ...rest, [id]: flag } : rest));
  } catch {
    /* private mode */
  }
};

/** Does the schedule, or a season's own show times, follow the sun? */
const usesSun = (g: Group) => g.schedule.mode === 'sun' || (g.schedule.mode === 'times' && g.seasons.some((s) => s.schedule?.mode === 'sun'));

/**
 * What is left to do before a show can run, ticked off from the setup itself.
 * Without a group it is the Shows page's welcome.
 */
export function SetupCard(props: { snap: Snapshot; group?: Group; goto: (tab: TabId) => void; onNewGroup?: () => void; onEditMembers?: () => void }) {
  const { snap, group, goto } = props;
  const { busy, run } = useAction();
  const [flag, setFlag] = useState<Flag | null>(group ? (readFlags()[group.id] ?? null) : null);
  const save = (f: Flag | null) => {
    if (!group) return;
    writeFlag(group.id, f);
    setFlag(f);
  };

  const haveControllers = snap.controllers.length > 0;
  const haveMembers = !!group && group.controllerIds.length > 0;
  const haveSteps = !!group && hasAnySteps(group);
  const haveLocation = snap.settings.latitude != null && snap.settings.longitude != null;

  const items: Item[] = [
    { title: 'Add your controllers', hint: 'The WLED boxes that run your lights.', done: haveControllers, action: { label: 'Add controllers', run: () => goto('controllers') } },
    group
      ? {
          title: 'Choose the controllers for this group',
          hint: 'They all play the same preset number at the same moment.',
          done: haveMembers,
          action: haveControllers ? { label: 'Choose controllers', run: () => props.onEditMembers?.() } : undefined,
        }
      : {
          title: 'Make a show group',
          hint: 'The controllers that play together, such as everything in the front yard.',
          done: false,
          action: haveControllers ? { label: 'New show group', run: () => props.onNewGroup?.() } : undefined,
        },
    {
      title: 'Add the steps',
      hint: 'Which presets play, and for how long. You can import a WLED playlist.',
      done: haveSteps,
      action: haveMembers ? { label: 'Go to the steps', run: showSteps } : undefined,
    },
  ];
  // Only sunset and sunrise need it; a new group starts on them.
  if (!group || usesSun(group)) {
    items.push({ title: 'Set your location', hint: 'For the time of sunset and sunrise.', done: haveLocation, action: { label: 'Open Settings', run: () => goto('settings') } });
  }
  const ready = items.every((i) => i.done);
  items.push({
    title: 'Turn the conductor on',
    hint: 'If it is show time now, the show starts right away.',
    done: !!group?.enabled,
    action: group && ready ? { label: 'Turn it on', run: () => void run(() => patch(`/api/groups/${group.id}`, { enabled: true })) } : undefined,
  });

  const allDone = ready && !!group?.enabled;
  useEffect(() => {
    if (!ready && flag === null) save('open');
    else if (allDone && flag === 'open') save(null);
  }, [ready, allDone, flag]);

  // A finished group that was only turned off (for the summer, say) doesn't need the list back.
  if (group && (flag === 'hidden' || allDone || (ready && flag !== 'open'))) return null;

  const next = items.find((i) => !i.done && i.action);
  return (
    <div class="card setup">
      <div class="card-head">
        <div>
          <h2>{group ? `Finish setting up ${group.name}` : 'Set up your first show'}</h2>
          <div class="muted small">
            {items.filter((i) => i.done).length} of {items.length} done
          </div>
        </div>
        {group && (
          <button class="btn ghost sm" onClick={() => save('hidden')}>
            Hide
          </button>
        )}
      </div>
      <ol>
        {items.map((i) => (
          <li key={i.title} class={i.done ? 'done' : ''}>
            <span class="tick">{i.done && <Icon name="check" size={14} />}</span>
            <div class="what">
              <div class="title">
                {i.title}
                {i.done && <span class="sr-only"> (done)</span>}
              </div>
              {!i.done && <div class="muted small">{i.hint}</div>}
            </div>
            {!i.done && i.action && (
              <button class={`btn sm ${i === next ? 'primary' : ''}`} disabled={busy} onClick={i.action.run}>
                {i.action.label}
              </button>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}

/** Bring the steps card into view and move the keyboard there. */
function showSteps() {
  const el = document.getElementById('steps');
  el?.scrollIntoView({ block: 'start' });
  el?.focus({ preventScroll: true });
}
