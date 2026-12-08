# To do

Planned features and follow-ups, roughly in priority order. Effort: S = small, M = medium, L = large.

## Features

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
- [ ] **Browser test** of the number inputs, the new schedule controls (days, dates, stop time) and the Alerts card.
- [ ] **Typecheck the tests**: `test/` isn't in a tsconfig, so test fixtures can miss newly required fields without an error.
- [ ] **Count out-of-step time** in the show history, so a controller stuck on a missing preset doesn't show "All controllers stayed in step".
