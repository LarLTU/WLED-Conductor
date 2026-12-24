import { useEffect, useRef, useState } from 'preact/hooks';
import { post, useLive, useNow } from './api';
import { ActivityPage } from './components/ActivityPage';
import { ControllersPage } from './components/ControllersPage';
import { SettingsPage } from './components/SettingsPage';
import { ShowsPage } from './components/ShowsPage';
import { appZoneOf, okToLeave, setDisplayZone, Toasts, zoneMismatch } from './ui';

const TABS = [
  { id: 'shows', label: 'Shows' },
  { id: 'controllers', label: 'Controllers' },
  { id: 'activity', label: 'Activity' },
  { id: 'settings', label: 'Settings' },
] as const;
export type TabId = (typeof TABS)[number]['id'];

const fromHash = (): TabId => {
  const h = location.hash.replace('#', '');
  return (TABS.find((t) => t.id === h)?.id ?? 'shows') as TabId;
};

function SignIn({ onDone }: { onDone: () => void }) {
  const [pw, setPw] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <form
      class="card"
      style={{ maxWidth: '380px', margin: '40px auto' }}
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setError('');
        try {
          await post('/api/login', { password: pw });
          onDone();
        } catch (err) {
          setError((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <h2 style={{ marginBottom: '12px' }}>Sign in</h2>
      <div class="stack">
        <label class="field">
          Password
          <input type="password" autoFocus autoComplete="current-password" value={pw} onInput={(e) => setPw((e.target as HTMLInputElement).value)} />
        </label>
        {error && <div class="notice bad">{error}</div>}
        <button class="btn primary" type="submit" disabled={busy || !pw}>
          Sign in
        </button>
      </div>
    </form>
  );
}

/** The current time in the show's time zone, with the zone's short name when the browser is on another zone. */
function HeaderClock({ zone }: { zone: string }) {
  const now = useNow(1000);
  const minute = now - (now % 60_000);
  const mismatch = zoneMismatch(zone) !== null;
  let day: string;
  let time: string;
  try {
    const d = new Date(minute);
    day = d.toLocaleDateString([], { weekday: 'short', timeZone: zone });
    time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: zone, timeZoneName: mismatch ? 'short' : undefined });
  } catch {
    return null; // a zone this browser doesn't know
  }
  return (
    <time class="clock" dateTime={new Date(minute).toISOString()} title={`Show time (${zone})`}>
      <span class="clock-day">{day} </span>
      {time}
    </time>
  );
}

export function App() {
  const { snap, status, passwordRequired, reconnect } = useLive();
  const [tab, setTab] = useState<TabId>(fromHash());

  const shown = useRef(tab);
  const show = (t: TabId) => {
    shown.current = t;
    setTab(t);
  };

  useEffect(() => {
    // Each history entry gets a number, to find the way back when the user decides to stay.
    const numberOf = () => (history.state as { n?: number } | null)?.n;
    let at = numberOf() ?? 0;
    history.replaceState({ n: at }, '');
    // The address has already changed: by goto, Back, Forward, a link or typing.
    const on = () => {
      const next = fromHash();
      const n = numberOf();
      if (next !== shown.current && !okToLeave()) {
        if (n === undefined) history.replaceState({ n: at + 1 }, ''); // a new entry, one ahead: Forward can reach it later
        history.go(at - (n ?? at + 1));
        return;
      }
      at = n ?? at + 1;
      if (n === undefined) history.replaceState({ n: at }, '');
      if (next !== shown.current) show(next);
    };
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  const goto = (t: TabId) => {
    if (t === shown.current || !okToLeave()) return;
    show(t);
    location.hash = t;
  };

  if (snap) setDisplayZone(appZoneOf(snap));
  const offline = snap ? snap.controllers.filter((c) => !snap.statuses[c.id]?.online).length : 0;

  return (
    <div class="app">
      <header class="topbar">
        <div class="brand">
          <img src="/icon.svg" alt="" />
          <span>WLED Conductor</span>
        </div>
        <nav class="tabs" aria-label="Sections">
          {TABS.map((t) => (
            <button key={t.id} class={`tab ${tab === t.id ? 'active' : ''}`} aria-current={tab === t.id ? 'page' : undefined} onClick={() => goto(t.id)}>
              {t.label}
              {t.id === 'controllers' && offline > 0 && (
                <span class="badge bad" style={{ marginLeft: '6px' }}>
                  {offline}
                </span>
              )}
            </button>
          ))}
        </nav>
        {snap && <HeaderClock zone={appZoneOf(snap)} />}
        <div class="live" title={status === 'live' ? 'Connected to the conductor' : 'Reconnecting to the conductor…'}>
          <span class={`dot ${status === 'live' ? 'ok' : status === 'down' ? 'bad pulse' : 'warn pulse'}`} />
          <span class="live-label">{status === 'live' ? 'Live' : status === 'down' ? 'Reconnecting…' : status === 'sign-in' ? 'Signed out' : 'Connecting…'}</span>
        </div>
      </header>

      {status === 'sign-in' ? (
        <SignIn onDone={reconnect} />
      ) : !snap ? (
        <div class="card empty">
          <div class="muted">{status === 'down' ? "Can't reach the conductor server. Retrying…" : 'Loading…'}</div>
        </div>
      ) : (
        <main>
          {snap.server.notice && (
            <div class="notice bad" style={{ marginBottom: '16px' }}>
              <span style={{ flex: 1 }}>{snap.server.notice}</span>
              <button class="btn sm" onClick={() => void post('/api/notice/dismiss', {}).catch(() => {})}>
                Dismiss
              </button>
            </div>
          )}
          {tab === 'shows' && <ShowsPage snap={snap} goto={goto} />}
          {tab === 'controllers' && <ControllersPage snap={snap} />}
          {tab === 'activity' && <ActivityPage snap={snap} connected={status === 'live'} />}
          {tab === 'settings' && <SettingsPage snap={snap} passwordRequired={passwordRequired} />}
        </main>
      )}
      <footer class="foot">
        WLED Conductor{snap ? ` ${snap.server.version}` : ''} · by Larry Sinkevicius ·{' '}
        <a href="https://github.com/LarLTU/WLED-Conductor" target="_blank" rel="noopener noreferrer">
          GitHub
        </a>
      </footer>
      <Toasts />
    </div>
  );
}
