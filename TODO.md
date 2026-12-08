# To do

Planned features and follow-ups, roughly in priority order. Effort: S = small, M = medium, L = large.

## Next up

- [ ] **Time zone setting** (S–M)
  - A time zone picker in Settings, defaulting to "Use the server's time zone" so existing setups don't change.
  - The new zone applies at once, with no restart.
  - Fixed-time schedules convert with the chosen zone in the schedule code, not through the process `TZ`, so daylight saving stays correct. Add DST tests for a non-server zone.
  - Show a warning in Settings and on the schedule card when the browser's zone differs from the app's, e.g. "Your browser is on America/New_York but shows run on UTC. Set times will be off by 5 hours."
  - Sun schedules don't depend on the time zone and need no change.

## Features

- [ ] **Failure alerts** (M)
  - Send a message to a webhook, ntfy, Discord or Home Assistant when:
    - a controller is offline for N minutes during a show;
    - re-syncs keep failing;
    - the show didn't start.
  - A URL in Settings and a debounce are enough to start.
- [ ] **Nightly summary** (S–M)
  - One record per night: start and end, re-sync count per controller, and offline minutes.
  - Shown on the Activity tab and built on the persisted activity log.
- [ ] **Automatic backups** (S)
  - Back up each online controller daily and whenever its presets change.
  - `Backups.take` already skips duplicates.
- [ ] **Date ranges and weekdays** (M)
  - For example "Dec 1 – Jan 6", or a different show on Fri/Sat.
  - Add `activeFrom`, `activeTo` and `days` to `Schedule` and filter in `computeWindow`.
  - Removes the need to switch the group off in January.
- [ ] **Sunset → fixed stop time** (S–M)
  - For example sunset to 23:00 as a curfew.
  - Mix a sun start with a fixed stop through `stopMode: 'sun' | 'time'`.
- [ ] **Several shows per group by season** (L)
  - Halloween, Christmas and everyday looks, each with its own date range.
  - Steps and schedule move under a `shows[]` array.
- [ ] **Copy or compare presets between controllers** (M)
  - From the preset table: "create a placeholder on Garage" or "copy from Tree".
  - Uses the existing upload path, with a backup first.
- [ ] **Home Assistant / MQTT control** (M)
  - A state topic plus start, stop and pause commands, so the show can follow presence or a wall switch.
- [ ] **Export and import the whole setup** (S)
  - Download or upload `conductor.json` from Settings.
  - Restore a controller's `cfg.json` backup, not just its presets.
- [ ] **Optional password** (S)
  - A shared secret set through an env var, for anyone who exposes the port.
- [ ] **Preset number mapping per controller** (M)
  - For example "Garage uses preset N+10", for setups that can't share numbers.
  - A map on the group, applied when sending and checking presets.

## Smaller follow-ups

- [ ] **Host allow-list** so the same-origin guard also blocks DNS rebinding.
- [ ] **Optional hold timeout** in "always" and "manual" modes, where a pause never ends on its own.
- [ ] **Tests for areas without coverage:**
  - the origin guard and the health endpoint;
  - `connection.ts`: read-back after an HTTP send, the offline grace and the reconnect backoff;
  - the step-edit ordering in the group PATCH route.
- [ ] **Browser test** of the number inputs (schedule offsets and interval).
