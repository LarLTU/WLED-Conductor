// Failure alerts: post to ntfy, Discord, Telegram or any JSON webhook (Home
// Assistant and others) when something goes wrong during a show, and again when
// it's fixed.
//
//   - a controller offline for N minutes during a show
//   - a controller online but not showing the show for N minutes
//   - a group whose schedule can't run (no location, bad times)
//   - anything logged as an error (save failures and the like)
//   - optionally, a short report when each show ends

import type { EventEmitter } from 'node:events';
import type { AlertSettings, Group, LogEntry, ShowRecord } from '../shared/types.js';
import type { EngineSource } from './history.js';
import { showReport } from './history.js';
import type { EventLog } from './log.js';
import { appZone } from './schedule.js';
import { TELEGRAM_API, TELEGRAM_TOKEN } from '../shared/telegram.js';
import type { Store } from './store.js';

export interface AlertMessage {
  title: string;
  message: string;
  /** problem = something needs attention, ok = it's fixed, info = test or report */
  level: 'problem' | 'ok' | 'info';
  /** Make a sound even though it isn't a problem (the test alert), where the service can choose. */
  sound?: boolean;
}

export type AlertSender = (cfg: AlertSettings, m: AlertMessage) => Promise<void>;

/** The same error alert is sent at most this often. */
const ERROR_COOLDOWN_MS = 60 * 60_000;
/** A problem must stay gone this long before it counts as fixed, so a flapping controller still alerts. */
const CLEAR_AFTER_MS = 60_000;

interface DeviceSource {
  get(id: string): { online: boolean } | undefined;
  nameOf(id: string): string;
}

/**
 * A problem being watched, keyed "problem:<group id>", "offline:<controller id>"
 * or "sync:<controller id>". Alerted ones are saved, so a problem that was
 * already alerted before a restart isn't alerted again after it.
 */
interface Watch {
  since: number;
  alerted: boolean;
  /** When the problem was last seen gone (it is cleared after CLEAR_AFTER_MS). */
  goodSince?: number;
  /** The group it was seen in. */
  groupId: string;
}

export class Alerts {
  private watch = new Map<string, Watch>();
  private errorSentAt = new Map<string, number>();
  private failing = false;

  constructor(
    private store: Store,
    private devices: DeviceSource,
    private engine: EngineSource,
    private log: EventLog,
    private history: EventEmitter,
    private sender: AlertSender = postAlert,
  ) {
    // Problems alerted before a restart: keep them alerted, so they aren't sent again.
    for (const [key, a] of Object.entries(store.data.alerted ?? {})) {
      const since = Date.parse(a.since);
      if (Number.isFinite(since)) this.watch.set(key, { since, alerted: true, groupId: a.groupId });
    }
  }

  start() {
    this.engine.on('tick', this.onTick);
    this.log.on('entry', this.onEntry);
    this.history.on('ended', this.onEnded);
  }

  stop() {
    this.engine.off('tick', this.onTick);
    this.log.off('entry', this.onEntry);
    this.history.off('ended', this.onEnded);
  }

  private get cfg(): AlertSettings {
    return this.store.data.settings.alerts;
  }

  private onTick = (now: Date) => {
    if (!this.cfg.url) {
      this.watch.clear();
      if (Object.keys(this.store.data.alerted ?? {}).length) this.store.update((d) => (d.alerted = {}));
      return;
    }
    const t = now.getTime();
    const limit = this.cfg.afterMinutes * 60_000;
    const mins = `${this.cfg.afterMinutes} minute${this.cfg.afterMinutes === 1 ? '' : 's'}`;
    const rt = this.engine.runtime();
    const seen = new Set<string>();
    const bad = (key: string, groupId: string, after: number, msg: AlertMessage) => {
      seen.add(key);
      let w = this.watch.get(key);
      if (!w) this.watch.set(key, (w = { since: t, alerted: false, groupId }));
      // Moved to another group: its "fixed" message is about the new group, also after a restart.
      // (Only once it has left the old one, so a controller listed in two groups can't flip it every tick.)
      const id = key.slice(key.indexOf(':') + 1);
      if (w.groupId !== groupId && !this.store.data.groups.find((x) => x.id === w!.groupId)?.controllerIds.includes(id)) {
        w.groupId = groupId;
        const saved = this.store.data.alerted?.[key];
        if (saved) this.store.update(() => (saved.groupId = groupId));
      }
      w.goodSince = undefined;
      if (!w.alerted && t - w.since >= after) {
        w.alerted = true;
        const watch = w;
        // Saved once delivered, so an alert that couldn't be sent is sent again after a restart.
        this.send(msg, () => {
          if (this.watch.get(key) !== watch || !watch.alerted) return; // cleared meanwhile
          const since = new Date(watch.since).toISOString();
          this.store.update((d) => ((d.alerted ??= {})[key] = { since, groupId: watch.groupId }));
        });
      }
    };

    for (const g of this.store.data.groups) {
      const r = rt[g.id];
      if (!r) continue;
      if (g.enabled && r.problem && (g.schedule.mode === 'sun' || g.schedule.mode === 'times')) {
        // A problem with one season's times while the show still runs on other dates isn't "can't run".
        const runs = r.phase === 'show' || !!r.nextStart;
        bad(`problem:${g.id}`, g.id, 0, { title: `${g.name}: ${runs ? 'schedule problem' : "the show can't run"}`, message: r.problem, level: 'problem' });
      }
      if (r.phase === 'rehearsal') {
        // A rehearsal interrupts the show for a few minutes: keep watching its problems as they were.
        for (const [key, w] of this.watch) if (w.groupId === g.id && !key.startsWith('problem:')) seen.add(key);
        continue;
      }
      if (r.phase !== 'show') continue;
      for (const id of g.controllerIds) {
        const name = this.devices.nameOf(id);
        if (!this.devices.get(id)?.online) {
          bad(`offline:${id}`, g.id, limit, { title: `${name} is offline`, message: `${name} has been offline for ${mins} during the ${g.name} show.`, level: 'problem' });
        } else if (r.inSync[id] === false) {
          const note = r.notes[id] ? ` (${r.notes[id]})` : '';
          bad(`sync:${id}`, g.id, limit, { title: `${name} is out of step`, message: `${name} hasn't been showing the ${g.name} show for ${mins}${note}.`, level: 'problem' });
        }
      }
    }

    for (const [key, w] of this.watch) {
      if (seen.has(key)) continue;
      w.goodSince ??= t;
      if (t - w.goodSince < CLEAR_AFTER_MS) continue;
      this.watch.delete(key);
      if (!w.alerted) continue;
      if (Object.hasOwn(this.store.data.alerted ?? {}, key)) this.store.update((d) => delete d.alerted![key]);
      const msg = this.recovery(key, w.groupId);
      if (msg) this.send(msg);
    }
  };

  /** The "it's fixed" message for a problem that has cleared, or null to clear it silently. */
  private recovery(key: string, groupId: string): AlertMessage | null {
    const [kind, id] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
    const g = this.store.data.groups.find((x) => x.id === groupId);
    if (kind === 'problem') {
      // Only "fixed" if the group still runs on a schedule; not when it was turned off or deleted.
      const ok = g && g.enabled && (g.schedule.mode === 'sun' || g.schedule.mode === 'times') && !this.engine.runtime()[g.id]?.problem;
      return ok ? { title: `${g.name}: schedule fixed`, message: 'The schedule problem is gone.', level: 'ok' } : null;
    }
    const name = this.devices.nameOf(id);
    if (kind === 'offline') return this.devices.get(id)?.online ? { title: `${name} is back online`, message: `${name} is back online.`, level: 'ok' } : null;
    if (kind === 'sync' && g) return this.inStep(g.id, id) ? { title: `${name} is back in step`, message: `${name} is showing the ${g.name} show again.`, level: 'ok' } : null;
    return null;
  }

  /** Whether a controller is online, in the group and showing its show right now. */
  private inStep(groupId: string, id: string): boolean {
    const g = this.store.data.groups.find((x) => x.id === groupId);
    const r = this.engine.runtime()[groupId];
    return !!g && g.controllerIds.includes(id) && r?.phase === 'show' && !!this.devices.get(id)?.online && r.inSync[id] === true;
  }

  /** Forget every watched problem (a new setup was imported); ongoing ones are noticed afresh. */
  reset() {
    this.watch.clear();
  }

  /** Alert about a problem found before alerts started (a setup restored from its backup copy). */
  startupNotice(msg: string | null) {
    if (msg && this.cfg.url) this.send({ title: 'WLED Conductor: setup restored', message: msg, level: 'problem' });
  }

  private onEntry = (e: LogEntry) => {
    if (e.level !== 'error' || !this.cfg.url) return;
    // Key on the first line only: stack traces differ between otherwise identical errors.
    const key = e.msg.split('\n')[0].slice(0, 200);
    const last = this.errorSentAt.get(key) ?? 0;
    if (Date.now() - last < ERROR_COOLDOWN_MS) return;
    if (this.errorSentAt.size > 100) this.errorSentAt.clear();
    this.errorSentAt.set(key, Date.now());
    this.send({ title: 'WLED Conductor error', message: e.msg, level: 'problem' });
  };

  private onEnded = (rec: ShowRecord, _g: Group | undefined) => {
    if (!this.cfg.url || !this.cfg.summary) return;
    // No report for a group that was deleted, or for a show closed after a long restart.
    if (rec.endedBy === 'Group deleted' || rec.endedBy === 'Conductor restarted') return;
    const r = showReport(rec, appZone(this.store.data.settings), this.store.data.settings.energy);
    this.send({ title: r.title, message: r.message, level: 'info' });
  };

  /** Send an alert from elsewhere (controller health), if alerts are set up. */
  notify(m: AlertMessage) {
    this.send(m);
  }

  /** Send now with the saved settings; resolves when delivered, rejects with the reason. */
  async test(): Promise<void> {
    await this.sender(this.cfg, { title: 'Test alert from WLED Conductor', message: 'Alerts are working.', level: 'info', sound: true });
  }

  private send(m: AlertMessage, delivered?: () => void) {
    const cfg = this.cfg;
    if (!cfg.url) return;
    this.sender(cfg, m).then(
      () => {
        this.log.info(`Alert sent: ${m.title}`);
        if (this.failing) this.log.info('Alerts are being delivered again');
        this.failing = false;
        delivered?.();
      },
      (err: Error) => {
        // Warn once until it works again. Never at error level: that would trigger another alert.
        if (!this.failing) this.log.warn(`Could not send alert "${m.title}": ${err.message}`);
        else this.log.info(`Alert not sent: ${m.title}`);
        this.failing = true;
      },
    );
  }
}

/** Header values must be ASCII; ntfy accepts RFC 2047 encoding for anything else. */
const headerSafe = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString('base64')}?=`);

/** Telegram's HTML needs only these escaped. */
const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** At most n UTF-16 units (how Telegram counts), without splitting an emoji's surrogate pair. */
function clip(s: string, n: number): string {
  if (s.length <= n) return s;
  let cut = n - 1;
  if (/[\ud800-\udbff]/.test(s[cut - 1] ?? '')) cut--;
  return `${s.slice(0, cut)}…`;
}

/** fetch, with "couldn't reach Telegram" and the cause in place of a bare "fetch failed". */
async function reachTelegram(url: string | URL, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    const e = err as Error & { cause?: unknown };
    // On a dual-stack host the cause is an AggregateError with an empty message; its errors say why.
    const cause = e.cause instanceof AggregateError ? (e.cause.errors as unknown[]).find((x) => x instanceof Error && x.message) : e.cause;
    const why = e.name === 'TimeoutError' ? 'no answer within 10 seconds' : (cause instanceof Error && cause.message) || e.message;
    throw new Error(`Couldn't reach Telegram (api.telegram.org): ${why}`);
  }
}

/** Telegram's own reason for refusing a request ("Bad Request: chat not found"), if it gave one. */
async function telegramError(res: Response): Promise<string> {
  try {
    const j = JSON.parse((await res.text()).slice(0, 2000)) as { description?: unknown };
    if (typeof j.description === 'string' && j.description) return j.description.slice(0, 300);
  } catch {
    // not Telegram's JSON
  }
  return `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
}

export async function postAlert(cfg: AlertSettings, m: AlertMessage): Promise<void> {
  if (!cfg.url) throw new Error('No alert address is set');
  // Telegram's address is the bot's API base; messages go to its sendMessage method.
  const url = new URL(cfg.format === 'telegram' ? `${cfg.url}/sendMessage` : cfg.url);
  let headers: Record<string, string>;
  let body: string;
  switch (cfg.format) {
    case 'ntfy':
      headers = {
        'Content-Type': 'text/plain; charset=utf-8',
        Title: headerSafe(m.title),
        Priority: m.level === 'problem' ? 'high' : 'default',
        Tags: m.level === 'problem' ? 'warning' : m.level === 'ok' ? 'white_check_mark' : 'bulb',
      };
      body = m.message;
      break;
    case 'discord':
      headers = { 'Content-Type': 'application/json' };
      body = JSON.stringify({ username: 'WLED Conductor', content: `**${m.title}**\n${m.message}`.slice(0, 2000) });
      break;
    case 'telegram': {
      // 4096 characters at most, counted after the HTML is read; leave room for the title.
      const title = clip(m.title, 256);
      const icon = m.level === 'problem' ? '⚠️ ' : m.level === 'ok' ? '✅ ' : '';
      headers = { 'Content-Type': 'application/json' };
      body = JSON.stringify({
        chat_id: cfg.chatId,
        text: `${icon}<b>${escapeHtml(title)}</b>\n${escapeHtml(clip(m.message, 4096 - title.length - icon.length - 1))}`,
        parse_mode: 'HTML',
        // Problems and the test ring; "fixed" messages and reports arrive quietly.
        disable_notification: m.level !== 'problem' && !m.sound,
        link_preview_options: { is_disabled: true },
      });
      break;
    }
    default:
      headers = { 'Content-Type': 'application/json' };
      body = JSON.stringify({ source: 'wled-conductor', title: m.title, message: m.message, level: m.level, at: new Date().toISOString() });
  }
  // fetch refuses URLs with a user name and password (https://user:pass@ntfy.example/topic): send them as Basic auth.
  if (url.username || url.password) {
    const decode = (x: string) => {
      try {
        return decodeURIComponent(x);
      } catch {
        return x; // a literal "%" that isn't an escape
      }
    };
    headers.Authorization = `Basic ${Buffer.from(`${decode(url.username)}:${decode(url.password)}`).toString('base64')}`;
    url.username = '';
    url.password = '';
  }
  const res = await (cfg.format === 'telegram' ? reachTelegram : fetch)(url, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  if (cfg.format === 'telegram' && !res.ok) throw new Error(await telegramError(res));
  // Only the status matters; don't hold the connection open reading the body.
  await res.body?.cancel().catch(() => {});
  if (res.status >= 300 && res.status < 400) {
    // Only where to: the rest may repeat the secret in the address, and this text is shown and logged.
    const to = res.headers.get('location');
    const at = to && URL.canParse(to, url) ? new URL(to, url).origin : '';
    throw new Error(`the address redirects${at ? ` to ${at}` : ''}; use the address it redirects to instead`);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`);
}

export interface TelegramChat {
  id: string;
  name: string;
  /** private, group, supergroup or channel */
  type: string;
}

/**
 * The chats a bot has heard from lately (Telegram keeps them for 24 hours), so
 * the chat ID doesn't have to be looked up by hand. Reading them doesn't mark
 * them as read, so it can be repeated.
 */
export async function findTelegramChats(token: string, api: string = TELEGRAM_API): Promise<TelegramChat[]> {
  if (!TELEGRAM_TOKEN.test(token)) throw new Error('That is not a Telegram bot token. It looks like 123456789:AAH… and comes from @BotFather.');
  const res = await reachTelegram(`${api}/bot${token}/getUpdates`, { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  if (res.status === 401 || res.status === 404) {
    await res.body?.cancel().catch(() => {});
    throw new Error('Telegram doesn’t know this bot token. Copy it again from @BotFather.');
  }
  if (res.status === 409) {
    // A webhook, or another program reading the bot's messages ("terminated by other getUpdates request").
    const why = await telegramError(res);
    throw new Error(
      /webhook/i.test(why)
        ? 'This bot is set up with a webhook for another app, so its messages can’t be read here. Enter the chat ID by hand, or make a separate bot for alerts.'
        : 'Another app is reading this bot’s messages, so they can’t be read here. Enter the chat ID by hand, or make a separate bot for alerts.',
    );
  }
  if (!res.ok) throw new Error(await telegramError(res));
  type Chat = { id?: unknown; type?: unknown; title?: unknown; first_name?: unknown; last_name?: unknown; username?: unknown };
  type Update = Record<
    string,
    { chat?: Chat; message?: { chat?: Chat }; new_chat_member?: { status?: unknown }; migrate_to_chat_id?: unknown; migrate_from_chat_id?: unknown } | undefined
  >;
  const unreadable = 'Telegram’s answer couldn’t be read (a proxy or captive portal in the way?)';
  let j: { ok?: unknown; result?: unknown; description?: unknown } | null;
  try {
    j = (await res.json()) as typeof j;
  } catch {
    throw new Error(unreadable);
  }
  // Not Telegram's answer, or a refusal: say so rather than "no messages yet".
  if (!j || typeof j !== 'object' || j.ok !== true || !Array.isArray(j.result)) {
    throw new Error(j && typeof j === 'object' && typeof j.description === 'string' && j.description ? j.description.slice(0, 300) : unreadable);
  }
  const found = new Map<string, TelegramChat>();
  for (const u of j.result as Update[]) {
    for (const kind of ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'my_chat_member', 'chat_member', 'callback_query']) {
      const c = u?.[kind]?.chat ?? u?.[kind]?.message?.chat;
      if (!c || (typeof c.id !== 'number' && typeof c.id !== 'string')) continue;
      // A group upgraded to a supergroup gets a new ID; the old one no longer works.
      const to = u?.[kind]?.migrate_to_chat_id;
      const from = u?.[kind]?.migrate_from_chat_id;
      if (typeof from === 'number' || typeof from === 'string') found.delete(String(from));
      if (to !== undefined) {
        found.delete(String(c.id));
        continue;
      }
      const str = (x: unknown) => (typeof x === 'string' ? x : '');
      const person = [str(c.first_name), str(c.last_name)].filter(Boolean).join(' ');
      const name = str(c.title) || person || (str(c.username) ? `@${str(c.username)}` : String(c.id));
      // Later updates win, so a renamed group shows its new name and one the bot left is dropped.
      const status = kind === 'my_chat_member' ? u?.[kind]?.new_chat_member?.status : undefined;
      if (status === 'left' || status === 'kicked') {
        found.delete(String(c.id));
        continue;
      }
      found.set(String(c.id), { id: String(c.id), name: name.slice(0, 100), type: str(c.type) || 'private' });
    }
  }
  return [...found.values()];
}
