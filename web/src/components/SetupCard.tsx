import { hasAnySteps } from '../../../shared/seasons';
import { hasLocation, readyToRun, usesSun } from '../../../shared/setup';
import type { Group, Snapshot } from '../../../shared/types';
import { patch } from '../api';
import type { TabId } from '../app';
import { Icon } from '../icons';
import { toastError, unsavedEdits, useAction } from '../ui';

interface Item {
  title: string;
  hint: string;
  done: boolean;
  /** Left out while an earlier step has to come first. */
  action?: { label: string; run: () => void };
}

/**
 * What is left to do before a show can run, ticked off from the setup itself.
 * Without a group it is the Shows page's welcome.
 */
export function SetupCard(props: { snap: Snapshot; group?: Group; goto: (tab: TabId) => void; onNewGroup?: () => void; onEditMembers?: () => void }) {
  const { snap, group, goto } = props;
  const { busy, run } = useAction();
  if (group?.setupDone) return null;

  // Both take the card away, and the button with it: move the keyboard to the show card.
  const finish = async (body: Partial<Group>, message?: string) => {
    if (await run(() => patch(`/api/groups/${group!.id}`, body), message)) document.getElementById('show-card')?.focus({ preventScroll: true });
  };
  const turnOn = () => {
    const list = unsavedEdits();
    if (list) toastError(new Error(`Save your changes to ${list} first.`));
    else void finish({ enabled: true }, 'The conductor is on');
  };
  const haveControllers = snap.controllers.length > 0;
  const haveMembers = !!group && group.controllerIds.length > 0;
  const haveSteps = !!group && hasAnySteps(group);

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
    items.push({ title: 'Set your location', hint: 'For the time of sunset and sunrise.', done: hasLocation(snap.settings), action: { label: 'Open Settings', run: () => goto('settings') } });
  }
  items.push({
    title: 'Turn the conductor on',
    hint: turnOnHint(group),
    done: !!group?.enabled,
    action: group && readyToRun(group, snap.settings) ? { label: 'Turn it on', run: turnOn } : undefined,
  });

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
          <button class="btn ghost sm" disabled={busy} onClick={() => void finish({ setupDone: true })}>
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

/** What turning the conductor on does to the lights. */
function turnOnHint(group: Group | undefined): string {
  if (!group) return 'It then runs the show on its schedule.';
  const off = group.offAction.type === 'preset' ? 'the end preset plays' : 'the lights go off';
  if (group.schedule.mode === 'always') return 'The show starts right away.';
  if (group.schedule.mode === 'manual') return `Until you press Start, ${off}.`;
  return `Check the schedule first. At show time the show starts right away; until then, ${off}.`;
}

/** Bring the steps card into view and move the keyboard there. */
function showSteps() {
  const el = document.getElementById('steps');
  el?.scrollIntoView({ block: 'start' });
  el?.focus({ preventScroll: true });
}
