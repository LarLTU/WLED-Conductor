import { Icon } from '../icons';
import type { ComponentChildren } from 'preact';
import { useRef, useState } from 'preact/hooks';
import type { AlertSettings, EnergySettings, MqttSettings, Settings, Snapshot } from '../../../shared/types';

interface TelegramChat {
  id: string;
  name: string;
  type: string;
}
import { DEFAULT_ENERGY } from '../../../shared/power';
import { MASKED, needsPasswordAgain } from '../../../shared/mask';
import { TELEGRAM_TOKEN, telegramUrl } from '../../../shared/telegram';
import { get, patch, post } from '../api';
import { appZoneOf, Collapse, fmtWhen, IntInput, okToLeave, reloadNow, Switch, toast, useAction, useFields, zoneMismatch } from '../ui';

const patchSettings = (body: Partial<Settings>) => patch<Settings>('/api/settings', body);

/** Before saving a location or time zone: if that would start a show right now, ask. */
async function okToStart(patchBody: Partial<Settings>): Promise<boolean> {
  const { starts } = await post<{ starts: string[] }>('/api/settings/check', patchBody);
  if (starts.length === 0) return true;
  const which = new Intl.ListFormat('en').format(starts.map((n) => `“${n}”`));
  return confirm(`Saving this starts ${which} right away and turns the lights on, because it is show time there now.\n\nSave and start?`);
}

/** Every IANA zone the browser knows, plus UTC and the saved zone if missing. */
function zoneList(saved: string | null): string[] {
  let zones: string[] = [];
  try {
    zones = Intl.supportedValuesOf('timeZone');
  } catch {
    // very old browser: only the saved zone and UTC
  }
  const set = new Set(zones);
  set.add('UTC');
  if (saved) set.add(saved);
  return [...set].sort();
}

function TimeZoneCard({ snap }: { snap: Snapshot }) {
  const { busy, run } = useAction();
  const saved = snap.settings.timezone;
  const zone = appZoneOf(snap);
  const mismatch = zoneMismatch(zone);
  const save = (tz: string | null) =>
    run(async () => {
      if (!(await okToStart({ timezone: tz }))) return;
      await patchSettings({ timezone: tz });
      toast(`Time zone set to ${tz ?? snap.server.timezone}`);
    });

  return (
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Time zone</h2>
          <div class="muted small">Used for “Set times” schedules and for every time shown in this app. Sunset and sunrise don't depend on it.</div>
        </div>
      </div>
      <div class="stack">
        <label class="field">
          Time zone
          <select value={saved ?? ''} disabled={busy} onChange={(e) => {
            const select = e.target as HTMLSelectElement;
            void save(select.value || null);
            select.value = saved ?? ''; // until the saved value comes back, in case it isn't saved
          }}>
            <option value="">Server's time zone ({snap.server.timezone})</option>
            {zoneList(saved).map((z) => (
              <option key={z} value={z}>
                {z.replace(/_/g, ' ')}
              </option>
            ))}
          </select>
        </label>
        {mismatch ? (
          <div class="notice warn">
            <span style={{ flex: 1 }}>
              {mismatch.text} Set times and the times shown here use {zone}.
            </span>
            {mismatch.browser !== saved && (
              <button class="btn sm" disabled={busy} onClick={() => save(mismatch.browser)}>
                Use {mismatch.browser}
              </button>
            )}
          </div>
        ) : null}
        {!saved && (
          <div class="muted small">
            The server's time zone comes from <span class="mono">TZ</span> in Docker (for example <span class="mono">TZ=America/New_York</span>) or the
            machine's own setting.
          </div>
        )}
      </div>
    </div>
  );
}

const FORMATS: { id: AlertSettings['format']; label: string; hint: string; placeholder: string }[] = [
  { id: 'ntfy', label: 'ntfy', hint: 'A topic on ntfy.sh or your own ntfy server. Install the ntfy app and subscribe to the same topic.', placeholder: 'https://ntfy.sh/my-lights-alerts' },
  { id: 'telegram', label: 'Telegram', hint: '', placeholder: '' },
  { id: 'discord', label: 'Discord', hint: 'A channel webhook: Channel settings → Integrations → Webhooks → Copy URL.', placeholder: 'https://discord.com/api/webhooks/…' },
  {
    id: 'json',
    label: 'JSON webhook',
    hint: 'Posts {"title", "message", "level"} as JSON. Works with Home Assistant webhook triggers and most automation tools.',
    placeholder: 'http://homeassistant.local:8123/api/webhook/wled-alerts',
  },
];

const CHAT_KIND: Record<string, string> = { private: 'private chat', group: 'group', supergroup: 'group', channel: 'channel' };

/** Typing replaces a hidden value as a whole; part of it can't be edited. */
const selectHidden = (e: Event) => {
  const input = e.target as HTMLInputElement;
  if (input.value.includes(MASKED)) input.select();
};

/** The alert settings, always in the same order, to compare them. */
const alertFields = ({ url, format, chatId, afterMinutes, summary }: AlertSettings): AlertSettings => ({ url, format, chatId, afterMinutes, summary });
const mqttFields = ({ url, username, password, prefix, homeAssistant }: MqttSettings): MqttSettings => ({ url, username, password, prefix, homeAssistant });

function AlertsCard({ snap }: { snap: Snapshot }) {
  const saved = snap.settings.alerts;
  const savedTelegram = saved.format === 'telegram';
  const [a, setA] = useState<AlertSettings>(saved);
  // Kept apart, so switching formats back and forth doesn't mix up a webhook address and a bot token.
  const [url, setUrl] = useState(savedTelegram ? '' : (saved.url ?? ''));
  // The browser never gets the saved token, only that there is one.
  const [token, setToken] = useState(savedTelegram && saved.url ? MASKED : '');
  const [chats, setChats] = useState<TelegramChat[] | null>(null);
  const { busy, run } = useAction();

  /** Goes up when the card is filled, maybe with another bot: the answer to an older Find chat ID isn't used for it. */
  const filled = useRef(0);
  /** What the card was last filled with: newer than `saved` right after a save. */
  const base = useRef(saved);
  const fill = (to: AlertSettings) => {
    setA(to);
    setUrl(to.format === 'telegram' ? '' : (to.url ?? ''));
    setToken(to.format === 'telegram' && to.url ? MASKED : '');
    // Chats found for another bot (an imported setup, a save in another tab) don't belong to this one.
    setChats(null);
    filled.current++;
    base.current = to;
  };
  const telegram = a.format === 'telegram';
  const tok = token.trim();
  // The chat ID only counts for Telegram; a half-typed one left behind on another format isn't saved.
  const next: AlertSettings = telegram ? { ...a, url: tok ? telegramUrl(tok) : null, chatId: a.chatId.trim() } : { ...a, url: url.trim() || null, chatId: base.current.chatId };
  const [dirty, saveFields] = useFields('the alerts', alertFields(saved), snap.settings, alertFields(next), fill);
  // Switching format and saving with nothing filled in would quietly drop the old address and turn alerts off.
  const switchedEmpty = !next.url && !!base.current.url && next.format !== base.current.format;
  const badToken = !!tok && tok !== MASKED && !TELEGRAM_TOKEN.test(tok);
  const fmt = FORMATS.find((f) => f.id === a.format) ?? FORMATS[0];

  const findChats = () =>
    run(async () => {
      const started = filled.current;
      const r = await post<{ chats: TelegramChat[] }>('/api/alerts/telegram/chats', tok === MASKED ? {} : { token: tok });
      if (started !== filled.current) throw new Error('The alerts were changed elsewhere meanwhile. Press Find chat ID again.');
      setChats(r.chats);
      if (r.chats.length === 1) setA((cur) => ({ ...cur, chatId: r.chats[0].id }));
    });

  return (
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Alerts</h2>
          <div class="muted small">Get a message on your phone when a controller drops out during a show or the show can't run, and again when it's fixed.</div>
        </div>
      </div>
      <fieldset class="stack" disabled={busy}>
        <div class="segmented" role="radiogroup" aria-label="Send alerts to">
          {FORMATS.map((f) => (
            <button key={f.id} role="radio" aria-checked={a.format === f.id} class={a.format === f.id ? 'on' : ''} onClick={() => setA((cur) => ({ ...cur, format: f.id }))}>
              {f.label}
            </button>
          ))}
        </div>
        {telegram ? (
          <>
            <label class="field">
              Bot token
              <input
                type="text"
                autocomplete="off"
                spellcheck={false}
                class="mono"
                placeholder="123456789:AAH…"
                value={token}
                onFocus={selectHidden}
                onInput={(e) => {
                  setToken((e.target as HTMLInputElement).value);
                  setChats(null);
                }}
              />
            </label>
            {badToken && (
              <div class="notice warn">
                <span>That doesn't look like a bot token. It's a number, a colon and about 35 letters and digits, such as 123456789:AAH…</span>
              </div>
            )}
            <label class="field">
              Chat ID
              <div class="row tight">
                <input
                  type="text"
                  autocomplete="off"
                  spellcheck={false}
                  class="mono"
                  placeholder="123456789"
                  style={{ flex: 1 }}
                  value={a.chatId}
                  onInput={(e) => setA((cur) => ({ ...cur, chatId: (e.target as HTMLInputElement).value }))}
                />
                <button class="btn" disabled={busy || !tok || badToken} title={tok ? undefined : 'Enter the bot token first'} onClick={findChats}>
                  Find chat ID
                </button>
              </div>
            </label>
            {chats && chats.length === 0 && (
              <div class="notice warn">
                <span>Your bot hasn't had any messages in the last 24 hours. Open it in Telegram, press Start or send it any message (or add it to a group), then press Find chat ID again.</span>
              </div>
            )}
            {chats && chats.length > 0 && (
              <div class="row tight" style={{ flexWrap: 'wrap' }}>
                {/* Anyone can message a bot: always show whose chat it is before it's saved. */}
                <span class="muted small">{chats.length === 1 ? 'Found:' : 'Send alerts to:'}</span>
                {chats.map((c) => (
                  <button key={c.id} class={`btn sm${a.chatId === c.id ? ' primary' : ''}`} onClick={() => setA((cur) => ({ ...cur, chatId: c.id }))}>
                    {c.name} <span class="muted">({CHAT_KIND[c.type] ?? c.type})</span>
                  </button>
                ))}
              </div>
            )}
            <div class="muted small">
              In Telegram, message <span class="mono">@BotFather</span>, send <span class="mono">/newbot</span> and paste the token it gives you. Then
              open your new bot and press Start (or add it to a group), and press Find chat ID. Check that the chat found is yours. Problems and the test
              alert make a sound; “fixed” messages and reports arrive silently. Leave the token empty to turn alerts off.
            </div>
          </>
        ) : (
          <>
            <label class="field">
              Address
              <input type="url" placeholder={fmt.placeholder} value={url} onFocus={selectHidden} onInput={(e) => setUrl((e.target as HTMLInputElement).value)} />
            </label>
            <div class="muted small">
              {fmt.hint} For a protected server, put the user name and password in the address (https://user:password@…). Leave the address empty to
              turn alerts off.
            </div>
          </>
        )}
        <label class="field">
          Alert when a controller has been offline or out of step for
          <div class="row tight">
            <IntInput filled={filled.current} min={1} max={120} value={a.afterMinutes} onChange={(n) => setA((cur) => ({ ...cur, afterMinutes: n }))} />
            <span class="muted">minutes during a show</span>
          </div>
        </label>
        <Switch checked={a.summary} onChange={(v) => setA((cur) => ({ ...cur, summary: v }))} label="Also send a short report when each show ends" />
        <div class="row tight">
          <button
            class="btn primary"
            disabled={busy || !dirty || switchedEmpty || (telegram && badToken)}
            title={switchedEmpty ? (telegram ? 'Enter the bot token first' : 'Enter the address first') : undefined}
            onClick={() =>
              // A new address or token comes back hidden.
              run(() => saveFields(async () => alertFields((await patchSettings({ alerts: next })).alerts)), next.url ? 'Alerts saved' : 'Alerts turned off')
            }>
            Save
          </button>
          <button class="btn" disabled={busy || dirty || !saved.url} title={dirty ? 'Save first' : undefined} onClick={() => run(() => post('/api/alerts/test', {}), 'Test alert sent')}>
            Send a test alert
          </button>
        </div>
      </fieldset>
    </div>
  );
}

/** What a folded card says on its right: that it has unsaved edits, or its state. */
const CardState = (props: { edited?: boolean; children: ComponentChildren }) =>
  props.edited ? <span class="badge warn">Not saved</span> : <span class="muted small">{props.children}</span>;

function MqttCard({ snap }: { snap: Snapshot }) {
  const saved = snap.settings.mqtt;
  const [m, setM] = useState<MqttSettings>(saved);
  /** What the fields were last filled with: newer than `saved` right after a save. */
  const [base, setBase] = useState<MqttSettings>(saved);
  const { busy, run } = useAction();
  const [dirty, saveFields] = useFields('the MQTT settings', mqttFields(saved), snap.settings, mqttFields(m), (to) => {
    setM(to);
    setBase(to);
  });
  const status = snap.mqtt;
  const passwordAgain = m.password === MASKED && needsPasswordAgain(m.url, base);
  const example = snap.groups[0] ? `${m.prefix}/${snap.groups[0].id}/set` : `${m.prefix}/<group id>/set`;

  return (
    <Collapse
      title="Home Assistant / MQTT"
      right={
        <CardState edited={dirty}>
          {!saved.url ? 'Off' : status.connected ? <span class="badge ok">Connected</span> : status.error ? <span class="badge bad">Not connected</span> : 'Connecting…'}
        </CardState>
      }
    >
      <fieldset class="stack" disabled={busy}>
        <div class="muted small">Control and watch the shows from Home Assistant or anything else that speaks MQTT.</div>
        <label class="field">
          Broker address
          <input
            type="text"
            placeholder="mqtt://192.168.1.10:1883"
            value={m.url ?? ''}
            onFocus={selectHidden}
            onInput={(e) => setM((cur) => ({ ...cur, url: (e.target as HTMLInputElement).value.trim() || null }))}
          />
        </label>
        <div class="row">
          <label class="field">
            User name
            <input type="text" autoComplete="off" value={m.username} onInput={(e) => setM((cur) => ({ ...cur, username: (e.target as HTMLInputElement).value }))} />
          </label>
          <label class="field">
            Password
            <input
              type="password"
              autoComplete="new-password"
              value={m.password}
              onFocus={selectHidden}
              onInput={(e) => setM((cur) => ({ ...cur, password: (e.target as HTMLInputElement).value }))}
            />
          </label>
          <label class="field">
            Topic prefix
            <input type="text" value={m.prefix} onInput={(e) => setM((cur) => ({ ...cur, prefix: (e.target as HTMLInputElement).value.trim() }))} />
          </label>
        </div>
        {passwordAgain && (
          <div class="notice warn">
            {base.url ? 'The saved password isn’t sent to a new broker address. Enter the password again' : 'To turn MQTT back on, enter the password again'}, or clear it if this
            broker needs none.
          </div>
        )}
        <Switch checked={m.homeAssistant} onChange={(v) => setM((cur) => ({ ...cur, homeAssistant: v }))} label="Add each group to Home Assistant automatically (MQTT discovery)" />
        {status.error && saved.url && !status.connected && <div class="notice bad">{status.error}</div>}
        <div class="muted small">
          Each group gets a Show switch, Pause, Resume and Next buttons, and status sensors. Other tools can send <span class="mono">start</span>,{' '}
          <span class="mono">stop</span>, <span class="mono">pause</span>, <span class="mono">resume</span>, <span class="mono">next</span> or{' '}
          <span class="mono">prev</span> to <span class="mono">{example}</span> and read <span class="mono">…/state</span>. Leave the address empty to turn
          MQTT off.
        </div>
        <div>
          <button class="btn primary" disabled={busy || !dirty || passwordAgain} title={passwordAgain ? 'Enter or clear the password first' : undefined} onClick={() =>
              // A new password comes back as "********" again.
              run(() => saveFields(async () => mqttFields((await patchSettings({ mqtt: m })).mqtt)), m.url ? 'MQTT saved' : 'MQTT turned off')
            }
          >
            Save
          </button>
        </div>
      </fieldset>
    </Collapse>
  );
}

/**
 * A number as typed, null when empty, or the text itself when it isn't a number from min to max.
 * A comma is fine as the decimal separator (54,68), as many keyboards type it.
 */
function readNumber(text: string, min: number, max: number): number | null | string {
  const t = text.trim();
  if (t === '') return null;
  const n = Number(t.replace(',', '.'));
  return Number.isFinite(n) && n >= min && n <= max ? n : text;
}

const energyFields = (e: EnergySettings = DEFAULT_ENERGY): EnergySettings => ({ price: e.price, currency: e.currency });

function EnergyCard({ snap }: { snap: Snapshot }) {
  const saved = energyFields(snap.settings.energy);
  const [price, setPrice] = useState(saved.price?.toString() ?? '');
  const [currency, setCurrency] = useState(saved.currency);
  const { busy, run } = useAction();
  const priceN = readNumber(price, 0, Infinity);
  const valid = typeof priceN !== 'string';
  const [dirty, saveFields] = useFields('the energy price', saved, snap.settings, { price: priceN, currency: currency.trim().toUpperCase() }, (to) => {
    setPrice(to.price?.toString() ?? '');
    setCurrency(to.currency);
  });
  return (
    <Collapse title="Energy use" right={<CardState edited={dirty}>{saved.price === null ? 'No price set' : `${saved.price} ${saved.currency} per kWh`}</CardState>}>
      <fieldset class="stack" disabled={busy}>
        <div class="muted small">An estimate of what each show uses, on the Activity tab and in the end-of-show report.</div>
        <div class="row">
          <label class="field">
            Price per kWh
            <input type="text" inputMode="decimal" placeholder="0.15" value={price} onInput={(e) => setPrice((e.target as HTMLInputElement).value)} />
          </label>
          <label class="field">
            Currency
            <input type="text" maxLength={3} placeholder="USD" value={currency} onInput={(e) => setCurrency((e.target as HTMLInputElement).value)} />
          </label>
        </div>
        <div class="muted small">
          The conductor adds up WLED's own power estimate for each controller while a show runs. WLED only reports it when its brightness limiter is on
          (Config → LED Preferences), and set each controller's LED voltage under Controllers → Edit (5 V unless changed). Leave the price empty to show
          energy without costs.
        </div>
        <div>
          <button
            class="btn primary"
            disabled={busy || !dirty || !valid}
            onClick={() =>
              // What was saved can differ from what was typed (rounded, or an empty currency).
              valid &&
              run(
                () => saveFields(async () => energyFields((await patchSettings({ energy: { price: priceN, currency: currency.trim() || 'USD' } })).energy)),
                'Energy price saved',
              )
            }
          >
            Save
          </button>
        </div>
      </fieldset>
    </Collapse>
  );
}

function AddressesCard({ snap }: { snap: Snapshot }) {
  const { busy, run } = useAction();
  const on = snap.settings.followMac !== false;
  return (
    <Collapse title="Controller addresses" right={<CardState>{on ? 'Followed when they change' : 'Not followed'}</CardState>}>
      <div class="stack">
        <div class="muted small">For when a router change or an expired DHCP lease gives a controller a new IP address.</div>
        <Switch
          checked={on}
          disabled={busy}
          onChange={(v) => run(() => patch('/api/settings', { followMac: v }), v ? 'Controllers will be followed to new addresses' : 'Controllers stay at the address you set')}
          label="Follow a missing controller to its new address"
        />
        <div class="muted small">
          When a controller added by IP address stops answering, the conductor looks for it by its MAC address (mDNS, and a scan of its old subnet after 2
          minutes, then less often). If it answers at another address, the conductor switches to that address and notes it in Activity. Controllers added by
          hostname are left alone. A DHCP reservation in your router is still the best way to keep addresses fixed.
        </div>
      </div>
    </Collapse>
  );
}

function SetupFileCard() {
  const { busy, run } = useAction();
  return (
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Setup file</h2>
          <div class="muted small">
            Download everything you set up here (controllers, groups, shows, schedules and settings) as one file, to keep a copy or move to another
            machine. It includes the alert address (or Telegram bot token) and MQTT password, so keep it somewhere private. Presets live on the controllers; back those up on
            the Controllers tab.
          </div>
        </div>
      </div>
      <div class="row">
        <a class="btn" href="/api/export" download>
          Download setup
        </a>
        <label class={`btn${busy ? ' disabled' : ''}`}>
          Import setup…
          <input
            type="file"
            accept=".json,application/json"
            style={{ display: 'none' }}
            disabled={busy}
            onChange={async (e) => {
              const input = e.target as HTMLInputElement;
              const file = input.files?.[0];
              input.value = '';
              if (!file) return;
              if (!confirm(`Replace this app's whole setup with “${file.name}”? A copy of the current setup is kept in the data folder first.`)) return;
              const content = await file.text();
              void run(async () => {
                const r = await post<{ controllers: number; groups: number; kept: string }>('/api/import', { content });
                toast(`Imported ${r.controllers} controllers and ${r.groups} groups. The old setup was kept as ${r.kept}.`);
              });
            }}
          />
        </label>
      </div>
    </div>
  );
}

const locationFields = ({ latitude, longitude }: Settings) => ({ latitude, longitude });

function LocationCard({ snap }: { snap: Snapshot }) {
  const saved = locationFields(snap.settings);
  const [lat, setLat] = useState(saved.latitude?.toString() ?? '');
  const [lon, setLon] = useState(saved.longitude?.toString() ?? '');
  const [from, setFrom] = useState(snap.controllers[0]?.id ?? '');
  const { busy, run } = useAction();

  const latN = readNumber(lat, -90, 90);
  const lonN = readNumber(lon, -180, 180);
  const error =
    typeof latN === 'string'
      ? 'Latitude must be a number from -90 to 90.'
      : typeof lonN === 'string'
        ? 'Longitude must be a number from -180 to 180.'
        : (latN === null) !== (lonN === null)
          ? 'Enter both latitude and longitude.'
          : '';
  const [dirty, saveFields] = useFields('the location', saved, snap.settings, { latitude: latN, longitude: lonN }, (to) => {
    setLat(to.latitude?.toString() ?? '');
    setLon(to.longitude?.toString() ?? '');
  });
  const save = () =>
    run(async () => {
      if (typeof latN === 'string' || typeof lonN === 'string') return;
      const body = { latitude: latN, longitude: lonN };
      const done = await saveFields(async () => ((await okToStart(body)) ? locationFields(await patchSettings(body)) : null));
      if (done) toast(latN === null ? 'Location cleared' : 'Location saved');
    });

  return (
    <div class="card">
      <div class="card-head">
        <div>
          <h2>Location</h2>
          <div class="muted small">Used to work out sunset and sunrise for “Sunset → sunrise” schedules.</div>
        </div>
      </div>
      <fieldset class="stack" disabled={busy}>
        <div class="row">
          <label class="field">
            Latitude
            <input type="text" inputMode="decimal" placeholder="40.71" value={lat} onInput={(e) => setLat((e.target as HTMLInputElement).value)} />
          </label>
          <label class="field">
            Longitude
            <input type="text" inputMode="decimal" placeholder="-74.01" value={lon} onInput={(e) => setLon((e.target as HTMLInputElement).value)} />
          </label>
          <button class="btn primary" style={{ alignSelf: 'flex-end' }} disabled={busy || !dirty || !!error} onClick={save}>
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
      </fieldset>
    </div>
  );
}

function RunningCard({ snap, passwordRequired }: { snap: Snapshot; passwordRequired: boolean }) {
  return (
    <div class="card">
      <h2 style={{ marginBottom: '10px' }}>Running the conductor</h2>
      <div class="stack small muted">
        <div>
          For the smoothest shows, set each controller's <b>boot preset</b> to your “Off” preset (Config → LED Preferences) and remove any WLED timers that
          start the playlist. The conductor turns the show on and off. A controller that reboots mid-show is put back on the right scene within a
          second or two of coming back online.
        </div>
        <div>
          {passwordRequired ? (
            <>
              The conductor asks for a password (set with <span class="mono">PASSWORD</span>).{' '}
              <button class="btn sm" onClick={() => okToLeave() && void post('/api/logout').then(reloadNow)}>
                Sign out
              </button>
            </>
          ) : (
            <>
              No password is set. Anyone on your network can use this page. To require one, set <span class="mono">PASSWORD</span> and restart.
            </>
          )}
        </div>
        <div>Version {snap.server.version}</div>
      </div>
    </div>
  );
}

/** A group of cards under a heading. */
function Part({ title, children }: { title: string; children: ComponentChildren }) {
  return (
    <section class="part" aria-label={title}>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export function SettingsPage({ snap, passwordRequired }: { snap: Snapshot; passwordRequired: boolean }) {
  return (
    <div class="settings">
      <Part title="Basics">
        <LocationCard snap={snap} />
        <TimeZoneCard snap={snap} />
      </Part>
      <Part title="Notifications">
        <AlertsCard snap={snap} />
      </Part>
      <Part title="Advanced">
        <MqttCard snap={snap} />
        <EnergyCard snap={snap} />
        <AddressesCard snap={snap} />
      </Part>
      <Part title="Backup and about">
        <SetupFileCard />
        <RunningCard snap={snap} passwordRequired={passwordRequired} />
      </Part>
    </div>
  );
}
