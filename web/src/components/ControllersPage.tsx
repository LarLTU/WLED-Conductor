import { Icon } from '../icons';
import { useEffect, useState } from 'preact/hooks';
import type { BackupEntry, ConfigAudit, ConfigCheck, Controller, ControllerStatus, Snapshot } from '../../../shared/types';
import { del, get, patch, post, useNow } from '../api';
import { atPowerLimit, DEFAULT_VOLTS, VOLT_CHOICES, watts } from '../../../shared/power';
import { groupOfController, wledUrl } from '../model';
import type { HealthHour } from '../../../shared/types';
import { HealthTrend } from './HealthTrend';
import { appZoneOf, Dialog, fmtAgo, fmtWhen, rgbCss, Slider, Switch, toast, useAction, useUnsavedFields } from '../ui';

export function ControllersPage({ snap }: { snap: Snapshot }) {
  const [adding, setAdding] = useState(false);
  const [backupsFor, setBackupsFor] = useState<Controller | null>(null);
  const [editing, setEditing] = useState<Controller | null>(null);
  // Health figures change hourly: read them when the page opens and every few minutes.
  const [trends, setTrends] = useState<Record<string, HealthHour[]> | null>(null);
  const tick = useNow(5 * 60_000);
  useEffect(() => {
    let live = true;
    get<Record<string, HealthHour[]>>('/api/controllers/trends')
      .then((t) => live && setTrends(t))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [tick, snap.controllers.length]);

  return (
    <>
      <div class="row between" style={{ marginBottom: '16px' }}>
        <div>
          <h2>Controllers</h2>
          <div class="muted small">
            {snap.controllers.length} added · {Object.values(snap.statuses).filter((s) => s.online && !s.wrongDevice).length} online
          </div>
        </div>
        <button class="btn primary" onClick={() => setAdding(true)}>
          + Add controller
        </button>
      </div>

      {snap.controllers.length === 0 ? (
        <div class="card empty">
          <div class="big">💡</div>
          <h2>No controllers yet</h2>
          <p class="muted">Add your WLED controllers by IP address, or pick them from the ones found on your network.</p>
          <button class="btn primary big" onClick={() => setAdding(true)}>
            Add controller
          </button>
        </div>
      ) : (
        <div class="ctl-grid">
          {snap.controllers.map((c) => (
            <ControllerCard key={c.id} c={c} st={snap.statuses[c.id]} snap={snap} trend={trends?.[c.id]} onBackups={() => setBackupsFor(c)} onEdit={() => setEditing(c)} />
          ))}
        </div>
      )}

      {adding && <AddDialog snap={snap} onClose={() => setAdding(false)} />}
      {backupsFor && <BackupsDialog c={backupsFor} onClose={() => setBackupsFor(null)} />}
      {editing && <EditDialog c={editing} onClose={() => setEditing(null)} />}
    </>
  );
}

function ControllerCard({ c, st, snap, trend, onBackups, onEdit }: { c: Controller; st: ControllerStatus | undefined; snap: Snapshot; trend: HealthHour[] | undefined; onBackups: () => void; onEdit: () => void }) {
  const now = useNow(5000);
  const { busy, run } = useAction();
  const group = groupOfController(snap, c.id);
  const rt = group ? snap.runtime[group.id] : null;
  const showLive = rt?.phase === 'show';
  const s = st?.state;
  const info = st?.info;
  const setState = (body: Record<string, unknown>) => run(() => post(`/api/controllers/${c.id}/state`, body));
  const preset = s && s.ps > 0 ? st?.presets.find((p) => p.id === s.ps) : undefined;
  const w = st?.online ? watts(info, c.volts) : null;
  const audit = snap.audit?.[c.id];
  const health = snap.health?.[c.id];
  const warns = audit?.checks.filter((x) => x.level === 'warn') ?? [];
  const [checking, setChecking] = useState(false);

  return (
    <div class="card ctl">
      <div class="ctl-head">
        <span class={`dot ${!st?.online ? 'bad' : st.wrongDevice ? 'warn' : 'ok'}`} style={{ marginTop: '7px' }} />
        <div class="grow" style={{ minWidth: 0 }}>
          <div class="ctl-title">{c.name}</div>
          <div class="ctl-meta">
            <a href={wledUrl(c.host)} target="_blank" rel="noreferrer">
              {c.host} <Icon name="ext" size={12} />
            </a>
            {info?.ver && <span>WLED {info.ver}</span>}
            {info?.leds ? <span>{info.leds} LEDs</span> : null}
            {st?.transport && <span title="How the conductor is connected">{st.transport === 'ws' ? 'live' : 'polling'}</span>}
            {w !== null && (
              <span title={`WLED's estimate at ${c.volts ?? DEFAULT_VOLTS} V (${info!.pwr} mA). Set the voltage in Edit.`}>
                {w < 10 ? w.toFixed(1) : Math.round(w)} W
              </span>
            )}
            {st?.online && atPowerLimit(info) && (
              <span class="badge warn" title={`WLED's brightness limiter is holding the lights back (budget ${info!.maxpwr} mA). Presets look dimmer than set.`}>
                at power limit
              </span>
            )}
          </div>
        </div>
        {group ? <span class="badge accent">{group.name}</span> : <span class="badge">no group</span>}
      </div>

      {st?.online && st.wrongDevice && (
        <div class="notice warn">
          <span>
            {st.wrongDevice}, so the conductor leaves it alone. If {c.name} moved, it is found by its MAC address. If {c.name} was replaced by this one,{' '}
            <button class="link" disabled={busy} onClick={() => run(() => patch(`/api/controllers/${c.id}`, { acceptDevice: true }), `${c.name} is now this controller`)}>
              use this controller
            </button>
            .
          </span>
        </div>
      )}

      {warns.length > 0 && (
        <div class="notice warn">
          <span>
            {warns.length === 1 ? 'A WLED setting can' : `${warns.length} WLED settings can`} upset the show: {warns.map((x) => lowerFirst(x.title)).join('; ')}.{' '}
            <button class="link" onClick={() => setChecking(true)}>
              Review
            </button>
          </span>
        </div>
      )}

      <div class="now-box">
        {!st?.online ? (
          <div>
            <div style={{ fontWeight: 600, color: 'var(--bad)' }}>Offline</div>
            <div class="muted small">
              Last seen {fmtAgo(st?.lastSeen, now)}
              {st?.error ? ` · ${st.error}` : ''}
            </div>
          </div>
        ) : !s ? (
          <div class="muted">Connecting…</div>
        ) : (
          <>
            <div class="swatches">
              {s.look.col.map((col, i) => (
                <span key={i} class="swatch" style={{ background: rgbCss(col) }} />
              ))}
            </div>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontWeight: 600 }}>{!s.on ? 'Off' : preset ? `${preset.id} · ${preset.name}` : 'No preset'}</div>
              <div class="muted small">
                {s.fxName ?? `Effect ${s.look.fx}`}
                {s.palName ? ` · ${s.palName}` : ''} · {s.segCount} segment{s.segCount === 1 ? '' : 's'}
              </div>
            </div>
          </>
        )}
      </div>

      {st?.online && s && !st.wrongDevice && (
        <div class="stack tight">
          <div class="row">
            <Switch checked={s.on} disabled={busy} onChange={(v) => setState({ on: v })} label={<span class="small">Power</span>} />
            <div class="grow">
              <Slider label="Brightness" value={s.bri} min={1} max={255} onCommit={(v) => setState({ bri: v })} />
            </div>
            <span class="muted small nowrap" style={{ width: '38px', textAlign: 'right' }}>
              {Math.round((s.bri / 255) * 100)}%
            </span>
          </div>
          {showLive && <div class="faint small">Changing this pauses the “{group!.name}” show until you resume it.</div>}
        </div>
      )}

      {health && (health.weakSignal || health.restarts24h >= 2) && (
        <div class="notice warn">
          {[health.weakSignal ? 'Its Wi-Fi signal is weak, so it may drop out' : null, health.restarts24h >= 2 ? `It restarted ${health.restarts24h} times in the last day (often the power supply or a connection)` : null]
            .filter(Boolean)
            .join('. ')}
          .
        </div>
      )}
      <HealthTrend hours={trend} timeZone={appZoneOf(snap)} now={now} />

      <div class="row tight" style={{ marginTop: 'auto' }}>
        <button class="btn sm" onClick={onBackups}>
          Backups
        </button>
        <button class="btn sm" disabled={busy || !st?.online} onClick={() => run(() => post(`/api/controllers/${c.id}/refresh-presets`), 'Presets reloaded')}>
          Reload presets
        </button>
        <button class="btn sm" onClick={() => setChecking(true)} title="Check this controller's own WLED settings for things that upset the show">
          WLED settings
          {warns.length > 0 && <span class="badge warn">{warns.length}</span>}
        </button>
        <span class="grow" />
        <button class="btn ghost sm" onClick={onEdit}>
          Edit
        </button>
      </div>
      {checking && <SettingsCheckDialog c={c} audit={audit} online={!!st?.online && !st.wrongDevice} showOn={showLive ? group!.name : null} onClose={() => setChecking(false)} />}
    </div>
  );
}

/** The controller's WLED settings that can upset the show, with one-click fixes. */
function SettingsCheckDialog({ c, audit, online, showOn, onClose }: { c: Controller; audit: ConfigAudit | undefined; online: boolean; showOn: string | null; onClose: () => void }) {
  const { busy, run } = useAction();
  const fixable = (audit?.checks ?? []).filter((x) => x.fix);
  const warnIds = () => new Set(fixable.filter((x) => x.level === 'warn').map((x) => x.id));
  const [picked, setPicked] = useState<Set<ConfigCheck['id']>>(warnIds);
  // A new check ticks what it newly found to fix.
  useEffect(() => setPicked(warnIds()), [audit?.at]);
  const toggle = (id: ConfigCheck['id']) =>
    setPicked((p) => {
      const n = new Set(p);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const chosen = fixable.filter((x) => picked.has(x.id));
  const restarts = chosen.some((x) => x.restart);
  const fix = async () => {
    const ok = await run(() => post(`/api/controllers/${c.id}/fix-settings`, { checks: chosen.map((x) => x.id) }), restarts ? `${c.name} is restarting with the new settings` : 'Fixed');
    if (ok) onClose();
  };
  return (
    <Dialog title={`${c.name}: WLED settings`} onClose={onClose}>
      <div class="stack">
        {!audit ? (
          <div class="muted small">{online ? 'Not checked yet.' : `${c.name} is offline, so its settings can't be read.`}</div>
        ) : audit.error ? (
          <div class="notice bad">Couldn't read its settings: {audit.error}</div>
        ) : audit.checks.length === 0 ? (
          <div class="muted">Nothing in its settings should upset the show.</div>
        ) : (
          <div class="list">
            {audit.checks.map((x) => (
              <label class="list-item" key={x.id} style={{ alignItems: 'flex-start', cursor: x.fix ? 'pointer' : 'default' }}>
                {x.fix ? <input type="checkbox" checked={picked.has(x.id)} onChange={() => toggle(x.id)} style={{ marginTop: '3px' }} /> : <span style={{ width: '13px' }} />}
                <div class="grow" style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }}>
                    {x.title} <span class={`badge ${x.level === 'warn' ? 'warn' : ''}`}>{x.level === 'warn' ? 'fix' : 'tip'}</span>
                  </div>
                  <div class="muted small">{x.detail}</div>
                  {x.fix && <div class="small">Fix: {x.fix.charAt(0).toLowerCase() + x.fix.slice(1)}.</div>}
                </div>
              </label>
            ))}
          </div>
        )}
        {restarts && (
          <div class="muted small">
            Changing its settings backs up cfg.json first (under Backups) and restarts it: its lights go out for a few seconds
            {showOn ? `, in the middle of the ${showOn} show that is on now,` : ','} then the conductor puts the show back.
          </div>
        )}
        <div class="row between">
          <span class="faint small">{audit ? `Checked ${fmtAgo(audit.at)}` : ''}</span>
          <div class="row tight">
            <button class="btn sm" disabled={busy || !online} onClick={() => run(() => post(`/api/controllers/${c.id}/check-settings`), 'Checked')}>
              Check again
            </button>
            {fixable.length > 0 && (
              <button class="btn primary sm" disabled={busy || !online || chosen.length === 0} onClick={fix}>
                Fix {chosen.length > 1 ? `these ${chosen.length}` : 'it'}
              </button>
            )}
          </div>
        </div>
      </div>
    </Dialog>
  );
}

function AddDialog({ snap, onClose }: { snap: Snapshot; onClose: () => void }) {
  const [host, setHost] = useState('');
  const [subnet, setSubnet] = useState(snap.discovery.subnets[0] ? `${snap.discovery.subnets[0]}.0/24` : '');
  const { busy, run } = useAction();
  const add = (h: string, name?: string) => run(() => post('/api/controllers', { host: h, name }), `Added ${name ?? h}`);
  const fresh = snap.discovered.filter((d) => !d.controllerId);

  return (
    <Dialog title="Add a controller" onClose={onClose} wide>
      <div class="stack" style={{ gap: '18px' }}>
        <form
          class="stack tight"
          onSubmit={async (e) => {
            e.preventDefault();
            if (await add(host.trim())) setHost('');
          }}
        >
          <label class="field">
            IP address or hostname
            <div class="row tight">
              <input
                type="text"
                class="grow"
                placeholder="192.168.1.50"
                value={host}
                onInput={(e) => setHost((e.target as HTMLInputElement).value)}
                autoFocus
                autoComplete="off"
                autoCapitalize="off"
                spellcheck={false}
              />
              <button class="btn primary" disabled={busy || !host.trim()}>
                Add
              </button>
            </div>
          </label>
          <div class="faint small">Give each controller a fixed IP (a DHCP reservation in your router) so the conductor can always find it.</div>
        </form>

        <div class="stack tight">
          <div class="row between">
            <h3>Found on your network</h3>
            <button class="btn ghost sm" disabled={busy} onClick={() => run(() => post('/api/discovery/rescan'), 'Looking again…')}>
              Look again
            </button>
          </div>
          {!snap.discovery.enabled && <div class="notice">Automatic discovery (mDNS) is turned off on this server. Use a subnet scan or add by IP.</div>}
          {fresh.length === 0 ? (
            <div class="muted small">
              {snap.discovered.length > 0 ? 'Every controller found has already been added.' : 'Nothing found yet. If the conductor runs in Docker, use host networking, or scan a subnet below.'}
            </div>
          ) : (
            <div class="list">
              {fresh.map((d) => (
                <div class="list-item" key={d.host}>
                  <span class="dot ok" />
                  <div class="grow" style={{ minWidth: 0 }}>
                    <div style={{ fontWeight: 600 }}>{d.name}</div>
                    <div class="muted small">
                      {d.host}
                      {d.ver ? ` · WLED ${d.ver}` : ''}
                      {d.leds ? ` · ${d.leds} LEDs` : ''}
                    </div>
                  </div>
                  <button class="btn sm primary" disabled={busy} onClick={() => add(d.host, d.name)}>
                    Add
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>

        <div class="stack tight">
          <h3>Scan a subnet</h3>
          <div class="row tight">
            <input type="text" class="grow" placeholder="192.168.1.0/24" value={subnet} onInput={(e) => setSubnet((e.target as HTMLInputElement).value)} />
            <button
              class="btn"
              disabled={busy || snap.discovery.scanning}
              onClick={() =>
                run(async () => {
                  const r = await post<{ found: number }>('/api/discovery/scan', { subnet });
                  toast(r.found ? `Found ${r.found} WLED controller${r.found === 1 ? '' : 's'}` : 'No WLED controllers answered on that subnet');
                })
              }
            >
              {snap.discovery.scanning ? 'Scanning…' : 'Scan'}
            </button>
          </div>
          <div class="faint small">Checks all 254 addresses for a WLED controller. Takes about 10 seconds.</div>
        </div>
      </div>
    </Dialog>
  );
}

function EditDialog({ c, onClose }: { c: Controller; onClose: () => void }) {
  const [name, setName] = useState(c.name);
  const [host, setHost] = useState(c.host);
  const [volts, setVolts] = useState(c.volts ?? DEFAULT_VOLTS);
  const unsaved = useUnsavedFields([name, host, volts], 'the controller');
  const { busy, run } = useAction();
  const voltOptions = VOLT_CHOICES.includes(volts) ? VOLT_CHOICES : [...VOLT_CHOICES, volts].sort((a, b) => a - b);
  return (
    <Dialog title={`Edit ${c.name}`} onClose={onClose} unsaved={unsaved} busy={busy}>
      <form
        class="stack"
        onSubmit={async (e) => {
          e.preventDefault();
          if (await run(() => patch(`/api/controllers/${c.id}`, { name, host, volts }), 'Saved')) onClose();
        }}
      >
        <label class="field">
          Name
          <input type="text" value={name} onInput={(e) => setName((e.target as HTMLInputElement).value)} />
        </label>
        <label class="field">
          IP address or hostname
          <input type="text" value={host} onInput={(e) => setHost((e.target as HTMLInputElement).value)} />
        </label>
        <label class="field">
          LED power supply voltage
          <select value={volts} onChange={(e) => setVolts(Number((e.target as HTMLSelectElement).value))}>
            {voltOptions.map((v) => (
              <option key={v} value={v}>
                {v} V
              </option>
            ))}
          </select>
          <span class="faint small">
            Turns WLED's current estimate into watts and energy use. WLED only reports it with its brightness limiter on (Config → LED Preferences →
            Automatic Brightness Limiter).
          </span>
        </label>
        <div class="row between">
          <button
            type="button"
            class="btn danger"
            disabled={busy}
            onClick={async () => {
              if (confirm(`Remove ${c.name} from the conductor? Nothing on the controller is changed, and its stored backups are kept.`)) {
                if (await run(() => del(`/api/controllers/${c.id}`), 'Controller removed')) onClose();
              }
            }}
          >
            Remove
          </button>
          <div class="row tight">
            <button type="button" class="btn ghost" onClick={onClose}>
              Cancel
            </button>
            <button class="btn primary" disabled={busy}>
              Save
            </button>
          </div>
        </div>
      </form>
    </Dialog>
  );
}

function BackupsDialog({ c, onClose }: { c: Controller; onClose: () => void }) {
  const [list, setList] = useState<BackupEntry[] | null>(null);
  const { busy, run } = useAction();
  const load = () => get<BackupEntry[]>(`/api/controllers/${c.id}/backups`).then(setList, () => setList([]));
  useEffect(() => void load(), []);

  const restore = (body: { backupId?: string; content?: string }, what: string) => {
    if (!confirm(`Replace ALL presets on ${c.name} with ${what}? The current presets are backed up first.`)) return;
    void run(async () => {
      await post(`/api/controllers/${c.id}/restore-presets`, body);
      await load();
    }, `Presets restored on ${c.name}`);
  };

  const restoreCfg = (b: BackupEntry) => {
    if (
      !confirm(
        `Replace ${c.name}'s own settings (Wi-Fi, LEDs, sync, everything in Config) with the backup from ${fmtWhen(b.at)}, then restart it?\n\n` +
          'Use this after a factory reset or a bad settings change. If the backup has a different Wi-Fi or IP setup, the controller may come back on another address. The current settings are backed up first.',
      )
    )
      return;
    void run(async () => {
      await post(`/api/controllers/${c.id}/restore-cfg`, { backupId: b.id });
      await load();
    }, `Settings restored on ${c.name}; it is restarting`);
  };

  return (
    <Dialog title={`Backups · ${c.name}`} onClose={onClose} wide>
      <div class="stack">
        <p class="muted" style={{ margin: 0 }}>
          The conductor keeps copies of this controller's <span class="mono">presets.json</span> (presets) and <span class="mono">cfg.json</span> (its own
          settings). It takes one when you add the controller, before every restore, once a day, and shortly after presets are saved. Identical copies
          are skipped, and the newest 30 of each are kept.
        </p>
        <div class="row">
          <button
            class="btn primary"
            disabled={busy}
            onClick={() =>
              run(async () => {
                const r = await post<{ saved: string[] }>(`/api/controllers/${c.id}/backups`);
                toast(r.saved.length ? `Saved ${r.saved.join(' and ')}` : 'Nothing changed since the last backup');
                await load();
              })
            }
          >
            Back up now
          </button>
          <label class="btn">
            Restore presets from file…
            <input
              type="file"
              accept=".json,application/json"
              style={{ display: 'none' }}
              onChange={async (e) => {
                const input = e.target as HTMLInputElement;
                const file = input.files?.[0];
                input.value = '';
                if (file) restore({ content: await file.text() }, `“${file.name}”`);
              }}
            />
          </label>
        </div>
        {list === null ? (
          <div class="muted">Loading…</div>
        ) : list.length === 0 ? (
          <div class="muted">No backups yet.</div>
        ) : (
          <div class="list">
            {list.map((b) => (
              <div class="list-item" key={b.id}>
                <span class={`badge ${b.kind === 'presets' ? 'accent' : ''}`}>{b.kind === 'presets' ? 'presets' : 'settings'}</span>
                <div class="grow">
                  <div>{fmtWhen(b.at)}</div>
                  <div class="faint small">{(b.size / 1024).toFixed(1)} KB</div>
                </div>
                <a class="btn sm" href={`/api/controllers/${c.id}/backups/${b.id}`} download>
                  Download
                </a>
                {b.kind === 'presets' ? (
                  <button class="btn sm" disabled={busy} onClick={() => restore({ backupId: b.id }, `the backup from ${fmtWhen(b.at)}`)}>
                    Restore
                  </button>
                ) : (
                  <button class="btn sm" disabled={busy} onClick={() => restoreCfg(b)}>
                    Restore
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}

/** "Sends its changes" from "Sends its changes", leaving "WLED …" alone. */
const lowerFirst = (t: string) => t.replace(/^[A-Z](?![A-Z])/, (ch) => ch.toLowerCase());
