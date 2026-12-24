// Small shared UI building blocks.

import type { ComponentChildren } from 'preact';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Snapshot } from '../../shared/types';
import { localZone, wallClock, zoneOffsetMs } from '../../shared/tz';
import { Icon } from './icons';

// ---------------------------------------------------------------- toasts

type Toast = { id: number; msg: string; kind: 'info' | 'error' };
let toasts: Toast[] = [];
const listeners = new Set<(t: Toast[]) => void>();
let nextId = 1;

export function toast(msg: string, kind: Toast['kind'] = 'info') {
  const t = { id: nextId++, msg, kind };
  toasts = [...toasts, t];
  listeners.forEach((l) => l(toasts));
  setTimeout(
    () => {
      toasts = toasts.filter((x) => x.id !== t.id);
      listeners.forEach((l) => l(toasts));
    },
    kind === 'error' ? 6000 : 3000,
  );
}

export const toastError = (e: unknown) => toast(e instanceof Error ? e.message : String(e), 'error');

export function Toasts() {
  const [list, setList] = useState<Toast[]>(toasts);
  useEffect(() => {
    listeners.add(setList);
    return () => void listeners.delete(setList);
  }, []);
  return (
    <div class="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} class={`toast ${t.kind}`}>
          {t.msg}
        </div>
      ))}
    </div>
  );
}

/** Run an async action, show its error as a toast, and expose a busy flag. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setBusy(true);
    try {
      await fn();
      if (ok) toast(ok);
      return true;
    } catch (e) {
      toastError(e);
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, run };
}

// ---------------------------------------------------------------- unsaved edits

/** What has unsaved edits on the open page, one entry per card. */
const unsaved = new Map<symbol, string>();
const warnOnClose = (e: BeforeUnloadEvent) => {
  e.preventDefault();
  e.returnValue = true; // browsers from before late 2023
};

/** Marks a card as having unsaved edits (`what`: "the schedule"), so leaving the page asks first. */
export function useUnsaved(dirty: boolean, what: string) {
  // Before the paint, so a click right after an edit already knows about it.
  useLayoutEffect(() => {
    if (!dirty) return;
    const key = Symbol(what);
    unsaved.set(key, what);
    window.addEventListener('beforeunload', warnOnClose);
    return () => {
      unsaved.delete(key);
      if (unsaved.size === 0) window.removeEventListener('beforeunload', warnOnClose);
    };
  }, [dirty, what]);
}

/**
 * Whether a draft has edits: it was touched and still differs from what is saved, so picking what
 * was already picked or undoing a change by hand doesn't count.
 *
 * Save it through the third one: `saved` follows with the next live update, and until then a draft that
 * was changed again, also back to the old values, counts as edited so that update doesn't overwrite it.
 */
export function useEdited(draft: unknown, saved: unknown): [boolean, (touched: boolean) => void, (send: () => Promise<unknown>) => Promise<void>] {
  const [touched, setTouched] = useState(false);
  const [sent, setSent] = useState<{ draft: string; before: string } | null>(null);
  const now = JSON.stringify(draft);
  const savedNow = JSON.stringify(saved);
  const latest = useRef(now);
  latest.current = now;
  // Sent, and the live update with it hasn't arrived yet.
  const waiting = sent !== null && sent.before === savedNow;
  const edited = touched && (now !== savedNow || (waiting && now !== sent.draft));
  // Back to what is saved: follow changes made elsewhere again. (Before the paint, so a quick edit can't come in between.)
  useLayoutEffect(() => {
    if (touched && !edited) setTouched(false);
  }, [touched, edited]);
  useLayoutEffect(() => {
    if (sent && !waiting) setSent(null);
  }, [sent, waiting]);
  const save = async (send: () => Promise<unknown>) => {
    setSent({ draft: now, before: savedNow });
    try {
      await send();
    } catch (e) {
      setSent(null);
      throw e;
    }
    if (latest.current === now) setTouched(false);
  };
  return [edited, setTouched, save];
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The fields of a settings card. Lock them while saving (`busy`), so nothing typed meanwhile can be lost. The
 * answer goes in the fields: it can look different from what was sent (a hidden password, a rounded number).
 *
 * When the settings are changed elsewhere, the whole card takes them over and says so if that replaced edits:
 * its fields belong together (a broker and its password, a bot and its chat). In the second after a save it
 * waits with that, because a live update from just before the save can still come in.
 *
 * `what` names the card ("the MQTT settings"), `update` changes with every live update, `draft` is what the
 * fields mean, in the shape of `saved`, and `fill` puts values in the fields. Returns whether there are edits,
 * and a function to save: `send` returns what was saved, or null if it wasn't.
 */
export function useFields<T>(what: string, saved: T, update: unknown, draft: unknown, fill: (to: T) => void): [boolean, (send: () => Promise<T | null>) => Promise<boolean>] {
  /** What the fields show without edits. */
  const [base, setBase] = useState(saved);
  const now = useRef({ saved, base, draft, fill });
  now.current = { saved, base, draft, fill };
  const saving = useRef(false);
  /** A live update came in during the save. */
  const missed = useRef(false);
  /** Until when a live update can be from before the last save. */
  const doubtUntil = useRef(0);
  const doubt = () => Math.max(0, doubtUntil.current - performance.now());
  /** Set while `saved` differs from the card, but may be from before the last save. */
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopTimer = () => {
    clearTimeout(timer.current ?? undefined);
    timer.current = null;
  };

  /** Take over what was changed elsewhere, if anything. */
  const follow = (): 'same' | 'followed' | 'replaced edits' => {
    stopTimer();
    const c = now.current;
    if (same(c.saved, c.base)) return 'same';
    setBase(c.saved);
    c.fill(c.saved);
    return same(c.draft, c.base) || same(c.draft, c.saved) ? 'followed' : 'replaced edits';
  };
  const replaced = `Your unsaved changes to ${what} were replaced, because of a change made elsewhere.`;
  const followAndTell = () => {
    if (follow() === 'replaced edits') toast(replaced);
  };
  // Before the paint, so a save can't come in between.
  useLayoutEffect(() => {
    if (saving.current) missed.current = true;
    else if (same(saved, base)) stopTimer();
    else if (doubt() === 0) followAndTell();
    else timer.current ??= setTimeout(followAndTell, doubt());
  }, [update]);
  useEffect(() => stopTimer, []);

  const save = async (send: () => Promise<T | null>) => {
    saving.current = true;
    try {
      // Never save over a change made elsewhere that the card doesn't show yet.
      if (timer.current !== null) {
        stopTimer();
        await new Promise((r) => setTimeout(r, doubt()));
        if (follow() === 'replaced edits') throw new Error(replaced);
      }
      const result = await send();
      if (!result) return false;
      setBase(result);
      now.current.fill(result);
      doubtUntil.current = performance.now() + 1000;
      return true;
    } finally {
      saving.current = false;
      if (missed.current) timer.current = setTimeout(followAndTell, doubt());
      missed.current = false;
    }
  };
  const edited = !same(draft, base);
  useUnsaved(edited, what);
  return [edited, save];
}

/**
 * useUnsaved for a dialog, whose fields start from what is saved: unsaved once they differ from that.
 * Returns what is unsaved, or null, for the dialog's `unsaved`.
 */
export function useUnsavedFields(fields: unknown, what: string): string | null {
  const now = JSON.stringify(fields);
  const start = useRef(now);
  const edited = now !== start.current;
  useUnsaved(edited, what);
  return edited ? what : null;
}

/** What is unsaved on the open page ("the schedule and the show steps"), or null. */
export function unsavedEdits(): string | null {
  const all = [...unsaved.values()];
  if (all.length < 2) return all[0] ?? null;
  return `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}`;
}

/** Whether it is fine to leave the open page: nothing is unsaved, or the user agrees to lose it. */
export function okToLeave(): boolean {
  const list = unsavedEdits();
  if (!list) return true;
  return confirm(`Your changes to ${list} are not saved. Leave and lose them?`);
}

/** Reload without the browser asking about unsaved edits again (after okToLeave). */
export function reloadNow() {
  window.removeEventListener('beforeunload', warnOnClose);
  location.reload();
}

// ---------------------------------------------------------------- widgets

export function Switch(props: { checked: boolean; onChange: (v: boolean) => void; label?: ComponentChildren; disabled?: boolean }) {
  return (
    <label class="switch">
      <input type="checkbox" checked={props.checked} disabled={props.disabled} onChange={(e) => props.onChange((e.target as HTMLInputElement).checked)} />
      <span class="track" />
      {props.label}
    </label>
  );
}

/**
 * Range slider that shows changes live (`onInput`, throttled) and reports the
 * final value on release (`onCommit`).
 */
export function Slider(props: {
  value: number;
  min?: number;
  max?: number;
  onInput?: (v: number) => void;
  onCommit?: (v: number) => void;
  disabled?: boolean;
  label?: string;
}) {
  const min = props.min ?? 0;
  const max = props.max ?? 255;
  const [local, setLocal] = useState(props.value);
  const dragging = useRef(false);
  const lastSent = useRef(0);
  useEffect(() => {
    if (!dragging.current) setLocal(props.value);
  }, [props.value]);
  const pct = ((local - min) / (max - min)) * 100;
  return (
    <input
      type="range"
      aria-label={props.label}
      min={min}
      max={max}
      value={local}
      disabled={props.disabled}
      style={{ '--pct': `${pct}%` }}
      onPointerDown={() => (dragging.current = true)}
      onInput={(e) => {
        const v = Number((e.target as HTMLInputElement).value);
        setLocal(v);
        if (props.onInput && Date.now() - lastSent.current > 120) {
          lastSent.current = Date.now();
          props.onInput(v);
        }
      }}
      onChange={(e) => {
        dragging.current = false;
        const v = Number((e.target as HTMLInputElement).value);
        props.onCommit?.(v);
        props.onInput?.(v);
      }}
    />
  );
}

/**
 * Whole-number input that never rewrites what you're typing. A half-typed value
 * like "-" or "" stays on screen; the parent only hears about valid numbers,
 * and the field snaps back to the last valid value when it loses focus. It also shows `value` when `filled`
 * changes: what was typed was replaced.
 */
export function IntInput(props: { value: number; onChange: (v: number) => void; min?: number; max?: number; label?: string; filled?: number }) {
  const [text, setText] = useState(String(props.value));
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setText(String(props.value));
  }, [props.value]);
  useEffect(() => setText(String(props.value)), [props.filled]);
  return (
    <input
      type="number"
      step={1}
      min={props.min}
      max={props.max}
      aria-label={props.label}
      value={text}
      onFocus={() => (focused.current = true)}
      onBlur={() => {
        focused.current = false;
        setText(String(props.value));
      }}
      onInput={(e) => {
        const t = (e.target as HTMLInputElement).value;
        setText(t);
        if (!/^-?\d+$/.test(t.trim())) return;
        let n = Number(t.trim());
        if (props.min !== undefined) n = Math.max(props.min, n);
        if (props.max !== undefined) n = Math.min(props.max, n);
        props.onChange(n);
      }}
    />
  );
}

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]';

/** Put the keyboard back where it was before a dialog, or near it: what was done can remove the button that opened it, also a moment later. */
function giveBackFocus(opener: Element | null, near: HTMLElement | null) {
  const give = () => {
    if (document.activeElement && document.activeElement !== document.body) return;
    const to = opener instanceof HTMLElement && opener.isConnected ? opener : near?.isConnected ? near : document.querySelector('main');
    if (to && to !== opener && !to.hasAttribute('tabindex')) to.tabIndex = -1;
    to?.focus({ preventScroll: true });
  };
  give();
  setTimeout(give, 1000); // after the live update
}

/** `unsaved` names the edits in it (from useUnsavedFields): Escape, the X or a click outside then asks first. While it is saving (`busy`) they do nothing. A Cancel button always closes it. */
export function Dialog(props: { title: ComponentChildren; onClose: () => void; children: ComponentChildren; wide?: boolean; unsaved?: string | null; busy?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  /** The mouse went down and up outside the dialog: selecting text across its edge isn't a click outside. */
  const pressedOutside = useRef(false);
  const close = () => {
    if (props.busy) return;
    if (!props.unsaved || confirm(`Your changes to ${props.unsaved} are not saved. Close and lose them?`)) props.onClose();
  };
  const title = useId();
  useLayoutEffect(() => {
    const dialog = box.current!;
    const opener = document.activeElement;
    const near = opener?.closest<HTMLElement>('.card') ?? null;
    if (!dialog.contains(opener)) (dialog.querySelector<HTMLElement>('[autofocus]') ?? dialog).focus();
    // After the dialog is off the page.
    return () => void setTimeout(() => giveBackFocus(opener, near));
  }, []);
  // Before the paint, or a key pressed right as the dialog opens is lost.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Not while it is held down: that would answer the question and ask it again.
      if (e.key === 'Escape' && !e.repeat) close();
      // The keyboard can be on nothing (a button that was disabled by pressing it), and then Tab starts at the page.
      if (e.key === 'Tab' && !box.current!.parentElement!.contains(document.activeElement)) {
        e.preventDefault();
        box.current!.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props.onClose, props.unsaved, props.busy]);
  // Tab leaving the dialog lands on one of the edges around it, which send it round.
  const toLast = () => {
    const all = [...box.current!.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.getClientRects().length > 0);
    (all[all.length - 1] ?? box.current!).focus();
  };
  return (
    <div
      class="overlay"
      onMouseDown={(e) => (pressedOutside.current = e.target === e.currentTarget)}
      onMouseUp={(e) => (pressedOutside.current &&= e.target === e.currentTarget)}
      onClick={(e) => e.target === e.currentTarget && pressedOutside.current && close()}
    >
      <span tabIndex={0} aria-hidden="true" onFocus={toLast} />
      <div ref={box} class={`dialog ${props.wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-labelledby={title} tabIndex={-1}>
        <div class="dialog-head">
          <h2 id={title}>{props.title}</h2>
          <button class="btn ghost icon sm" aria-label="Close" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        {props.children}
      </div>
      <span tabIndex={0} aria-hidden="true" onFocus={() => box.current!.focus()} />
    </div>
  );
}

export function Collapse(props: { title: ComponentChildren; right?: ComponentChildren; children: ComponentChildren; open?: boolean }) {
  return (
    <details class="collapse card" open={props.open}>
      <summary>
        <div class="row" style={{ flexWrap: 'nowrap' }}>
          <span class="chev">
            <Icon name="chev" />
          </span>
          <h2>{props.title}</h2>
        </div>
        {props.right}
      </summary>
      {props.children}
    </details>
  );
}

// ---------------------------------------------------------------- formatting

// Clock times are shown in the app's time zone (the one the show runs on), so
// "17:00" in a schedule matches "5:00 PM" on screen wherever the browser is.
let displayZone: string | undefined;

export function setDisplayZone(tz: string) {
  displayZone = tz;
}

/** The time zone the show runs on: the one chosen in Settings, else the server's. */
export const appZoneOf = (snap: Snapshot) => snap.settings.timezone || snap.server.timezone;

/** A warning when the browser's clock differs from the app's right now, else null. */
export function zoneMismatch(appZone: string): { browser: string; text: string } | null {
  const browser = localZone();
  const now = Date.now();
  let diff: number;
  try {
    diff = zoneOffsetMs(now, appZone) - zoneOffsetMs(now, browser);
  } catch {
    return null;
  }
  if (diff === 0) return null;
  const min = Math.round(Math.abs(diff) / 60_000);
  const h = Math.floor(min / 60);
  const m = min % 60;
  const amount = [h ? `${h} hour${h === 1 ? '' : 's'}` : '', m ? `${m} minutes` : ''].filter(Boolean).join(' ');
  return { browser, text: `Your browser is on ${browser} time, but the show runs on ${appZone} time, ${amount} ${diff > 0 ? 'ahead' : 'behind'}.` };
}

export function fmtClock(iso: string | null | undefined): string {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', timeZone: displayZone });
}

/** "4:31 PM", "tomorrow 7:04 AM" or "Sat 4:31 PM". */
export function fmtWhen(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const d = new Date(iso);
  const tz = displayZone ?? localZone();
  const day = (ms: number) => {
    const w = wallClock(ms, tz);
    return Date.UTC(w.y, w.mo, w.d);
  };
  const diff = Math.round((day(d.getTime()) - day(now)) / 86_400_000);
  const t = fmtClock(iso);
  if (diff === 0) return `today ${t}`;
  if (diff === 1) return `tomorrow ${t}`;
  if (diff === -1) return `yesterday ${t}`;
  return `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric', timeZone: tz })} ${t}`;
}

/** "Dec 7, 5:02:13 PM" for the activity log. */
export function fmtStamp(iso: string): string {
  return new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: displayZone });
}

/** 90 -> "1:30", 3700 -> "1:01:40". */
export function fmtDur(sec: number): string {
  sec = Math.max(0, Math.round(sec));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const ss = String(s).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/** Parse "90", "1:30" or "1:01:30" into seconds. */
export function parseDur(s: string): number | null {
  const parts = s.trim().split(':');
  if (parts.length > 3 || parts.some((p) => !/^\d+$/.test(p))) return null;
  const n = parts.reduce((acc, p) => acc * 60 + Number(p), 0);
  return n > 0 ? n : null;
}

export function fmtAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'never';
  const s = Math.round((now - new Date(iso).getTime()) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export const rgbCss = (c: number[] | undefined) => (c ? `rgb(${c[0] ?? 0},${c[1] ?? 0},${c[2] ?? 0})` : 'transparent');
