import { Icon } from '../icons';
import { useEffect, useState } from 'preact/hooks';
import type { Snapshot } from '../../../shared/types';
import { get, patch } from '../api';
import { fmtWhen, toast, useAction } from '../ui';

export function SettingsPage({ snap }: { snap: Snapshot }) {
  const [lat, setLat] = useState(snap.settings.latitude?.toString() ?? '');
  const [lon, setLon] = useState(snap.settings.longitude?.toString() ?? '');
  const [from, setFrom] = useState(snap.controllers[0]?.id ?? '');
  const { busy, run } = useAction();

  useEffect(() => {
    setLat(snap.settings.latitude?.toString() ?? '');
    setLon(snap.settings.longitude?.toString() ?? '');
  }, [snap.settings.latitude, snap.settings.longitude]);

  // Accept a comma as the decimal separator (54,68), as many keyboards type it.
  const parse = (s: string) => (s.trim() === '' ? null : Number(s.trim().replace(',', '.')));
  const latN = parse(lat);
  const lonN = parse(lon);
  const latBad = latN !== null && !(Number.isFinite(latN) && Math.abs(latN) <= 90);
  const lonBad = lonN !== null && !(Number.isFinite(lonN) && Math.abs(lonN) <= 180);
  const error = latBad ? 'Latitude must be a number from -90 to 90.' : lonBad ? 'Longitude must be a number from -180 to 180.' : (latN === null) !== (lonN === null) ? 'Enter both latitude and longitude.' : '';
  const dirty = latN !== snap.settings.latitude || lonN !== snap.settings.longitude;

  return (
    <div class="stack" style={{ gap: 18, maxWidth: 760 }}>
      <div class="card">
        <div class="card-head">
          <div>
            <h2>Location</h2>
            <div class="muted small">Used to work out sunset and sunrise for “Sunset → sunrise” schedules.</div>
          </div>
        </div>
        <div class="stack">
          <div class="row">
            <label class="field">
              Latitude
              <input type="text" inputMode="decimal" placeholder="40.71" value={lat} onInput={(e) => setLat((e.target as HTMLInputElement).value)} />
            </label>
            <label class="field">
              Longitude
              <input type="text" inputMode="decimal" placeholder="-74.01" value={lon} onInput={(e) => setLon((e.target as HTMLInputElement).value)} />
            </label>
            <button
              class="btn primary"
              style={{ alignSelf: 'flex-end' }}
              disabled={busy || !dirty || !!error}
              onClick={() => run(() => patch('/api/settings', { latitude: latN, longitude: lonN }), latN === null ? 'Location cleared' : 'Location saved')}
            >
              Save
            </button>
          </div>
          {error && dirty && <div class="notice bad">{error}</div>}
          {snap.controllers.length > 0 && (
            <div class="row tight">
              <span class="muted small">Or copy it from a controller's Time & Macros settings:</span>
              <select value={from} onChange={(e) => setFrom((e.target as HTMLSelectElement).value)}>
                {snap.controllers.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <button
                class="btn sm"
                disabled={busy || !from}
                onClick={() =>
                  run(async () => {
                    const loc = await get<{ latitude: number; longitude: number }>(`/api/controllers/${from}/location`);
                    setLat(String(loc.latitude));
                    setLon(String(loc.longitude));
                    toast('Copied. Check it, then press Save.');
                  })
                }
              >
                Copy
              </button>
            </div>
          )}
          {snap.sun ? (
            <div class="notice">
              <Icon name="sun" /> Sunset {fmtWhen(snap.sun.sunset)} · sunrise {fmtWhen(snap.sun.sunrise)}
            </div>
          ) : (
            <div class="notice warn">No location set yet.</div>
          )}
        </div>
      </div>

      <div class="card">
        <h2 style={{ marginBottom: 10 }}>Running the conductor</h2>
        <div class="stack small muted">
          <div>
            Server time zone: <b class="mono">{snap.server.timezone}</b>. Set times and the clock in the activity log use it. In Docker, set it with{' '}
            <span class="mono">TZ=America/New_York</span>.
          </div>
          <div>
            For the smoothest shows, set each controller's <b>boot preset</b> to your “Off” preset (Config → LED Preferences) and remove any WLED timers that
            start the playlist. The conductor turns the show on and off. A controller that reboots mid-show is put back on the right scene within a
            second or two of coming back online.
          </div>
          <div>Version {snap.server.version}</div>
        </div>
      </div>
    </div>
  );
}
