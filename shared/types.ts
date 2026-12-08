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
}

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
}

export interface Settings {
  latitude: number | null;
  longitude: number | null;
  /** IANA time zone for set-time schedules and clock display; null = the server's zone. */
  timezone: string | null;
}

export interface ControllerInfo {
  name: string;
  ver: string;
  mac: string;
  ip: string;
  leds: number;
  fps?: number;
  signal?: number; // wifi signal quality %, absent on Ethernet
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

export type GroupPhase = 'disabled' | 'empty' | 'show' | 'off' | 'hold';

export interface GroupRuntime {
  phase: GroupPhase;
  /** Show window currently running (ISO), if any. */
  windowStart: string | null;
  windowEnd: string | null; // null = until stopped
  /** Next scheduled start, if the show isn't running. */
  nextStart: string | null;
  nextStop: string | null;
  stepIndex: number | null;
  stepEndsAt: string | null;
  presetId: number | null;
  /** Per controller: is it showing what the conductor expects right now? */
  inSync: Record<string, boolean>;
  /** Per controller: why it can't be synced (e.g. "Preset 4 is missing"). */
  notes: Record<string, string>;
  hold: { since: string; reason: string } | null;
  playingManually: boolean;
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
  discovery: { enabled: boolean; scanning: boolean; subnets: string[] };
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
