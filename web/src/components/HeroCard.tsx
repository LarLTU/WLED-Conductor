import { Icon } from '../icons';
import { useState } from 'preact/hooks';
import { hasAnySteps, stepsOf } from '../../../shared/seasons';
import { NO_LOCATION, type Group, type GroupRuntime, type Snapshot } from '../../../shared/types';
import { patch, post } from '../api';
import { presetName, type PresetRow } from '../model';
import { appZoneOf, Dialog, fmtAgo, fmtClock, fmtDur, fmtWhen, IntInput, Switch, useAction } from '../ui';
import { dateIn, dayPhrase, fmtDay, setNight } from './NightsCard';
import { useNow } from '../api';

/** What the group is doing, in a word or two. */
function stateLabel(group: Group, rt: GroupRuntime | undefined): string {
  switch (rt?.phase ?? 'off') {
    case 'show':
      // Show hours, but no steps to play now.
      if (rt?.stepIndex == null) return hasAnySteps(group) ? 'Nothing to play' : "Can't start yet";
      return 'Running';
    case 'rehearsal':
      return 'Rehearsal';
    case 'hold':
      return rt?.hold?.stopped ? 'Stopped' : 'Paused';
    case 'disabled':
      return 'Off';
    case 'empty':
      return 'No controllers';
    default:
      if (!hasAnySteps(group) || (rt?.problem && !rt.nextStart)) return "Can't start yet";
      return group.schedule.mode === 'manual' ? 'Stopped' : 'Waiting for showtime';
  }
}

export function HeroCard(props: { group: Group; rt: GroupRuntime | undefined; snap: Snapshot; presets: Map<number, PresetRow>; onEditMembers: () => void }) {
  const { group, rt, snap, presets } = props;
  const now = useNow(1000);
  const { busy, run } = useAction();
  const [rehearsing, setRehearsing] = useState(false);
  const act = (action: string, extra: Record<string, unknown> = {}, ok?: string) =>
    run(() => post(`/api/groups/${group.id}/actions`, { action, ...extra }), ok);

  const phase = rt?.phase ?? 'off';
  const steps = stepsOf(group, rt?.seasonId);
  const season = group.seasons.find((x) => x.id === rt?.seasonId);
  const step = rt?.stepIndex != null ? steps[rt.stepIndex] : null;
  const remaining = rt?.stepEndsAt ? (new Date(rt.stepEndsAt).getTime() - now) / 1000 : 0;
  // A rehearsal gives every step the same short time.
  const stepLen = phase === 'rehearsal' ? (rt?.rehearsal?.stepSec ?? 1) : (step?.duration ?? 1);
  const pct = step ? Math.min(100, Math.max(0, (1 - remaining / stepLen) * 100)) : 0;
  const heroClass = (phase === 'show' && step) || phase === 'hold' || phase === 'off' || phase === 'rehearsal' ? phase : '';
  const canRehearse = hasAnySteps(group) && (phase === 'show' || phase === 'off' || phase === 'hold');
  // One-off nights: skip the next show, run tonight's longer, and undo a skip.
  const onSchedule = group.schedule.mode === 'sun' || group.schedule.mode === 'times';
  const zone = appZoneOf(snap);
  const today = dateIn(now, zone);
  const nextDate = rt?.nextStart ? dateIn(Date.parse(rt.nextStart), zone) : null;
  const canSkip = onSchedule && phase === 'off' && !!nextDate;
  const canExtend = onSchedule && phase === 'show' && !!rt?.windowEnd && !!rt.windowStart;
  // Skipped nights from today up to the next show, so a skip can be taken back from here.
  const skipped = onSchedule ? (group.exceptions ?? []).filter((e) => e.off && e.date >= today && (!nextDate || e.date < nextDate)).slice(0, 3) : [];

  /** Stopped with the group's end preset on, instead of the lights off. */
  const endPreset = rt?.hold?.endPreset ?? null;
  /** What a rehearsal goes back to. */
  const endsLit = rt?.hold?.stopped ? endPreset !== null : group.offAction.type === 'preset';
  const after = endsLit ? 'Then the end preset comes on' : 'Then the lights go off';
  const rehearsalEnds = rt?.hold ? `${after} and the group stays ${rt.hold.stopped ? 'stopped' : 'paused'}.` : rt?.inShow ? 'Then the show carries on.' : `${after} until the next show.`;

  let title = '';
  let sub = '';
  if (phase === 'show') {
    title = step ? presetName(step.presetId, presets) : hasAnySteps(group) ? 'No steps for today' : 'No steps yet';
    sub = step ? `Step ${rt!.stepIndex! + 1} of ${steps.length} · preset ${step.presetId} · ${fmtDur(remaining)} left` : 'Add steps below';
  } else if (phase === 'rehearsal') {
    title = step ? presetName(step.presetId, presets) : 'Rehearsal';
    const ends = rt?.rehearsal ? Math.max(0, (Date.parse(rt.rehearsal.endsAt) - now) / 1000) : 0;
    sub = step ? `Step ${rt!.stepIndex! + 1} of ${steps.length} · preset ${step.presetId} · ${fmtDur(remaining)} left · rehearsal ends in ${fmtDur(ends)}` : '';
  } else if (phase === 'off') {
    if (!hasAnySteps(group)) {
      title = 'No steps yet';
      sub = 'Add at least one step below, so there is something to play.';
    } else if (rt?.nextStart) {
      title = `Next show ${fmtWhen(rt.nextStart, now)}`;
      sub = rt.nextStop ? `Runs until ${fmtWhen(rt.nextStop, now)}` : '';
    } else if (rt?.problem) {
      title = 'No show planned';
      sub = 'You can still start it by hand.';
    } else {
      title = group.schedule.mode === 'manual' ? 'Starts when you press Start' : 'Lights off';
    }
  } else if (phase === 'hold' && rt?.hold?.stopped) {
    title = endPreset !== null ? `End preset: ${presetName(endPreset, presets)}` : 'Lights off';
    sub = `Since ${fmtClock(rt.hold.since)}. ${endPreset !== null ? 'It stays on' : 'The lights stay off'} until ${onSchedule && rt.nextStart ? 'the next show starts' : 'you start the show or press Resume'}.`;
  } else if (phase === 'hold') {
    title = rt?.hold?.reason ?? 'Paused';
    const timer = rt?.hold?.resumesAt;
    const showEnd = rt?.hold?.endsAt;
    const ends =
      timer && (!showEnd || timer < showEnd)
        ? `, and resumes on its own ${fmtWhen(timer, now)}`
        : showEnd
          ? ` until this show ends ${fmtWhen(showEnd, now)}. Then ${group.offAction.type === 'preset' ? 'its end preset runs' : 'the lights go off'}`
          : onSchedule
            ? ', and resumes on its own when the next show starts'
            : ' until you press Resume';
    sub = `Since ${fmtClock(rt?.hold?.since)}. The conductor isn't touching the lights${ends}.`;
  } else if (phase === 'disabled') {
    title = 'The conductor is off';
    sub = 'It leaves these controllers alone. Turn it on when the show is set up.';
  } else {
    title = 'Add controllers to this group';
  }

  const lightsOffButton = (
    <button class="btn danger" disabled={busy} onClick={() => act('lights-off')} title={onSchedule ? 'Turn every controller off until the next show' : 'Turn every controller off until you start the show or press Resume'}>
      <Icon name="stop" /> Lights off
    </button>
  );

  return (
    <div class={`card hero ${heroClass}`} id="show-card" tabIndex={-1}>
      <div class="hero-top">
        <div style={{ minWidth: 0 }}>
          <div class="phase">
            <span class={`dot ${phase === 'show' && step ? 'ok pulse' : phase === 'rehearsal' ? 'accent pulse' : phase === 'hold' && !rt?.hold?.stopped ? 'warn' : ''}`} />
            {stateLabel(group, rt)}
            {rt?.playingManually && <span class="badge accent">started by hand</span>}
            {season && (phase === 'show' || phase === 'off' || phase === 'rehearsal') && <span class="badge">{season.name}</span>}
          </div>
          <div class="now-playing">{title}</div>
          {sub && <div class="muted">{sub}</div>}
          {phase === 'show' && rt?.windowEnd && <div class="muted small">Show runs until {fmtWhen(rt.windowEnd, now)}</div>}
          {phase === 'show' && !rt?.windowEnd && rt?.playingManually && <div class="muted small">Runs until you press Stop</div>}
          {skipped.map((e) => (
            <div class="muted small" key={e.date}>
              No show {dayPhrase(e.date, today)} (skipped).{' '}
              <button class="link" disabled={busy} onClick={() => run(() => setNight(group.id, e.date, null), 'The show is back on')}>
                Undo
              </button>
            </div>
          ))}
          {phase === 'rehearsal' && (
            <div class="muted small">{rehearsalEnds}</div>
          )}
        </div>
        <Switch
          checked={group.enabled}
          disabled={busy}
          label={<span class="small">Conductor {group.enabled ? 'on' : 'off'}</span>}
          onChange={(v) => run(() => patch(`/api/groups/${group.id}`, { enabled: v }))}
        />
      </div>

      {rt?.problem && (
        <div class="notice warn" style={{ marginTop: '12px', position: 'relative' }}>
          <Icon name="warn" />
          <span>
            {rt.problem} {rt.problem.includes(NO_LOCATION) && <a href="#settings">Open Settings</a>}
          </span>
        </div>
      )}

      {(phase === 'show' || phase === 'rehearsal') && step && (
        <div class="progress" aria-hidden="true">
          <div style={{ width: `${pct}%` }} />
        </div>
      )}

      {group.enabled && group.controllerIds.length > 0 && (
        <div class="transport">
          {phase === 'show' && (
            <>
              <button class="btn" disabled={busy} onClick={() => act('prev')} title="Previous step">
                <Icon name="prev" /> Prev
              </button>
              <button class="btn" disabled={busy} onClick={() => act('next')} title="Next step">
                Next <Icon name="next" />
              </button>
              <button class="btn" disabled={busy} onClick={() => act('start', {}, 'Restarted from step 1')}>
                <Icon name="restart" /> Restart
              </button>
              {canExtend && (
                <button class="btn" disabled={busy} onClick={() => act('extend', { minutes: 30 }, 'Tonight\'s show runs 30 minutes longer')} title="Run tonight's show 30 minutes longer (once for tonight; the schedule stays as it is)">
                  +30 min
                </button>
              )}
              <button class="btn" disabled={busy} onClick={() => act('hold')} title="Stop controlling the lights so you can test">
                <Icon name="pause" /> Pause
              </button>
              <button class="btn danger" disabled={busy} onClick={() => act('stop')}>
                <Icon name="stop" /> Stop
              </button>
            </>
          )}
          {phase === 'off' && (
            <button class="btn primary big" disabled={busy || !hasAnySteps(group)} onClick={() => act('start')}>
              <Icon name="play" fill /> Start show now
            </button>
          )}
          {canSkip && (
            <button class="btn" disabled={busy} onClick={() => act('skip-night', { start: rt!.nextStart }, `No show ${dayPhrase(nextDate!, today)}`)} title="No show that night; the schedule stays as it is">
              {skipLabel(nextDate!, today)}
            </button>
          )}
          {phase === 'rehearsal' && (
            <>
              <button class="btn" disabled={busy} onClick={() => act('prev')} title="Previous step">
                <Icon name="prev" /> Prev
              </button>
              <button class="btn" disabled={busy} onClick={() => act('next')} title="Next step">
                Next <Icon name="next" />
              </button>
              <button class="btn danger" disabled={busy} onClick={() => act('rehearse-end', {}, 'Rehearsal ended')}>
                <Icon name="stop" /> End rehearsal
              </button>
            </>
          )}
          {phase === 'hold' && rt?.hold?.stopped && (
            <>
              <button class="btn primary big" disabled={busy || !hasAnySteps(group)} onClick={() => act('start')}>
                <Icon name="play" fill /> Start show now
              </button>
              <button class="btn" disabled={busy} onClick={() => act('resume')} title={onSchedule ? 'Let the schedule run the lights again' : 'Let the conductor run the lights again'}>
                Resume
              </button>
              {endPreset !== null && lightsOffButton}
            </>
          )}
          {phase === 'hold' && !rt?.hold?.stopped && (
            <>
              <button class="btn primary big" disabled={busy} onClick={() => act('resume')}>
                <Icon name="play" fill /> Resume
              </button>
              {lightsOffButton}
            </>
          )}
          {canRehearse && (
            <button class="btn" disabled={busy} onClick={() => setRehearsing(true)} title="Play every step for a few seconds to check each preset on every controller">
              Rehearse…
            </button>
          )}
        </div>
      )}

      {rehearsing && <RehearseDialog group={group} rt={rt} onClose={() => setRehearsing(false)} />}

      <div class="members">
        {group.controllerIds.map((cid) => {
          const c = snap.controllers.find((x) => x.id === cid);
          const st = snap.statuses[cid];
          const inSync = rt?.inSync[cid];
          let dot = 'bad';
          let label = '';
          if (!st?.online) label = `Offline · seen ${fmtAgo(st?.lastSeen, now)}`;
          else if (st.wrongDevice) {
            label = 'A different controller answers at its address';
            dot = 'warn';
          } else if (!st.state) label = 'Connecting…';
          else {
            const ps = st.state.ps > 0 ? `${st.state.ps} · ${st.presets.find((p) => p.id === st.state!.ps)?.name ?? ''}` : st.state.fxName ?? 'Custom';
            label = rt?.notes?.[cid] ?? (st.state.on ? ps : 'Off');
            dot = phase === 'show' || phase === 'rehearsal' ? (inSync ? 'ok' : 'warn pulse') : 'ok';
          }
          return (
            <div class="member" key={cid} title={(phase === 'show' || phase === 'rehearsal') && st?.online && !inSync ? (rt?.notes?.[cid] ?? 'Syncing…') : undefined}>
              <span class={`dot ${dot}`} />
              <div style={{ minWidth: 0 }}>
                <div class="name">{c?.name ?? 'Unknown'}</div>
                <div class="sub">{label}</div>
              </div>
            </div>
          );
        })}
        <button class="member btn" style={{ justifyContent: 'center', minHeight: '54px' }} onClick={props.onEditMembers}>
          {group.controllerIds.length ? 'Edit controllers' : '+ Add controllers'}
        </button>
      </div>
    </div>
  );
}

/** Pick which steps to rehearse and how long each plays. */
function RehearseDialog(props: { group: Group; rt: GroupRuntime | undefined; onClose: () => void }) {
  const { group, rt } = props;
  const withSteps = group.seasons.filter((s) => s.steps.length > 0);
  const playing = rt?.seasonId && withSteps.some((s) => s.id === rt.seasonId) ? rt.seasonId : null;
  const [seasonId, setSeasonId] = useState<string | null>(playing);
  const [stepSec, setStepSec] = useState(15);
  const { busy, run } = useAction();
  const count = stepsOf(group, seasonId).length;
  const sec = Math.min(300, Math.max(5, stepSec || 15));
  const start = async () => {
    const ok = await run(() => post(`/api/groups/${group.id}/actions`, { action: 'rehearse', seasonId, stepSec: sec }), 'Rehearsal started');
    if (ok) props.onClose();
  };
  return (
    <Dialog title="Rehearse the show" onClose={props.onClose}>
      <div class="stack">
        <div class="muted small">
          Plays every step once on all of this group's controllers, so you can check each preset on every prop (in daylight, say). Afterwards the group goes
          back to what it was doing: the show carries on where it would have been, or the lights go off.
        </div>
        {withSteps.length > 0 && (
          <label class="field">
            Steps
            <select value={seasonId ?? ''} onChange={(e) => setSeasonId((e.target as HTMLSelectElement).value || null)}>
              <option value="">Everyday steps</option>
              {withSteps.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        )}
        <label class="field">
          Seconds per step
          <IntInput value={stepSec} min={5} max={300} label="Seconds per step" onChange={setStepSec} />
        </label>
        <div class="row between">
          <span class="muted small">
            {count} step{count === 1 ? '' : 's'} · about {fmtDur(count * sec)}
          </span>
          <button class="btn primary" disabled={busy || count === 0} onClick={start}>
            <Icon name="play" fill /> Start rehearsal
          </button>
        </div>
      </div>
    </Dialog>
  );
}

/** "Skip tonight", "Skip tomorrow" or "Skip Fri, Dec 12" (by calendar date, so clock changes don't matter). */
function skipLabel(date: string, today: string): string {
  const day = fmtDay(date, today);
  return day === 'Today' ? 'Skip tonight' : day === 'Tomorrow' ? 'Skip tomorrow' : `Skip ${day}`;
}
