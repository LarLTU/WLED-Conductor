import { Icon } from '../icons';
import { hasAnySteps, stepsOf } from '../../../shared/seasons';
import type { Group, GroupRuntime, Snapshot } from '../../../shared/types';
import { patch, post } from '../api';
import { presetName, type PresetRow } from '../model';
import { fmtAgo, fmtClock, fmtDur, fmtWhen, Switch, useAction } from '../ui';
import { useNow } from '../api';

const PHASE_LABEL: Record<GroupRuntime['phase'], string> = {
  show: 'Show running',
  off: 'Waiting for showtime',
  hold: 'On hold',
  disabled: 'Conductor paused',
  empty: 'No controllers',
};

export function HeroCard(props: { group: Group; rt: GroupRuntime | undefined; snap: Snapshot; presets: Map<number, PresetRow>; onEditMembers: () => void }) {
  const { group, rt, snap, presets } = props;
  const now = useNow(1000);
  const { busy, run } = useAction();
  const act = (action: string, extra: Record<string, unknown> = {}, ok?: string) =>
    run(() => post(`/api/groups/${group.id}/actions`, { action, ...extra }), ok);

  const phase = rt?.phase ?? 'off';
  const steps = stepsOf(group, rt?.seasonId);
  const season = group.seasons.find((x) => x.id === rt?.seasonId);
  const step = rt?.stepIndex != null ? steps[rt.stepIndex] : null;
  const remaining = rt?.stepEndsAt ? (new Date(rt.stepEndsAt).getTime() - now) / 1000 : 0;
  const pct = step ? Math.min(100, Math.max(0, (1 - remaining / step.duration) * 100)) : 0;
  const heroClass = phase === 'show' ? 'show' : phase === 'hold' ? 'hold' : phase === 'off' ? 'off' : '';

  let title = '';
  let sub = '';
  if (phase === 'show') {
    title = step ? presetName(step.presetId, presets) : 'No steps yet';
    sub = step ? `Step ${rt!.stepIndex! + 1} of ${steps.length} · preset ${step.presetId} · ${fmtDur(remaining)} left` : 'Add steps below';
  } else if (phase === 'off') {
    title = rt?.nextStart ? `Next show ${fmtWhen(rt.nextStart, now)}` : group.schedule.mode === 'manual' ? 'Starts when you press Start' : 'Lights off';
    sub = rt?.nextStart && rt.nextStop ? `Runs until ${fmtWhen(rt.nextStop, now)}` : '';
  } else if (phase === 'hold') {
    title = rt?.hold?.reason ?? 'On hold';
    const autoResume = group.schedule.mode === 'sun' || group.schedule.mode === 'times';
    const timer = rt?.hold?.resumesAt;
    const ends = timer
      ? `, and resumes on its own ${fmtWhen(timer, now)}`
      : autoResume
        ? ', and resumes on its own when the next show starts'
        : ' until you press Resume';
    sub = `Since ${fmtClock(rt?.hold?.since)}. The conductor isn't touching the lights${ends}.`;
  } else if (phase === 'disabled') {
    title = 'Hands off';
    sub = 'The conductor is leaving these controllers alone. Turn it on when the show is set up.';
  } else {
    title = 'Add controllers to this group';
  }

  return (
    <div class={`card hero ${heroClass}`}>
      <div class="hero-top">
        <div style={{ minWidth: 0 }}>
          <div class="phase">
            <span class={`dot ${phase === 'show' ? 'ok pulse' : phase === 'hold' ? 'warn' : ''}`} />
            {PHASE_LABEL[phase]}
            {rt?.playingManually && <span class="badge accent">started by hand</span>}
            {season && (phase === 'show' || phase === 'off') && <span class="badge">{season.name}</span>}
          </div>
          <div class="now-playing">{title}</div>
          {sub && <div class="muted">{sub}</div>}
          {phase === 'show' && rt?.windowEnd && <div class="muted small">Show runs until {fmtWhen(rt.windowEnd, now)}</div>}
          {phase === 'show' && !rt?.windowEnd && rt?.playingManually && <div class="muted small">Runs until you press Stop</div>}
        </div>
        <Switch
          checked={group.enabled}
          disabled={busy}
          label={<span class="small">Conductor {group.enabled ? 'on' : 'off'}</span>}
          onChange={(v) => run(() => patch(`/api/groups/${group.id}`, { enabled: v }))}
        />
      </div>

      {rt?.problem && (
        <div class="notice warn" style={{ marginTop: 12, position: 'relative' }}>
          <Icon name="warn" /> {rt.problem}
        </div>
      )}

      {phase === 'show' && step && (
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
          {phase === 'hold' && (
            <>
              <button class="btn primary big" disabled={busy} onClick={() => act('resume')}>
                <Icon name="play" fill /> Resume
              </button>
              <button class="btn danger" disabled={busy} onClick={() => act('stop')}>
                <Icon name="stop" /> Lights off
              </button>
            </>
          )}
        </div>
      )}

      <div class="members">
        {group.controllerIds.map((cid) => {
          const c = snap.controllers.find((x) => x.id === cid);
          const st = snap.statuses[cid];
          const inSync = rt?.inSync[cid];
          let dot = 'bad';
          let label = '';
          if (!st?.online) label = `Offline · seen ${fmtAgo(st?.lastSeen, now)}`;
          else if (!st.state) label = 'Connecting…';
          else {
            const ps = st.state.ps > 0 ? `${st.state.ps} · ${st.presets.find((p) => p.id === st.state!.ps)?.name ?? ''}` : st.state.fxName ?? 'Custom';
            label = rt?.notes?.[cid] ?? (st.state.on ? ps : 'Off');
            dot = phase === 'show' ? (inSync ? 'ok' : 'warn pulse') : 'ok';
          }
          return (
            <div class="member" key={cid} title={phase === 'show' && st?.online && !inSync ? (rt?.notes?.[cid] ?? 'Syncing…') : undefined}>
              <span class={`dot ${dot}`} />
              <div style={{ minWidth: 0 }}>
                <div class="name">{c?.name ?? 'Unknown'}</div>
                <div class="sub">{label}</div>
              </div>
            </div>
          );
        })}
        <button class="member btn" style={{ justifyContent: 'center', minHeight: 54 }} onClick={props.onEditMembers}>
          {group.controllerIds.length ? 'Edit controllers' : '+ Add controllers'}
        </button>
      </div>
    </div>
  );
}
