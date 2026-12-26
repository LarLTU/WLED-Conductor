<div align="center">
  <img src="assets/icon.svg" width="128" height="128" alt="WLED Conductor logo: a conductor's baton and five colored lights">
  <h1>WLED Conductor</h1>
  <p><strong>Run one light show across several <a href="https://kno.wled.ge">WLED</a> controllers, in sync, on a schedule.</strong></p>
  <p>
    <a href="https://github.com/LarLTU/WLED-Conductor/releases"><img src="https://img.shields.io/github/v/release/LarLTU/WLED-Conductor?color=f97316" alt="Latest release"></a>
    <a href="https://github.com/LarLTU/WLED-Conductor/actions/workflows/docker.yml"><img src="https://img.shields.io/github/actions/workflow/status/LarLTU/WLED-Conductor/docker.yml?branch=main&label=build" alt="Build"></a>
    <a href="https://github.com/LarLTU/WLED-Conductor/pkgs/container/wled-conductor"><img src="https://img.shields.io/badge/docker-ghcr.io-2496ed?logo=docker&logoColor=white" alt="Docker image on ghcr.io"></a>
    <img src="https://img.shields.io/badge/runs%20on-Raspberry%20Pi%20%C2%B7%20Unraid%20%C2%B7%20Synology%20%C2%B7%20Proxmox-c51a4a" alt="Runs on Raspberry Pi, Unraid, Synology and Proxmox">
    <a href="LICENSE"><img src="https://img.shields.io/github/license/LarLTU/WLED-Conductor" alt="MIT license"></a>
  </p>
</div>

You add your controllers, put them in a **show group**, and give the group a list of steps (a preset number and how long to show it). On a schedule, for example sunset to sunrise, the conductor sends every controller the same preset number at the same moment. If one of them reboots, loses power, or someone changes it in the WLED app, the conductor puts it back on the current step as soon as it reconnects.

Each controller keeps **its own presets**. Preset 1 can be "Peppermint" on the tree and a matching red/white chase on the roofline. The conductor only decides *which number* plays *when*, so controllers with different props and segments stay in step without copying settings onto each other.

It runs on anything that runs Docker or Node.js 22+: a Raspberry Pi, a mini PC, an Unraid or Synology box, or a Proxmox container.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/show-light.png">
  <img src="docs/screenshots/show.png" alt="A show group running on three controllers, with the show steps and the sunset-to-sunrise schedule">
</picture>

<p>
  <img src="docs/screenshots/controllers.png" width="68%" alt="The Controllers tab: each controller's live preset, colors, effect, power use, firmware and Wi-Fi signal over the last 7 days">
  <img src="docs/screenshots/phone.png" width="27%" alt="The show on a phone">
</p>

> WLED Conductor is an independent project. It is not affiliated with or endorsed by the WLED project.

## Contents

- [Features](#features)
- [Install](#install): [Docker Compose](#docker-compose) · [Docker](#docker) · [Unraid](#unraid) · [Synology](#synology) · [Raspberry Pi / Linux without Docker](#raspberry-pi--linux-without-docker) · [Proxmox](#proxmox) · [Windows and Mac](#windows-and-mac) · [Home Assistant OS](#home-assistant-os) · [Build from source](#build-from-source)
- [Your first show](#your-first-show)
- [Updating and backups](#updating-and-backups)
- [Configuration](#configuration)
- [Home Assistant / MQTT](#home-assistant--mqtt)
- [Tips](#tips)
- [Troubleshooting](#troubleshooting)
- [How syncing works](#how-syncing-works)
- [Contributing](#contributing) · [License](#license)

## Features

- 🔌 **Add controllers** by IP or hostname, from mDNS auto-discovery, or with a subnet scan. A controller added by IP that turns up at a new address (a router change, an expired DHCP lease) is found again by its MAC address and followed there. If a different controller answers at its address, the conductor leaves that one alone until you say it's the replacement.
- 📡 **Live status** for every controller over WLED's WebSocket: online/offline, current preset, effect, colors, brightness, firmware, LED count and estimated power use (with a note when WLED's brightness limiter is holding the lights back). It falls back to HTTP polling if the socket is unavailable.
- 🎄 **Shows**:
  - Ordered steps (preset + duration), built by hand or **imported from an existing WLED playlist preset**.
  - **Seasons**: give a group its own steps for Halloween, Christmas or any other yearly date range. On other dates it plays the everyday steps. A season can also have its **own show times** (for example, later nights on Christmas Eve), with or without its own steps; a season with only times keeps the steps that would play anyway (another season's, or the everyday steps). A show that runs past midnight keeps the steps it started with.
  - Schedules: sunset → sunrise, or some minutes before or after either; sunset → a set stop time (a curfew such as 23:00), fixed daily times (runs past midnight), always on, or manual only.
  - Pick the **days of the week** and a yearly **date range** (e.g. Dec 1 – Jan 6), so the show stops by itself after the season.
  - **One-off dates**: skip a night (a party, a storm, a trip), add a show on a date the schedule would skip, or give one night other times (until 1:00 on New Year's Eve), without touching the schedule. "Skip tonight" and "+30 min" are on the show card; past dates clear themselves.
  - A **next 14 nights** preview with each night's start and stop time, which season's steps play, and why a night has no show.
  - A **time zone** setting for set times, in case the server's own zone is wrong.
  - When the show ends, turn everything off or run a preset (e.g. your "Off" preset).
  - Positions are computed from the show's start time, so restarting the conductor resumes on the right step instead of starting over.

  <img src="docs/screenshots/nights.png" width="400" alt="The next 14 nights: each night's start and stop time, a season with its own times, a skipped night and a night that runs later">
- 🔁 **Automatic re-sync**: a controller that drifts (rebooted, turned off, changed by hand) is put back on the current step. Each controller is re-synced at most once every *N* seconds (default 10).
- ⏯️ **Transport controls**: Prev, Next, jump to a step, Restart, Pause, Stop, and Start show now.
- 🎭 **Rehearsal**: play every step of the show (or of a season) for a few seconds each on all controllers, to check each preset on every prop in daylight. Afterwards the show carries on where it would have been, or the lights go off.
- ⏸️ **Pause for testing**: any manual change **pauses** the show, so the conductor won't undo it while you test. The pause ends when you press Resume, or by itself when the paused show was due to end (the lights then go off as usual) or the next scheduled show starts, so a forgotten pause never leaves the lights on all day or costs a night. You can also have a pause end on its own after 15 minutes to 8 hours, counted from the last change; this is the way to do it with the *Always* or *Manual* schedules, which have no next show.
- 🔆 **Master brightness** for the whole group, applied on top of every preset.
- 🧮 **Preset matrix** listing which preset numbers exist on which controller. Steps flag presets that are missing on a controller.
  - **Copy a preset** from one controller to another (its look only; the target's segment layout is kept). The target's presets are backed up first.
  - **Compare a preset** across the group's controllers: effect, palette, colors, speed and segments side by side, with the differences marked.
  - **Preset numbering per controller**, for a controller whose presets are numbered differently: an offset (the roofline uses the show's number + 10) and single overrides (the show's 4 is the roofline's 17).

  <img src="docs/screenshots/presets.png" width="56%" alt="The preset matrix: each preset number and its name on every controller">
  <img src="docs/screenshots/compare.png" width="40%" alt="Comparing preset 1 across three controllers, with the one different setting marked">
- 👀 **Quick look**: push one effect, palette and colors to every segment of every controller in a group, for checking wiring.
- 📶 **Controller health**: each controller card shows its Wi-Fi signal over the last 7 days, with restarts marked, its time online and frame rate (hover for each hour). A signal that stays weak, or a controller that restarts three times in 12 hours (often the power supply, a loose connection or water in a connector), is reported in the activity log and as an alert.
- 🩺 **WLED settings check**: each controller's own settings are read when it comes online and every few hours, and its card says when one can upset the show: UDP sync sending its changes to other controllers or following theirs, WLED's own timers switching presets, a running nightlight, realtime data (E1.31, DDP…) taking over, or lights that come on after a power cut. Most have a one-click fix; settings changes back up `cfg.json` first and restart the controller.
- 💾 **Backups**: the conductor keeps copies of each controller's `presets.json` and `cfg.json`. It takes one when you add a controller, before every restore, once a day, and about a minute after presets are saved on the controller (at most once an hour). Unchanged files aren't stored again, and up to 30 of each are kept. You can download any copy, restore presets from it or from a file, or restore a controller's settings (`cfg.json`), which restarts it.
- 🔔 **Alerts** to your phone through [ntfy](https://ntfy.sh), a Telegram bot, a Discord webhook, or any JSON webhook (Home Assistant and others): when a controller is offline or out of step for a few minutes during a show, when a schedule can't run, and when something goes wrong in the conductor. Each problem is alerted once, also across a restart of the conductor, and again when it's fixed. Optionally a short report when each show ends.
  - **Telegram**: make a bot with [@BotFather](https://t.me/BotFather) (`/newbot`), paste its token under Settings → Alerts → Telegram, press Start in a chat with your new bot (or add it to a group), then press **Find chat ID**. Problems and the test alert make a sound; “fixed” messages and show reports arrive silently.
- ⚡ **Energy use**: WLED's own power estimate is added up for each show and controller, with totals and an approximate cost (set a price per kWh in Settings) on the Activity tab. WLED only reports it with its brightness limiter turned on; set each controller's LED voltage under Controllers → Edit.
- 🏠 **Home Assistant / MQTT**: each group appears in Home Assistant as a device with a Show switch, Pause / Resume / Next / Lights off buttons and status sensors (MQTT discovery), so the show can follow presence, a wall switch or an automation. See [Home Assistant / MQTT](#home-assistant--mqtt).
- 📦 **Setup file**: download your whole setup (controllers, groups, shows, schedules, settings) from Settings and import it on another machine.
- 🔒 **Optional password** (`PASSWORD`), and a host allow-list that blocks DNS-rebinding attacks.
- 📊 **Recent shows** on the Activity tab: when each show ran, and per controller how long it was offline, how long it was out of step (e.g. a missing preset) and how often it had to be put back on the show. A night with pauses is one show, with its breaks listed.

  <img src="docs/screenshots/activity.png" width="720" alt="Recent shows on the Activity tab, with energy use and cost per night and a night when one controller was offline">
- 📝 **Activity log** of scene changes, re-syncs and connection events, kept across restarts, with a **Problems only** view that goes further back.

## Install

You need one or more WLED controllers on your network, and a machine that stays on (the conductor has to be running for the show to run). Images are published for 64-bit machines (`amd64` and `arm64`). On a Raspberry Pi, use a 64-bit OS; the [one-line installer](#raspberry-pi--linux-without-docker) is the easiest way to set it up there.

Releases are listed on the [Releases page](https://github.com/LarLTU/WLED-Conductor/releases). The image `ghcr.io/larltu/wled-conductor` has these tags:

| Tag | What it is |
|---|---|
| `latest` | The newest release |
| `1` | The newest 1.x release: updates that keep your setup working |
| `1.0.0` (etc.) | Exactly that release |
| `edge` | The newest commit on `main`, not yet released. For testing |

### Docker Compose

```bash
mkdir wled-conductor && cd wled-conductor
curl -fsSLO https://raw.githubusercontent.com/LarLTU/WLED-Conductor/main/docker-compose.yml
# edit TZ in docker-compose.yml (and add PASSWORD if you like), then:
docker compose up -d
```

Open `http://<server-ip>:8080`, then follow [Your first show](#your-first-show).

The compose file uses **host networking**. mDNS discovery needs it, and it is the simplest way to reach controllers on your LAN. In bridge mode, map port 8080 and add controllers by IP or with a subnet scan.

### Docker

```bash
docker run -d --name wled-conductor --network host --restart unless-stopped \
  -e TZ=America/New_York \
  -v "$PWD/wled-conductor-data:/data" \
  ghcr.io/larltu/wled-conductor:1
```

### Unraid

**Docker → Add Container**:

| Field | Value |
|---|---|
| Name | `wled-conductor` |
| Repository | `ghcr.io/larltu/wled-conductor:1` |
| Network Type | `Host` |
| WebUI | `http://[IP]:[PORT:8080]` |
| Add Path | Container Path `/data` → Host Path `/mnt/user/appdata/wled-conductor` |
| Add Variable | Key `TZ` → your time zone, e.g. `America/New_York` |
| Add Variable (optional) | Key `PORT` → `8080` (change if 8080 is taken) |
| Add Variable (optional) | Key `PASSWORD` → a password for the UI |
| Extra Parameters (Advanced View) | `--restart unless-stopped` (so a crashed container comes back by itself) |

Click **Apply**, then open the WebUI from the container's icon.

### Synology

Needs DSM 7.2 or newer and a model that can run **Container Manager**. If Package Center doesn't offer Container Manager, your model can't run containers; Synology lists the models that can on the [Container Manager page](https://www.synology.com/dsm/packages/ContainerManager).

1. In **Package Center**, install **Container Manager**. It creates a shared folder called `docker`.
2. In **File Station**, make a folder `wled-conductor` inside `docker`, and a folder `data` inside that.
3. In **Container Manager → Project → Create**:
   - Project name: `wled-conductor`
   - Path: `/docker/wled-conductor`
   - Source: *Create docker-compose.yml*, and paste in [docker-compose.yml](docker-compose.yml). Change `TZ` to your time zone (and add `PASSWORD` if you like).
4. Press **Next** until you reach **Done**. It downloads the image and starts the conductor.

Open `http://<nas-ip>:8080`, then follow [Your first show](#your-first-show).

- If something else on the NAS already uses port 8080, change `PORT` in the project's YAML to a free port.
- If the DSM firewall is on (Control Panel → Security → Firewall), allow the port.
- If your controllers don't show up under *Found on your network*, add them by IP or with a subnet scan.
- To update, turn on SSH (Control Panel → Terminal & SNMP), connect to the NAS, go to the project folder (usually `/volume1/docker/wled-conductor`; File Station → Properties shows where it is) and run `sudo docker-compose pull && sudo docker-compose up -d`.

### Raspberry Pi / Linux without Docker

On a Raspberry Pi 3, 4, 5 or Zero 2 W with Raspberry Pi OS (64-bit), or any other 64-bit Debian or Ubuntu machine, one command installs the conductor as a service that starts at boot:

```bash
curl -fsSL https://raw.githubusercontent.com/LarLTU/WLED-Conductor/main/scripts/install.sh | sudo bash
```

It installs its own Node.js (from nodejs.org, so it doesn't matter which one the system has), the newest release, and a `wled-conductor` service that runs as an unprivileged user. Then open the address it shows, such as `http://raspberrypi.local:8080`. Run the same command again to update.

The **[Raspberry Pi guide](docs/raspberry-pi.md)** covers what you need, preparing the SD card, settings (in `/etc/wled-conductor.env`), logs, backups and uninstalling.

### Proxmox

Run the installer in a Debian LXC container:

1. **Create CT** from the Debian 12 or 13 template. On the first page, leave **Unprivileged container** and **Nesting** ticked. 1 core, 512 MB of memory and a 4 GB disk are plenty. Put it on the bridge that connects to your home network (usually `vmbr0`), with DHCP and a reservation in your router, or a fixed address.
2. Start it, open its **Console** and log in as `root`. Set its time zone first (the template starts on UTC; the clock itself comes from the Proxmox host). The template has no `sudo` and no `curl`, so run:

   ```bash
   timedatectl set-timezone America/New_York
   apt update && apt install -y curl
   curl -fsSL https://raw.githubusercontent.com/LarLTU/WLED-Conductor/main/scripts/install.sh | bash
   ```

Open the address the installer shows. Updating, settings and logs work as in the [Raspberry Pi guide](docs/raspberry-pi.md), without `sudo`.

If the service doesn't start and `journalctl -u wled-conductor` shows `226/NAMESPACE`, Nesting is off: turn it on in Options → Features and restart the container. A Debian or Ubuntu VM works too: use the installer as on any other Linux machine.

### Windows and Mac

Install [Docker Desktop](https://www.docker.com/products/docker-desktop/). On Windows and Mac, host networking doesn't reach your home network the way it does on Linux, so map the port instead:

```
docker run -d --name wled-conductor -p 8080:8080 --restart unless-stopped -e TZ=America/New_York -v wled-conductor-data:/data ghcr.io/larltu/wled-conductor:1
```

Open `http://localhost:8080`. Your setup is kept in a Docker volume, not a folder you can see, so back it up with Settings → **Download setup**.

- Controllers won't show up under *Found on your network*. Add each one by IP address, or scan your home subnet: type it in, for example `192.168.1.0/24`.
- The show only runs while the computer is awake and Docker Desktop is running. Turn off sleep, and turn on *Start Docker Desktop when you sign in* (Docker Desktop → Settings → General). A machine that is always on, such as a Raspberry Pi, is a better home for it.

### Home Assistant OS

Home Assistant OS (also on Home Assistant Green and Yellow) only runs add-ons, so the conductor can't run on it. Run it on another machine that stays on, such as a Raspberry Pi, a NAS or a mini PC, and connect it to Home Assistant over MQTT:

1. In Home Assistant, install the **Mosquitto broker** add-on and the **MQTT** integration, if you don't have them yet.
2. In the conductor's **Settings → Home Assistant / MQTT** (under Advanced; click it to open), enter `mqtt://<home-assistant-ip>:1883` and the user name and password of a Home Assistant user. Use the IP address: the conductor may not find `homeassistant.local`.

Each show group then shows up as a device in Home Assistant (see [Home Assistant / MQTT](#home-assistant--mqtt)). If Home Assistant runs in Docker on a Linux machine, you can run the conductor next to it with [Docker Compose](#docker-compose).

### Build from source

For development, or a system the installer doesn't cover. Needs Node.js 22 or newer and git. To run it as a service with `deploy/wled-conductor.service`, Node.js has to be installed for the whole system (in `/usr/bin` or `/usr/local/bin`): the service can't use one installed with `nvm`, which lives in your home folder.

```bash
sudo git clone https://github.com/LarLTU/WLED-Conductor.git /opt/wled-conductor && cd /opt/wled-conductor
sudo git checkout "$(sudo git describe --tags --abbrev=0)"   # the newest release
sudo npm ci && sudo npm run build && sudo npm prune --omit=dev
sudo cp deploy/wled-conductor.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now wled-conductor
journalctl -u wled-conductor -f   # logs
```

Data goes to `/var/lib/wled-conductor`. The service runs as an unprivileged dynamic user; to set `PASSWORD` or other options, run `sudo systemctl edit wled-conductor` and add `Environment=PASSWORD=…` under `[Service]`. If you run the installer later, it moves this copy aside and keeps your setup and settings.

On a Pi without a clock battery, also run `sudo systemctl enable systemd-time-wait-sync` so the conductor only starts once the clock is right (the installer does this for you, with a 2-minute limit). Fixed-time schedules use the machine's time zone (`timedatectl set-timezone America/New_York`) unless you pick one in Settings → Time zone.

## Your first show

The Shows page has a checklist of the main steps, with a button that takes you to each one.

1. **Prepare the controllers.** In each controller's own WLED app, save the looks you want as presets. Give the same look the same number on every controller (preset 1 = "Peppermint" everywhere, even if it looks different on each prop). Set the **boot preset** to an "Off" preset, and remove any WLED timers or playlists that start a show by themselves: the conductor runs the show now.
2. **Add the controllers.** Controllers → **Add controller**. Controllers on your network appear under *Found on your network*; you can also type an IP address or scan a subnet. Give them fixed addresses (DHCP reservations in your router) so they can always be found.
3. **Set your location.** In Settings → Location, type your latitude and longitude, or copy them from a controller's WLED *Time & Macros* settings, then press **Save**. Sunset and sunrise are worked out from it.
4. **Make a show group.** Shows → **New show group**, then add its controllers.
5. **Add the steps.** Add presets and how long each one plays, or use **Import WLED playlist…** to turn a playlist you already have on a controller into steps. A step marked as missing means that preset number doesn't exist on one of the controllers.
6. **Pick the schedule**, e.g. **Sunset → sunrise**, and what happens when the show ends (turn off, or run your "Off" preset).
7. **Turn the conductor on** with the *Conductor off / on* switch on the group's card. Press **Start show now** to see it right away; outside show hours it waits for the schedule.

To try something in the WLED app during a show, press **Pause** first, otherwise the conductor puts the controller back on the show within a few seconds.

## Updating and backups

**Docker Compose:** `docker compose pull && docker compose up -d`. **Docker / Unraid:** pull the image again and re-create the container (on Unraid: *Check for Updates*, then *Apply Update*). **Synology:** see [Synology](#synology). **Raspberry Pi / Proxmox / installer:** run the install command again. **From source:** in `/opt/wled-conductor`, run `sudo git fetch --tags && sudo git checkout <new tag>`, then the `npm ci` / `build` / `prune` line from the install, then `sudo systemctl restart wled-conductor`.

Look at *Before you update* in the [changelog](CHANGELOG.md) first: it says when a version needs a change from you. Most don't, but a new major version (2.0 and so on) can.

Everything the conductor knows lives in the data folder (`/data` in the container, `DATA_DIR` otherwise). To back it up, copy that folder (as root, or as the user the conductor runs as: `conductor.json` holds your alert and MQTT secrets, so other users can't read it), or use Settings → **Download setup**, which is a single file you can import on another machine. Copies of your controllers' presets and settings are in `backups/` inside it.

## Configuration

| Env var | Default | Meaning |
|---|---|---|
| `PORT` | `8080` | Web UI / API port |
| `HOST` | `0.0.0.0` | Listen address |
| `DATA_DIR` | `./data` (`/data` in Docker, `/var/lib/wled-conductor` with the installer) | Where `conductor.json` and backups are stored |
| `DISCOVERY` | `true` | Set to `false` to turn off mDNS discovery |
| `TZ` | system | Default time zone for fixed-time schedules and the times shown in the app. Settings → Time zone overrides it |
| `LOG_LEVEL` | `warn` | Web server log level |
| `PASSWORD` | *(empty)* | Require this password to use the UI and API. Scripts can send it as `Authorization: Bearer <password>` or with Basic auth (any user name). After 10 wrong passwords from one address, that address is refused for 10 minutes (behind a reverse proxy every request comes from the proxy's address, so this applies to everyone). Changing it signs everyone out |
| `ALLOWED_HOSTS` | *(empty)* | Comma-separated domain names this server may be reached by, e.g. `lights.example.com`. IP addresses, `localhost`, single-word names (`unraid`) and local names (`.local`, `.lan`, `.home.arpa`…) always work. Needed when a reverse proxy passes a public domain in the `Host` header; `*` turns the check off |
| `ALLOWED_ORIGINS` | *(empty)* | Comma-separated extra origins allowed to use the API, e.g. `https://lights.example.com`. Only needed behind a reverse proxy that rewrites the `Host` header |
| `ALLOWED_FRAMES` | *(empty)* | Comma-separated sites that may show the app inside their own page, e.g. `http://homeassistant.local:8123` for a Webpage card in Home Assistant. Write each one as it is in the browser's address bar, up to the port (a name without `_`, or an IPv4 address; browsers don't take others here). `*` allows any site, which lets a hostile one trick you into clicking the app's buttons |

Everything else is set in the UI and stored in the data folder:

- `conductor.json`: controllers, groups, schedules, settings and the recent-shows history. A copy is kept as `conductor.json.bak` and restored automatically if the main file is ever unreadable (e.g. after a power cut); the UI tells you when that happens.
- `activity.jsonl`: the activity log (rotated at about 1 MB). The same lines go to stdout, for `docker logs`.
- `backups/`: copies of each controller's `presets.json` and `cfg.json`.

`GET /api/health` returns 503 if the show engine stops running, so Docker shows the container as *unhealthy*. Docker doesn't restart unhealthy containers by itself; on Unraid that is just a status you can see, or a trigger for a tool such as autoheal.

## Home Assistant / MQTT

Set the broker address (e.g. `mqtt://192.168.1.10:1883`, or `mqtts://` for TLS), user name and password in **Settings → Home Assistant / MQTT** (under Advanced; click it to open). With discovery on, each group shows up in Home Assistant as a device called "*group name* lights" with:

- a **Show** switch (on = start the show now, off = stop),
- **Pause**, **Resume**, **Next step** and **Lights off** buttons (Lights off turns every controller off until the next show, whatever the show does when it ends),
- **Status**, **Season**, **Scene** and **Controllers online** sensors.

Anything else that speaks MQTT can use the topics directly (the prefix is `wled-conductor` unless you change it):

| Topic | |
|---|---|
| `wled-conductor/status` | `online` / `offline` (retained; `offline` is also the last will) |
| `wled-conductor/<group id>/state` | JSON: `phase`, `showing`, `paused`, `enabled`, `step`, `steps`, `season`, `preset`, `preset_name`, `show_ends`, `next_show`, `online`, `controllers` (retained, sent on change) |
| `wled-conductor/<group id>/set` | `start`, `stop`, `lights-off`, `pause`, `resume`, `next`, `prev` (also `ON` / `OFF`, or JSON `{"action": "pause"}`) |

The group id is shown in the help text under Settings → Home Assistant / MQTT. Deleting a group removes its device from Home Assistant. There is also an HTTP API; see [docs/API.md](docs/API.md).

To show the app itself on a Home Assistant dashboard (a Webpage card), set `ALLOWED_FRAMES` to your Home Assistant address, such as `http://homeassistant.local:8123`, and restart the conductor (with Docker, create the container again, such as with `docker compose up -d`). If you open Home Assistant by more than one address, list them all, with commas between. If Home Assistant is opened over `https`, the app needs `https` too. With `PASSWORD` set, you can only sign in there when both use `http` or both use `https`, and both are opened by the same host name or IP address, or by names under the same domain of yours (`https://ha.example.com` and `https://lights.example.com`). The MQTT entities work in every case.

## Tips

- **Give controllers fixed IPs** (DHCP reservations) so the conductor always finds them. If an address changes anyway, the conductor looks for the controller by its MAC address (mDNS, and a scan of its old subnet after 2 minutes) and switches to the new address. Turn this off in Settings → Controller addresses, under Advanced.
- **Boot preset = Off** on every controller. A controller that reboots during the day stays dark, and one that reboots mid-show is put back on the right step within a second or two of reconnecting.
- **Steps should be regular presets**, not playlists. The conductor is the playlist now.
- **Use the same WLED version on every controller in a group.** Effects and palettes change between WLED releases, so the same preset can look different on different firmware.
- **Pause before testing.** Changes made in the WLED app during a show are undone within the re-sync interval. Press **Pause**, or use the manual controls, which pause automatically.
- **Set a password** (`PASSWORD`) if anyone else uses your network, and before exposing the port anywhere. Without one, anyone on your network can use the UI. Even without a password, the API refuses requests and live-feed connections that come from other websites (checked with the browser's `Origin` header) and requests for unknown domain names (DNS rebinding), so a web page open on your network can't control the lights. Other sites can't show the app inside their own page either (see `ALLOWED_FRAMES`).

## Troubleshooting

**A controller isn't found on the network.** Discovery uses mDNS, which needs host networking in Docker (and doesn't work in Docker Desktop on Windows or Mac) and doesn't cross VLANs or subnets. Add it by IP address, or use the subnet scan, instead.

**A controller says *polling* instead of *live*.** WLED allows only a few WebSocket clients at a time, and the conductor uses one per controller. Close WLED browser tabs or apps that are open on it. Polling still works, just with a little more delay.

**The show starts at the wrong time.** Check, in this order: Settings → Location (sunset and sunrise come from it); the time zone (`TZ`, or Settings → Time zone); and the machine's clock (a Raspberry Pi without a clock battery starts with the wrong time until it reaches the internet). The Schedule card shows the times it worked out for tonight.

**The lights jump between presets, or don't stay on the show.** Something else is also controlling them. Look for WLED's own timers or a playlist set to start by itself on the controllers; WLED UDP sync (*Sync Interfaces* → *Send notifications* on another controller); Home Assistant automations; or a second copy of the conductor still running.

**The same preset looks different on two controllers.** That's expected when their presets differ: each controller plays its *own* preset with that number. Use **Compare** in the preset matrix to see the differences side by side, **Copy a preset** to make them match, and run the same WLED version on all of them.

**"Request from another site refused" or a refused host name behind a reverse proxy.** Set `ALLOWED_HOSTS` to the domain name you use (and `ALLOWED_ORIGINS` if the proxy rewrites the `Host` header). See [Configuration](#configuration).

**The app says "refused to connect" inside a dashboard or another page.** Browsers only show it inside sites you allow. Set `ALLOWED_FRAMES` to the address of that dashboard. See [Configuration](#configuration).

**Forgot the password.** It's the `PASSWORD` setting of the container or service (in `/etc/wled-conductor.env` if you used the installer). Change it and restart; everyone is signed out.

Still stuck? [Open an issue](https://github.com/LarLTU/WLED-Conductor/issues/new/choose) with your WLED versions, how you installed the conductor, and the relevant part of the Activity tab or `docker logs`.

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

## Contributing

Bug reports, ideas and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for how to run it locally with fake controllers, and [SECURITY.md](SECURITY.md) to report a security problem privately.

## License

[MIT](LICENSE). WLED is a separate project with its own license; see [github.com/wled/WLED](https://github.com/wled/WLED).
