# Changelog

All notable changes to WLED Conductor are listed here. Versions follow [Semantic Versioning](https://semver.org): a new major version (2.0, 3.0…) may need bigger changes from you when you update. Minor and patch versions keep your setup working; the rare one that needs a small change from some people says so under *Before you update*.

## 1.3.0 - 2026-12-26

### Before you update

- **If you show the app on a dashboard, such as a Webpage card in Home Assistant**, set `ALLOWED_FRAMES` to the dashboard's address (for example `http://homeassistant.local:8123`). With Docker, add it to the container's environment and create the container again (Docker Compose: `docker compose up -d`); with the installer, add it to `/etc/wled-conductor.env` and run `sudo systemctl restart wled-conductor`. Without it, the card says "refused to connect". The Home Assistant entities (MQTT) are not affected.
- **If a backup program copies the data folder**, it must run as root or as the user the conductor runs as, because other users can't read `conductor.json` anymore. Or back up with Settings → **Download setup**.
- **If a script uses the settings in the API**: the alert and MQTT addresses now come back with `********` in place of their secrets. A script that points MQTT at another broker, or turns it back on, must send `mqtt.password` along.
- **After the update, refresh any page you left open** before you change settings in it. Saving the alerts from an old page turns Telegram alerts off, because it can't read the hidden bot token.

### Security

- Other websites can no longer show the app inside their own page, where they could trick you into clicking its buttons.
- The alert address no longer goes to the browser with its secrets in it. Settings shows `********` in place of a Telegram bot token, a webhook's path, or a password in an ntfy or MQTT address. To change one, enter the whole address or token again. Before, anyone who could open the app could read them on the Settings page.
- `conductor.json` and its copies are now readable only by the user the conductor runs as, because they hold your alert address and MQTT password. If you change which user the conductor runs as, make that user the owner of the data folder: it now stops with a message, rather than starting empty, when it can't read the files.
- When you change the MQTT broker address, or turn MQTT back on, Settings asks for the password again. Before, the saved password was sent to whatever server the new address led to. (The setup file still has the password in it, and anyone who can open the app can download that; set `PASSWORD` to prevent it.)
- The conductor closes a live connection that sends it a message over 4 KB. Before, it took messages of up to 100 MB, so a device on your network could use up the memory of a small computer such as a Raspberry Pi. The page itself never sends any.
- Updated ws, which carries the page's live updates and the links to controllers, to 8.23.4. It fixes two ways to slow down or stall the conductor over a live connection. Also updated mqtt, which talks to your MQTT broker, to 5.18.1; its security fixes are for features the conductor doesn't use.

### New

- The Shows page has a setup checklist: controllers, group, steps, location, and turning the conductor on. It ticks itself off, takes you to each part, and goes away when the show is set up. **Hide** puts it away for a group that doesn't need it.
- The Activity page can show **Problems only**: the latest 200 warnings and errors. A busy show fills the full list in a few hours, so older problems couldn't be found there.
- Install steps in the README for Synology (Container Manager), Proxmox (an LXC container with the installer), Windows and Mac (Docker Desktop), and for Home Assistant OS users, who run the conductor on another machine and connect it over MQTT.

### Shows

- The show card says what is going on in plain words: Running, Paused, Stopped, Off, or "Can't start yet" when there are no steps or the schedule can't run (with a link to Settings when the location is missing). After Stop during show hours it says the lights are off (or which end preset is on) and offers Start show now, where it used to say "On hold".
- A paused show now ends at its usual time: the lights go off, or the group's end preset runs. Before, a forgotten pause left the lights on until the next show started. A pause or manual change made outside show hours still lasts until the next show or Resume, and the card says when a pause will end.
- The end-of-show report is sent once, when the show is over, and covers the whole night with its breaks. Before, every pause sent one.
- A night that was paused or stopped for a while is one show under Recent shows, with its breaks listed. Before, each pause made a new show. (A show that is always on has no nights, so there each pause still starts a new line.)
- Sunset and sunrise times are set in words, such as "15 minutes before sunset", in place of negative numbers. How often a controller is re-synced moved to Advanced, at the bottom of the Schedule card. The preview also says so when a set stop time is too early for a show.
- Saving a location or time zone in Settings that would start a show right away (because it is show time there now) asks first. Before, the lights came on without a word.

### Easier to use

- The Settings page is in parts: Basics, Notifications, Advanced, and Backup and about. The cards under Advanced (Home Assistant / MQTT, energy use, controller addresses) are folded and show their state; click one to open it.
- Leaving a page with unsaved changes (another tab, another group, Back, or closing the browser tab) asks first. Before, edited steps, schedules and settings were lost without a word.
- Closing a dialog where you changed a season, a one-off date, a controller or a group's controllers (with Escape, the X, or a click outside) asks first. Before, the changes were gone without a word. Selecting text across the edge of a dialog no longer closes it.
- An edit to the steps or the schedule made while a save is finishing is kept. Before, it was dropped without a word.
- The fields of a settings card are locked for the moment it takes to save. Before, something typed in that moment was dropped without a word. When another tab or an imported setup changes a card you are editing, the card takes over the new settings, as before, and now says so.
- A controller that can't be reached says "Not responding. Check its power and Wi-Fi." instead of a code such as `UND_ERR_SOCKET`.
- When restoring a controller's settings fails or isn't confirmed, the message says what to do next, and not to turn the controller off meanwhile.
- Easier to use with a keyboard or a screen reader: a dialog has a name, keeps the keyboard inside it, and gives it back to the button that opened it. Colored and faint text is easier to read, most of all in the light theme, and buttons are bigger on a phone.
- Fixed spacing and widths across the app: buttons and notices no longer touch the text above them, the sign-in form and Settings page have their intended width, and labels such as “Stop at” and “Days the show starts” look like the other labels. Long names no longer run off a phone screen.

### Connections and speed

- The app opens faster: its files are sent compressed (about a third of the size), and the browser keeps them until the next update.
- MQTT works with a password and no user name, and Settings says what is wrong when the broker can't be reached or refuses the login, and keeps trying. Before, it could say "Connecting…" forever, and gave up after one refused login.
- The conductor uses less memory and stops faster. A page that stops reading, such as on a phone that went to sleep, has only one update kept for it, where all of them piled up before, and it no longer holds up stopping or updating the conductor for 30 seconds. A reply over 4 MB from a controller is cut off, so a broken device can't fill the memory.
- A page you just opened no longer misses a setting that was changed and changed back at that moment.

## 1.2.0 - 2026-12-21

- Raspberry Pi installer: one command (`curl -fsSL https://raw.githubusercontent.com/LarLTU/WLED-Conductor/main/scripts/install.sh | sudo bash`) installs the conductor on a Raspberry Pi 3, 4, 5 or Zero 2 W with a 64-bit Raspberry Pi OS, or on any 64-bit Debian or Ubuntu machine, with its own Node.js and a service that starts at boot. Run it again to update; `--uninstall` removes it and keeps your setup. Settings go in `/etc/wled-conductor.env`. On a Pi, the conductor waits up to 2 minutes at startup for the clock to be set. The new [Raspberry Pi guide](docs/raspberry-pi.md) lists what you need and walks through it. Each release now comes with `wled-conductor.tar.gz`, the ready-built app the installer uses. A copy you built from source in `/opt/wled-conductor` is moved aside, and its setup kept.
- "Lights off" now turns every controller's lights off, even when the show ends with a preset (such as a daytime look), and keeps them off until the next show starts or you press Resume. Stop still ends the show the usual way. With the lights off, the card offers Start show now as well as Resume, and Stop leaves them off. Turning the lights off by hand after Stop keeps them off the same way, also on a controller that restarts. In Home Assistant it is a new Lights off button; over MQTT and the API it is the `lights-off` command.
- Start (from the card, MQTT or the API) while a show is paused or the lights are off during show hours now plays the scheduled show from step 1, instead of counting it as a show started by hand. Turning the conductor off during a rehearsal no longer leaves the lights on after Stop or Lights off.
- Telegram alerts: choose Telegram under Settings → Alerts, paste a bot token from @BotFather, and press "Find chat ID" to pick the chat (yourself, a group or a channel). Problems and the test alert make a sound; "fixed" messages and show reports arrive silently. Find chat ID shows whose chat it found, since anyone can message a bot. In the API, `format: "telegram"` takes `url: "https://api.telegram.org/bot<token>"` and a `chatId`.
- Security: updated Fastify, the web server inside the conductor, to 5.12.10. It fixes a way to get past the password when a browser disconnects at the wrong moment, and ways to slow down or crash the server with crafted requests. Also updated ws, which carries the page's live updates and the links to controllers, to 8.23.3, fixing two ways to use up the conductor's memory or crash it over a live connection.

## 1.1.1 - 2026-12-09

- A new logo: a conductor's baton under a string of lights, in place of the "WC" placeholder (the browser tab, the page header and the README).
- The page footer links to the GitHub repository.

## 1.1.0 - 2026-12-09

- The Docker image now runs on Node.js 26 (the current LTS release).
- A controller added by IP that stops answering is found again by its MAC address, through mDNS or a scan of its old subnet (after 2 minutes, then less often), and the conductor switches to its new address. It can be turned off in Settings → Controller addresses. Controllers added by hostname are left alone.
- Rehearsal: a "Rehearse…" button plays every step of the show (or of a season) for a few seconds each on all controllers, with Prev and Next to move through it. Afterwards the show carries on where it would have been, or the lights go off. Next on the last step ends it. Also as the `rehearse` and `rehearse-end` group actions.
- Power and energy: each controller card shows WLED's estimated power in watts, and a note when the brightness limiter is holding the lights back. Energy is added up per show and controller, with totals for the last 7 and 30 days and an approximate cost (price per kWh in Settings → Energy use) on the Activity tab and in the end-of-show report. Needs WLED's brightness limiter on; set each controller's LED voltage in its Edit dialog (5 V unless changed).
- A controller's stored MAC address is no longer replaced when a different controller answers at its address (for example after two IPs were swapped). The conductor leaves the device at that address alone, so it doesn't play the wrong show, and the controller card says so, with "use this controller" for a replaced controller. When a controller moves to the address of a missing one, the two swap addresses, so two controllers never share one. Scans for a missing controller stop after a week (mDNS still finds it).
- Controller health: a 7-day Wi-Fi signal chart on each controller card, with restarts marked and its time online and frame rate (point at, tap or arrow-key through the hours for each one's figures). A signal that stays below 30% for half an hour, or three restarts within 12 hours, is logged and sent as an alert. Restarts the conductor asks for (a settings fix or restore) don't count. The figures are kept in `health.json` in the data folder.
- WLED settings check: each controller's settings are read when it comes online and every 6 hours, and its card warns about ones that upset the show: UDP sync sending to other controllers (or receiving from one that sends), WLED timers that run presets, a running nightlight, realtime data taking over, and a power-up setting that turns the lights on (or doesn't use the group's off preset). "WLED settings" on the card lists them with one-click fixes; changing `cfg.json` backs it up first and restarts the controller.
- One-off dates: skip a night, add a show on a date the schedule skips, or give one night its own start and stop times, under "Next 14 nights" on a group's page. The show card has "Skip tonight" (or the next show's day) and, while a scheduled show runs, "+30 min". Past dates are removed after two days. For an evening show, a start time between midnight and 6:00 is a late start that night. A night that runs on into the next night's show is shown as joined. Also as the `skip-night`, `set-night` and `extend` group actions and `exceptions` on a group.
- "Next 14 nights": each night's start and stop time, which season's steps play, and why a night has no show (not a show day, outside the dates, skipped). Also at `GET /api/groups/:id/upcoming`.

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
