# Changelog

All notable changes to WLED Conductor are listed here. Versions follow [Semantic Versioning](https://semver.org): a new major version (2.0, 3.0…) may need you to change something when you update; minor and patch versions don't.

## Unreleased

- The Docker image now runs on Node.js 26 (the current LTS release).
- A controller added by IP that stops answering is found again by its MAC address, through mDNS or a scan of its old subnet (after 2 minutes, then less often), and the conductor switches to its new address. It can be turned off in Settings → Controller addresses. Controllers added by hostname are left alone.
- Rehearsal: a "Rehearse…" button plays every step of the show (or of a season) for a few seconds each on all controllers, with Prev and Next to move through it. Afterwards the show carries on where it would have been, or the lights go off. Also as the `rehearse` and `rehearse-end` group actions.
- Power and energy: each controller card shows WLED's estimated power in watts, and a note when the brightness limiter is holding the lights back. Energy is added up per show and controller, with totals for the last 7 and 30 days and an approximate cost (price per kWh in Settings → Energy use) on the Activity tab and in the end-of-show report. Needs WLED's brightness limiter on; set each controller's LED voltage in its Edit dialog (5 V unless changed).
- A controller's stored MAC address is no longer replaced when a different controller answers at its address (for example after two IPs were swapped). The Activity log says so; saving the controller's address in Edit accepts the new one.

## 1.0.0 - 2026-12-08

The first public release.

- Run one show across several WLED controllers: ordered steps of preset numbers and durations, sent to every controller at the same moment over WebSocket, with automatic re-sync of controllers that reboot, go offline or are changed by hand.
- Add controllers by address, mDNS discovery or subnet scan, with live status for each.
- Schedules: sunset → sunrise with offsets, sunset → a set time, set times, always, or manual; days of the week, a yearly date range and a time zone setting.
- Seasons with their own steps and/or their own show times.
- Steps imported from a WLED playlist; transport controls (prev, next, jump, restart, pause, stop, start now); pause for testing, with an optional automatic resume.
- Master brightness per group, quick look, and per-controller preset numbering.
- Preset matrix with missing-preset warnings, copying a preset between controllers, and comparing a preset across a group.
- Automatic backups of each controller's `presets.json` and `cfg.json`, with download and restore.
- Alerts through ntfy, Discord or any JSON webhook, and an optional report after each show.
- Home Assistant / MQTT bridge with discovery.
- Recent-shows history and a persistent activity log.
- Setup export and import, an optional password, and protection against DNS rebinding and cross-site requests.
- Docker images for amd64 and arm64, and a systemd unit for running without Docker.
