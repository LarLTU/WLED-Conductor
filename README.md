<img src="assets/icon.svg" width="64" height="64" alt="">

# WLED Conductor

A small web app that keeps several [WLED](https://kno.wled.ge) controllers running one show together.

You add your controllers, put them in a **show group**, and give the group a list of steps (a preset number and how long to show it). On a schedule, for example sunset to sunrise, the conductor sends every controller the same preset number at the same moment. If one of them reboots, loses power, or someone changes it in the WLED app, the conductor puts it back on the current step as soon as it reconnects.

Each controller keeps **its own presets**. Preset 1 can be "Peppermint" on the tree and a matching red/white chase on the roofline. The conductor only decides *which number* plays *when*, so controllers with different props and segments stay in step without copying settings onto each other.

It runs on anything that runs Node.js 20+ or Docker: a Raspberry Pi, a mini PC, or an Unraid or Synology box.

> WLED Conductor is an independent project. It is not affiliated with or endorsed by the WLED project.

## Features

- **Add controllers** by IP or hostname, from mDNS auto-discovery, or with a subnet scan.
- **Live status** for every controller over WLED's WebSocket: online/offline, current preset, effect, colors, brightness, firmware and LED count. It falls back to HTTP polling if the socket is unavailable.
- **Shows**:
  - Ordered steps (preset + duration), built by hand or **imported from an existing WLED playlist preset**.
  - **Seasons**: give a group its own steps for Halloween, Christmas or any other yearly date range. On other dates it plays the everyday steps. A season can also have its **own show times** (for example, later nights on Christmas Eve), with or without its own steps; a season with only times keeps the steps that would play anyway (another season's, or the everyday steps). A show that runs past midnight keeps the steps it started with.
  - Schedules: sunset → sunrise with minute offsets, sunset → a set stop time (a curfew such as 23:00), fixed daily times (runs past midnight), always on, or manual only.
  - Pick the **days of the week** and a yearly **date range** (e.g. Dec 1 – Jan 6), so the show stops by itself after the season.
  - A **time zone** setting for set times, in case the server's own zone is wrong.
  - When the show ends, turn everything off or run a preset (e.g. your "Off" preset).
  - Positions are computed from the show's start time, so restarting the conductor resumes on the right step instead of starting over.
- **Automatic re-sync**: a controller that drifts (rebooted, turned off, changed by hand) is put back on the current step. Each controller is re-synced at most once every *N* seconds (default 10).
- **Transport controls**: Prev, Next, jump to a step, Restart, Pause, Stop, and Start show now.
- **Pause for testing**: any manual change puts the group **on hold**, so the conductor won't undo it while you test. Hold ends when you press Resume, or by itself when the next scheduled show starts, so a forgotten pause never costs a night. You can also have a pause end on its own after 15 minutes to 8 hours, counted from the last change; this is the way to do it with the *Always* or *Manual* schedules, which have no next show.
- **Master brightness** for the whole group, applied on top of every preset.
- **Preset matrix** listing which preset numbers exist on which controller. Steps flag presets that are missing on a controller.
  - **Copy a preset** from one controller to another (its look only; the target's segment layout is kept). The target's presets are backed up first.
  - **Compare a preset** across the group's controllers: effect, palette, colors, speed and segments side by side, with the differences marked.
  - **Preset numbering per controller**, for a controller whose presets are numbered differently: an offset (Garage uses the show's number + 10) and single overrides (the show's 4 is Garage's 17).
- **Quick look**: push one effect, palette and colors to every segment of every controller in a group, for checking wiring.
- **Backups**: the conductor keeps copies of each controller's `presets.json` and `cfg.json`. It takes one when you add a controller, before every restore, once a day, and about a minute after presets are saved on the controller (at most once an hour). Unchanged files aren't stored again, and up to 30 of each are kept. You can download any copy, restore presets from it or from a file, or restore a controller's settings (`cfg.json`), which restarts it.
- **Alerts** to your phone through [ntfy](https://ntfy.sh), a Discord webhook, or any JSON webhook (Home Assistant and others): when a controller is offline or out of step for a few minutes during a show, when a schedule can't run, and when something goes wrong in the conductor. Each problem is alerted once, also across a restart of the conductor, and again when it's fixed. Optionally a short report when each show ends.
- **Home Assistant / MQTT**: each group appears in Home Assistant as a device with a Show switch, Pause / Resume / Next buttons and status sensors (MQTT discovery), so the show can follow presence, a wall switch or an automation. See [Home Assistant / MQTT](#home-assistant--mqtt).
- **Setup file**: download your whole setup (controllers, groups, shows, schedules, settings) from Settings and import it on another machine. The setup it replaces is kept in `DATA_DIR`. The file includes the alert address and the MQTT password, so keep it private.
- **Optional password** (`PASSWORD`), and a host allow-list that blocks DNS-rebinding attacks.
- **Recent shows** on the Activity tab: when each show ran, and per controller how long it was offline, how long it was out of step (e.g. a missing preset) and how often it had to be put back on the show.
- **Activity log** of scene changes, re-syncs and connection events. It is kept across restarts (`DATA_DIR/activity.jsonl`), and the same lines go to stdout for `docker logs`.

## How syncing works

```
                ┌───────────────────────┐
  schedule ───▶ │    WLED Conductor     │ ── {"on":true,"ps":3} ──▶ Mega Tree   (preset 3 = Build-Up, tree version)
  steps         │ (Docker / Pi / Unraid)│ ── {"on":true,"ps":3} ──▶ Garage      (preset 3 = Build-Up, roofline version)
                └───────────▲───────────┘
                            └── live state over WebSocket: is everyone on preset 3? If not, re-send.
```

- Commands go out to all controllers in parallel over each controller's open WebSocket, so they land within a few milliseconds of each other.
- Every command includes `"udpn":{"nn":true}`. This stops a controller from rebroadcasting the change over WLED's UDP sync, which would copy one controller's segments onto another.
- A controller counts as in sync when it is on and its `ps` (current preset) matches the step. For a playlist step it is the running playlist (`pl`) that has to match. For steps whose preset turns the lights off, it counts as in sync when it is off.
- When the show ends, every controller gets the off command, including ones that were offline at that moment or that restart during the day (the conductor notices a restart from WLED's uptime counter).

## Quick start (Docker Compose)

```bash
git clone https://github.com/LarLTU/WLED-Conductor.git wled-conductor && cd wled-conductor
# edit TZ in docker-compose.yml, then:
docker compose up -d --build
```

Open `http://<server-ip>:8080`.

The compose file uses **host networking**. mDNS discovery needs it, and it is the simplest way to reach controllers on your LAN. In bridge mode, map port 8080 and add controllers by IP or with a subnet scan.

## Unraid

A ready-made multi-arch image (amd64 and arm64) is published to `ghcr.io/larltu/wled-conductor` on every push to `main`. You can also build it on the server with `docker build -t wled-conductor .`.

**Docker → Add Container**:

| Field | Value |
|---|---|
| Name | `wled-conductor` |
| Repository | `ghcr.io/larltu/wled-conductor:latest` (or `wled-conductor` if you built it yourself) |
| Network Type | `Host` |
| WebUI | `http://[IP]:[PORT:8080]` |
| Add Path | Container Path `/data` → Host Path `/mnt/user/appdata/wled-conductor` |
| Add Variable | Key `TZ` → `America/New_York` |
| Add Variable (optional) | Key `PORT` → `8080` (change if 8080 is taken) |
| Add Variable (optional) | Key `PASSWORD` → a password for the UI |
| Extra Parameters (Advanced View) | `--restart unless-stopped` (so a crashed container comes back by itself) |

Click **Apply**, then open the WebUI from the container's icon.

### Moving over from `wled_conductor.py`

1. **Stop the old Python container first** (`docker stop wled-conductor`, or Stop in the Docker tab) and remove it. Two conductors would fight over the lights. If you want to keep it around for now, give the new container a different name.
2. In the web UI: **Controllers → Add controller**, then add both controllers (they should appear under *Found on your network*).
3. **Settings → Location → Copy from controller**, then press **Save**.
4. **Shows → New show group**. Add both controllers, then use **Import WLED playlist…** and pick *Christmas Show (preset 6)*. That gives the same steps and timings as the `SCENES` list in the script.
5. Schedule: **Sunset → sunrise**, start `-1`, stop `-2`. When the show ends: **Run a preset → 8 · Off** (or Turn off).
6. Turn **Conductor on**. Keep each controller's boot preset set to **8 (Off)**, and keep WLED's own show timers removed.

## Run without Docker (Raspberry Pi, mini PC…)

Needs Node.js 20 or newer.

```bash
sudo git clone https://github.com/LarLTU/WLED-Conductor.git /opt/wled-conductor && cd /opt/wled-conductor
sudo npm ci && sudo npm run build && sudo npm prune --omit=dev
sudo cp deploy/wled-conductor.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now wled-conductor
journalctl -u wled-conductor -f   # logs
```

Data goes to `/var/lib/wled-conductor`. The service runs as an unprivileged dynamic user. On a Pi without a clock battery, also run `sudo systemctl enable systemd-time-wait-sync` so the conductor only starts once the clock is right. Fixed-time schedules use the machine's time zone (`timedatectl set-timezone America/New_York`) unless you pick one in Settings → Time zone.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Web UI / API port |
| `HOST` | `0.0.0.0` | Listen address |
| `DATA_DIR` | `./data` (`/data` in Docker) | Where `conductor.json` and backups are stored |
| `DISCOVERY` | `true` | Set to `false` to turn off mDNS discovery |
| `TZ` | system | Default time zone for fixed-time schedules and the times shown in the app. Settings → Time zone overrides it |
| `LOG_LEVEL` | `warn` | Web server log level |
| `ALLOWED_ORIGINS` | *(empty)* | Comma-separated extra origins allowed to use the API, e.g. `https://lights.example.com`. Only needed behind a reverse proxy that rewrites the `Host` header |
| `PASSWORD` | *(empty)* | Require this password to use the UI and API. Scripts can send it as `Authorization: Bearer <password>` or with Basic auth (any user name). After 10 wrong passwords from one address, that address is refused for 10 minutes (behind a reverse proxy every request comes from the proxy's address, so this applies to everyone) |
| `ALLOWED_HOSTS` | *(empty)* | Comma-separated domain names this server may be reached by, e.g. `lights.example.com`. IP addresses, `localhost`, single-word names (`unraid`) and local names (`.local`, `.lan`, `.home.arpa`…) always work. Needed when a reverse proxy passes a public domain in the `Host` header; `*` turns the check off |

Everything else is set in the UI and stored in `DATA_DIR`:

- `conductor.json`: controllers, groups, schedules, settings and the recent-shows history. A copy is kept as `conductor.json.bak` and restored automatically if the main file is ever unreadable (e.g. after a power cut); the UI tells you when that happens.
- `activity.jsonl`: the activity log (rotated at about 1 MB).
- `backups/`: copies of each controller's `presets.json` and `cfg.json`.

`GET /api/health` returns 503 if the show engine stops running, so Docker shows the container as *unhealthy*. Docker doesn't restart unhealthy containers by itself; on Unraid that is just a status you can see, or a trigger for a tool such as autoheal.

## Tips

- **Give controllers fixed IPs** (DHCP reservations) so the conductor always finds them.
- **Boot preset = Off** on every controller. A controller that reboots during the day stays dark, and one that reboots mid-show is put back on the right step within a second or two of reconnecting.
- **Steps should be regular presets**, not playlists. The conductor is the playlist now.
- **Pause before testing.** Changes made in the WLED app during a show are undone within the re-sync interval. Press **Pause**, or use the manual controls, which pause automatically.
- WLED allows only a few WebSocket clients at a time. The conductor uses one per controller. If a controller shows *polling* instead of *live*, close some WLED browser tabs.
- With no `PASSWORD` set, anyone on your network can use the UI. Set one before exposing the port, or put it behind a reverse proxy with authentication. Either way the API refuses requests and live-feed connections that come from other websites (checked with the browser's `Origin` header) and requests for unknown domain names (DNS rebinding), so a web page open on your network can't control the lights.

## Home Assistant / MQTT

Set the broker address (e.g. `mqtt://192.168.1.10:1883`, or `mqtts://` for TLS), user name and password in **Settings → Home Assistant / MQTT**. With discovery on, each group shows up in Home Assistant as a device called "*group name* lights" with:

- a **Show** switch (on = start the show now, off = stop),
- **Pause**, **Resume** and **Next step** buttons,
- **Status**, **Season**, **Scene** and **Controllers online** sensors.

Anything else that speaks MQTT can use the topics directly (the prefix is `wled-conductor` unless you change it):

| Topic | |
|---|---|
| `wled-conductor/status` | `online` / `offline` (retained; `offline` is also the last will) |
| `wled-conductor/<group id>/state` | JSON: `phase`, `showing`, `paused`, `enabled`, `step`, `steps`, `season`, `preset`, `preset_name`, `show_ends`, `next_show`, `online`, `controllers` (retained, sent on change) |
| `wled-conductor/<group id>/set` | `start`, `stop`, `pause`, `resume`, `next`, `prev` (also `ON` / `OFF`, or JSON `{"action": "pause"}`) |

The group id is shown in the help text on the Settings page. Deleting a group removes its device from Home Assistant.

## Development

```bash
npm install
npm run mock      # terminal 1: two fake WLED controllers on :9001 and :9002 (also on mDNS)
npm run dev       # terminal 2: API on :8080 (auto-restart) + UI on http://localhost:5173
npm test          # unit tests (schedule math, WLED helpers)
npm run typecheck
npm run build     # production build into dist/
npm run test:e2e  # build, then browser tests of the UI
```

The browser tests start their own fake controllers (on :9301 and :9302, not advertised) and the app (on :8790) with an empty setup in a temporary folder and discovery off, so they never touch real controllers. The first time, install the browser with `npx playwright install --only-shell chromium`.

To simulate a power cut on a mock controller: `curl -X POST 'http://127.0.0.1:9002/mock/reboot?down=8'`.

### Layout

```
server/            Fastify API, show engine, WLED connections, discovery, backups
  conductor.ts     the show engine (schedule → step → send → verify → re-sync)
  mqtt.ts          MQTT bridge and Home Assistant discovery
  auth.ts          optional password and host allow-list
  schedule.ts      sunset/sunrise and show-window math
  wled/            WLED HTTP client and live WebSocket connection
shared/            types and helpers used by both server and UI
web/               Preact UI (Vite)
tools/mock-wled.ts fake WLED controllers for development
test/              unit and API tests (node:test)
e2e/               browser tests (Playwright)
deploy/            systemd unit
```

### API

All endpoints are JSON. The UI receives a full snapshot over `GET /api/live` (WebSocket) whenever something changes.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/snapshot` | Everything the UI shows |
| GET | `/api/health` | Health check |
| GET | `/api/session` | Whether a password is required and whether this browser is signed in |
| POST | `/api/login` · `/api/logout` | `{password}` sign in (sets a cookie) · sign out |
| GET | `/api/export` | Download the whole setup |
| POST | `/api/import` | `{content}`: replace the setup with an exported file (the old one is kept in `DATA_DIR`) |
| POST | `/api/controllers` | Add `{host, name?}` |
| PATCH/DELETE | `/api/controllers/:id` | Rename / change host / remove |
| POST | `/api/controllers/:id/state` | `{on?, bri?, ps?}` (pauses its group's show) |
| POST | `/api/controllers/:id/refresh-presets` | Re-read presets.json |
| GET/POST | `/api/controllers/:id/backups` | List / take a backup |
| GET | `/api/controllers/:id/backups/:backupId` | Download a backup |
| POST | `/api/controllers/:id/restore-presets` | `{backupId}` or `{content}` |
| POST | `/api/controllers/:id/restore-cfg` | `{backupId}` of a `cfg.json` backup; restarts the controller |
| POST | `/api/controllers/:id/copy-preset` | `{fromControllerId, fromPresetId, toPresetId}` |
| GET | `/api/controllers/:id/location` | Lat/long from the controller's settings |
| POST | `/api/groups` | Create `{name}` |
| PATCH/DELETE | `/api/groups/:id` | Update steps, seasons, schedule, members, presetMap, resumeAfterMin… / delete |
| POST | `/api/groups/:id/import-playlist` | `{controllerId, presetId, seasonId?}` |
| GET | `/api/groups/:id/compare/:presetId` | A show preset on each controller (after its numbering), side by side |
| POST | `/api/groups/:id/actions` | `{action: start\|stop\|next\|prev\|jump\|hold\|resume\|preset\|power\|look, …}` |
| PATCH | `/api/settings` | `{latitude, longitude, timezone, alerts: {url, format, afterMinutes, summary}, mqtt: {url, username, password, prefix, homeAssistant}}` |
| POST | `/api/alerts/test` | Send a test alert with the saved alert settings |
| POST | `/api/discovery/rescan` · `/api/discovery/scan` | mDNS re-query · subnet scan `{subnet}` |

## Credits

WLED Conductor is made by DLL Digital.

## License

[MIT](LICENSE). WLED is a separate project with its own license; see [github.com/wled/WLED](https://github.com/wled/WLED).
