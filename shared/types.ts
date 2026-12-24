// Types shared by the server and the web UI.

/** An RGB or RGBW color as WLED reports it. */
export type Color = number[];

/**
 * A quick "look" pushed to every segment of every controller in a group.
 * Only used for manual testing; shows are driven by presets.
 */
export interface Look {
  on: boolean;
  bri: number; // 1-255
  fx: number; // effect index
  sx: number; // speed 0-255
  ix: number; // intensity 0-255
  c1: number;
  c2: number;
  c3: number; // WLED limits c3 to 0-31
  o1: boolean;
  o2: boolean;
  o3: boolean;
  pal: number; // palette index
  col: [Color, Color, Color];
}

export type LookPatch = Partial<Look>;

export interface Controller {
  id: string;
  name: string;
  /** Hostname or IP, optionally with :port (e.g. "192.168.1.50" or "wled-tree.local"). */
  host: string;
  mac?: string;
  /** LED supply voltage, to turn WLED's current estimate into watts; absent = 5 V. */
  volts?: number;
  addedAt: string;
}

/** One step of a show: run this preset id on every controller for `duration` seconds. */
export interface ShowStep {
  id: string;
  presetId: number;
  duration: number; // seconds
}

export type ScheduleMode = 'sun' | 'times' | 'always' | 'manual';

export interface Schedule {
  mode: ScheduleMode;
  /** For 'sun': minutes added to sunset / sunrise (negative = earlier). */
  startOffsetMin: number;
  stopOffsetMin: number;
  /** For 'times': local "HH:MM". If stop <= start the show runs past midnight. */
  startTime: string;
  stopTime: string;
  /** For 'sun': stop at sunrise (plus stopOffsetMin), or at stopTime like a curfew. */
  sunStop: 'sunrise' | 'time';
  /** For 'sun' and 'times': days of the week the show starts on (0 = Sunday). */
  days: number[];
  /** For 'sun' and 'times': yearly date range "MM-DD" for the day the show starts, inclusive; null = all year. Wraps past New Year when from > to. */
  dateFrom: string | null;
  dateTo: string | null;
}

export const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

export const DEFAULT_SCHEDULE: Schedule = {
  mode: 'sun',
  startOffsetMin: 0,
  stopOffsetMin: 0,
  startTime: '17:00',
  stopTime: '23:00',
  sunStop: 'sunrise',
  days: ALL_DAYS,
  dateFrom: null,
  dateTo: null,
};

export type OffAction = { type: 'power-off' } | { type: 'preset'; presetId: number };

export interface Group {
  id: string;
  name: string;
  controllerIds: string[];
  steps: ShowStep[];
  schedule: Schedule;
  /** What to do when the show ends (and when the conductor starts outside show hours). */
  offAction: OffAction;
  /** Master brightness applied after every preset, or null to use each preset's own. */
  brightness: number | null;
  /** Minimum seconds between re-sync attempts for the same controller. */
  checkInterval: number;
  /** When false the conductor leaves this group's controllers completely alone. */
  enabled: boolean;
  createdAt: string;
  /** Controllers whose presets are numbered differently from the show's (by controller id). */
  presetMap: Record<string, PresetMapping>;
  /** Seasonal shows: on dates in a season's range its steps play instead of `steps`. */
  seasons: Season[];
  /**
   * Resume the show this many minutes after the last pause or manual change;
   * null = stay paused until Resume (or, on a schedule, the next show).
   */
  resumeAfterMin: number | null;
  /** The setup checklist is finished (the conductor was on with everything in place) or was hidden, so it stays away. */
  setupDone: boolean;
  /** One-off dates: a night with no show, an extra night, or a night with other times. Only used on a schedule ('sun' or 'times'). */
  exceptions?: NightException[];
}

/**
 * A change to one night of a scheduled show. `date` is the calendar day the
 * show starts on, in the app's time zone. With `off` there is no show that
 * night. Otherwise the show runs that night even if the schedule's weekdays or
 * dates would skip it, from `start` to `stop` ("HH:MM"; each one absent = the
 * usual time). A stop at or before the start is the next morning.
 */
export interface NightException {
  date: string;
  off?: boolean;
  start?: string;
  stop?: string;
}

/** One night in the upcoming-shows preview. */
export interface UpcomingNight {
  /** "YYYY-MM-DD" in the app's time zone. */
  date: string;
  /** null = no show that night. A show that runs on into the next night's ends when that one does. */
  start: string | null;
  end: string | null;
  /** Name of the season whose steps play, null = the everyday steps. */
  stepsSeason: string | null;
  /** Name of the season whose show times apply, null = the usual times. */
  timesSeason: string | null;
  exception: NightException | null;
  /**
   * Why there is no show: skipped as a one-off, not a show weekday, outside the show's dates, the usual
   * times leave no show (a stop time before sunset), or the night's own times would stop it before it starts
   * or run it over a day. "joined": there is a show (start and end are its own times), but it runs on from the
   * previous night's show without a break.
   */
  reason?: 'skipped' | 'weekday' | 'dates' | 'none' | 'times' | 'joined';
}

export interface Season {
  id: string;
  name: string;
  /** Yearly range "MM-DD", both ends included; may wrap past New Year (12-26 to 01-06). */
  dateFrom: string;
  dateTo: string;
  /** Empty = play the everyday steps on these dates. */
  steps: ShowStep[];
  /**
   * Show times on these dates ('sun' or 'times', without a date range of its
   * own); null or absent = the group's usual times. Only used when the group
   * itself runs on a schedule.
   */
  schedule?: Schedule | null;
}

export interface PresetMapping {
  /** Added to every show preset number (Garage uses N+10 → 10). */
  offset: number;
  /** Show preset number → this controller's preset number; wins over the offset. */
  overrides: Record<string, number>;
}

export type AlertFormat = 'ntfy' | 'discord' | 'json' | 'telegram';

export interface AlertSettings {
  /** Where alerts are posted; null = alerts off. For Telegram, the bot's API address: https://api.telegram.org/bot<token>. The browser gets it with the secret part hidden (shared/mask.ts). */
  url: string | null;
  /** ntfy topic URL, Discord webhook, Telegram bot, or plain JSON (Home Assistant webhooks and others). */
  format: AlertFormat;
  /** Telegram only: the chat the bot writes to (a number such as 123456789 or -1001234567890, or @channelname). */
  chatId: string;
  /** Alert when a controller has been offline or out of step this long during a show. */
  afterMinutes: number;
  /** Also send a short report when each show ends. */
  summary: boolean;
}

export const DEFAULT_ALERTS: AlertSettings = { url: null, format: 'ntfy', chatId: '', afterMinutes: 5, summary: false };

export interface MqttSettings {
  /** Broker address, e.g. mqtt://192.168.1.10:1883 or mqtts://…; null = MQTT off. A password in it is hidden from the browser. */
  url: string | null;
  username: string;
  /** Never sent to the browser; the snapshot shows "********" when one is set. */
  password: string;
  /** Topic prefix: <prefix>/<group id>/state, <prefix>/<group id>/set, <prefix>/status. */
  prefix: string;
  /** Publish Home Assistant discovery so each group appears as a device. */
  homeAssistant: boolean;
}

export const DEFAULT_MQTT: MqttSettings = { url: null, username: '', password: '', prefix: 'wled-conductor', homeAssistant: true };

export interface EnergySettings {
  /** Price per kWh, in `currency`; null = don't show costs. */
  price: number | null;
  /** ISO 4217 code, e.g. USD, EUR. */
  currency: string;
}

export interface Settings {
  latitude: number | null;
  longitude: number | null;
  /** IANA time zone for set-time schedules and clock display; null = the server's zone. */
  timezone: string | null;
  alerts: AlertSettings;
  mqtt: MqttSettings;
  /** Electricity price for the energy estimates on the Activity tab; absent = no price. */
  energy?: EnergySettings;
  /** When a controller set by IP goes missing and a WLED with its MAC address answers at another IP, switch to that IP. Absent = on. */
  followMac?: boolean;
}

/** One show, from when it started to when it stopped, for the Activity tab and the nightly report. */
export interface ShowRecord {
  id: string;
  groupId: string;
  group: string;
  start: string;
  /** null while the show is running */
  end: string | null;
  /** Started with "Start show now" instead of by the schedule. */
  manual: boolean;
  /** Why it ended early, e.g. "Stopped by user", "Paused"; absent for a normal end. */
  endedBy?: string;
  /** Last time it was seen running, so a record left open by a restart can be closed. */
  seen?: string;
  /** Start of the scheduled window it belongs to, so back-to-back windows (a 24 h set-time show) get one record each. */
  window?: string | null;
  /** It has ended, but its show can still go on (a pause): set until the show is over. */
  unfinished?: true;
  /** Per controller: re-syncs, time offline, and time online but not showing the show (e.g. a missing preset). */
  /** wh: estimated energy (watt-hours), only for controllers that reported their power use. */
  controllers: Record<string, { name: string; resyncs: number; offlineSec: number; outOfStepSec?: number; wh?: number }>;
}

/** One night of a group's show for the Activity tab: the records of one scheduled window, put together. */
export interface ShowNight extends ShowRecord {
  /** When the show wasn't playing in between, and why (e.g. "Paused by user"), if known. */
  breaks: { from: string; to: string; reason?: string }[];
}

export interface ControllerInfo {
  name: string;
  ver: string;
  mac: string;
  ip: string;
  leds: number;
  fps?: number;
  signal?: number; // wifi signal quality %, absent on Ethernet
  /** Estimated current in mA (WLED's brightness limiter must be on; 0 or absent otherwise). */
  pwr?: number;
  /** The brightness limiter's current budget in mA; 0 = limiter off. */
  maxpwr?: number;
  arch?: string;
  uptime?: number;
}

export interface PresetSummary {
  id: number;
  name: string;
  playlist: boolean;
}

export interface ControllerLiveState {
  on: boolean;
  bri: number;
  ps: number; // current preset id, -1 if none
  pl: number; // current playlist id, -1 if none
  segCount: number;
  look: Look; // main segment
  fxName?: string;
  palName?: string;
}

export interface ControllerStatus {
  id: string;
  online: boolean;
  transport: 'ws' | 'http' | null;
  lastSeen: string | null;
  error?: string;
  /** Online, but a different WLED controller (another MAC) answers at its address, so the conductor leaves it alone. */
  wrongDevice?: string;
  info: ControllerInfo | null;
  state: ControllerLiveState | null;
  presets: PresetSummary[];
}

export interface DiscoveredDevice {
  host: string;
  name: string;
  mac?: string;
  ver?: string;
  leds?: number;
  /** Id of the controller already added for this device, if any. */
  controllerId?: string;
  lastSeen: string;
}

/** The schedule problem the card links to Settings for. */
export const NO_LOCATION = 'Set your location in Settings to use sunset/sunrise.';

export type GroupPhase = 'disabled' | 'empty' | 'show' | 'off' | 'hold' | 'rehearsal';

export interface GroupRuntime {
  phase: GroupPhase;
  /** Show window currently running (ISO), if any. */
  windowStart: string | null;
  windowEnd: string | null; // null = until stopped
  /** Next scheduled start, if the show isn't running. */
  nextStart: string | null;
  nextStop: string | null;
  /** The season whose steps are playing (null = the everyday steps). */
  seasonId: string | null;
  stepIndex: number | null;
  stepEndsAt: string | null;
  presetId: number | null;
  /** Per controller: is it showing what the conductor expects right now? */
  inSync: Record<string, boolean>;
  /** Per controller: why it can't be synced (e.g. "Preset 4 is missing"). */
  notes: Record<string, string>;
  /** resumesAt: when the pause ends on its own (the group's resume timer), if it does. endsAt: when the paused show, and the pause with it, ends. stopped: Stop or "Lights off" ended the show, so the lights are kept off (or on the end preset). powerOff: "Lights off" is keeping the power off. endPreset: the end preset Stop left on, if it did. */
  hold: { since: string; reason: string; resumesAt: string | null; endsAt: string | null; stopped: boolean; powerOff: boolean; endPreset: number | null } | null;
  playingManually: boolean;
  /** The show is on (or would be, under a rehearsal): what MQTT reports as "showing". */
  inShow: boolean;
  /** Set while a rehearsal plays every step briefly (phase "rehearsal"); seasonId and stepIndex then refer to the rehearsed steps. */
  rehearsal?: { endsAt: string; stepSec: number } | null;
  /** Why the schedule can't run (e.g. no location set). */
  problem: string | null;
}

export interface LogEntry {
  at: string;
  level: 'info' | 'warn' | 'error';
  msg: string;
  /** Number of identical consecutive messages folded into this entry (at = the latest). */
  count?: number;
}

export interface BackupEntry {
  id: string; // file stem
  controllerId: string;
  at: string;
  kind: 'presets' | 'cfg';
  size: number;
}

/** A WLED setting that can upset the show, found by reading a controller's cfg.json and state. */
export interface ConfigCheck {
  id: 'udp-send' | 'udp-recv' | 'timers' | 'boot' | 'nightlight' | 'live';
  /** warn: likely to change the lights during or outside the show; info: worth knowing. */
  level: 'warn' | 'info';
  title: string;
  detail: string;
  /** What the one-click fix does ("Turn sending off"), or null when it can't be fixed from here. */
  fix: string | null;
  /** The fix changes cfg.json, which needs a restart of the controller (a few seconds dark). */
  restart?: boolean;
}

/** One hour of a controller's health figures (averages over the hour; null when it wasn't online or didn't report it). */
export interface HealthHour {
  /** Start of the hour (ISO). */
  t: string;
  /** Share of the hour it was online, 0-1. */
  online: number | null;
  /** Wi-Fi signal quality, % (average and lowest). */
  signal: number | null;
  signalMin: number | null;
  fps: number | null;
  watts: number | null;
  /** Restarts the conductor didn't ask for. */
  restarts: number;
}

/** What the snapshot says about a controller's health (the hourly figures come from GET /api/controllers/trends). */
export interface ControllerHealth {
  restarts24h: number;
  weakSignal: boolean;
}

/** The latest settings check of one controller. */
export interface ConfigAudit {
  at: string;
  checks: ConfigCheck[];
  /** Set when the settings couldn't be read. */
  error?: string;
}

export interface Snapshot {
  controllers: Controller[];
  statuses: Record<string, ControllerStatus>;
  groups: Group[];
  runtime: Record<string, GroupRuntime>;
  discovered: DiscoveredDevice[];
  settings: Settings;
  /** Tonight's (or the current night's) sunset and the sunrise after it, if location is set. */
  sun: { sunset: string; sunrise: string } | null;
  log: LogEntry[];
  /** When the latest warning or error was logged, also if it's no longer in `log` (GET /api/log/problems has them). */
  lastProblem: string | null;
  /** Recent shows, newest first. A night that was paused or stopped for a while is one show. */
  history: ShowNight[];
  /** Controller health by id: restarts in the last day and a weak Wi-Fi signal. */
  health: Record<string, ControllerHealth>;
  /** WLED settings checks by controller id (missing until a controller has been checked). */
  audit: Record<string, ConfigAudit>;
  /** Estimated energy over all recorded shows (the history above is only the latest ones). */
  energy: { week: number; month: number; all: number; since: string | null };
  discovery: { enabled: boolean; scanning: boolean; subnets: string[] };
  mqtt: { connected: boolean; error: string | null };
  server: { version: string; timezone: string; /** Set when the saved setup had to be recovered at startup. */ notice: string | null };
}

/** Effect and palette lists, read from one of a group's controllers. */
export interface Catalog {
  sourceControllerId: string;
  effects: string[];
  palettes: string[];
  fxdata: string[];
}

export type LiveMessage = { type: 'snapshot'; data: Snapshot };
