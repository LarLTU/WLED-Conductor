# WLED Conductor on a Raspberry Pi

A Raspberry Pi is a good home for the conductor: it's small, quiet, uses very little power, and can stay on all season. This page covers what you need, how to install it with one command, and how to look after it.

- [What you need](#what-you-need)
- [1. Prepare the SD card](#1-prepare-the-sd-card)
- [2. Install WLED Conductor](#2-install-wled-conductor)
- [3. Open it](#3-open-it)
- [Settings](#settings)
- [Updating](#updating)
- [Logs](#logs)
- [Backups and moving to another Pi](#backups-and-moving-to-another-pi)
- [Uninstalling](#uninstalling)
- [Using Docker instead](#using-docker-instead)
- [Troubleshooting](#troubleshooting)

## What you need

**A Raspberry Pi that can run a 64-bit system:**

| Model | Works? |
|---|---|
| Raspberry Pi 5, Pi 4, Pi 400 | Yes |
| Raspberry Pi 3 Model B, B+ or A+ | Yes |
| Raspberry Pi Zero 2 W | Yes (Wi-Fi only, so keep it close to the router) |
| Raspberry Pi 1, Zero, Zero W, and the Pi 2 up to version 1.1 | No: they can only run 32-bit systems |
| Raspberry Pi 2 version 1.2 | Probably, with a 64-bit system (it has the Pi 3's processor), but it hasn't been tried |

Any amount of memory is enough: the conductor uses about 100 MB, so even the 512 MB of a Zero 2 W or a Pi 3 A+ will do. It doesn't need a fast Pi either, because it only sends small commands to the controllers.

**And also:**

- **A microSD card** of 8 GB or more, from a known brand (an "A1" or "A2" card is a good choice). The conductor writes very little to it.
- **The Pi's official power supply**, or one as good. A weak supply makes a Pi restart at random, which would interrupt the show.
- **Raspberry Pi OS (64-bit)**, Bookworm or newer. The *Lite* version (no desktop) is all you need. Other 64-bit Debian-based systems with systemd, such as Ubuntu, work too.
- **The same network as your WLED controllers.** The conductor finds controllers by mDNS, which doesn't cross between networks (a separate guest or IoT network or VLAN). If yours are on another network, add them by IP address instead. A wired connection is best; Wi-Fi works fine on a good signal.
- **Internet access** to install and update (the installer downloads from GitHub and nodejs.org), and at startup to set the clock. The show itself doesn't need the internet: sunset and sunrise are worked out on the Pi.
- **A computer** to write the SD card and connect to the Pi.

**About the clock:** a Raspberry Pi has no clock battery (the Pi 5 can take one, but doesn't come with it), so after a power cut it starts with the wrong time until it reaches a time server on the internet. The installer makes the conductor wait for the clock, for at most 2 minutes, so the show doesn't start at the wrong hour. On a network without internet it starts after those 2 minutes, with whatever time the Pi has.

## 1. Prepare the SD card

1. Install [Raspberry Pi Imager](https://www.raspberrypi.com/software/) on your computer and put the SD card in.
2. Choose your Pi model, then the system: **Raspberry Pi OS (other)** → **Raspberry Pi OS Lite (64-bit)**. Then choose the SD card.
3. When it asks about **OS customisation**, choose to edit the settings:
   - a **hostname**, such as `lights` (you'll open the conductor at `http://lights.local:8080`);
   - a **user name and password** for the Pi;
   - your **Wi-Fi** name and password (skip this with a network cable);
   - your **time zone** and keyboard layout;
   - under *Services*, **enable SSH** with password authentication.
4. Write the card, put it in the Pi, and plug the Pi in. Give it a couple of minutes to start the first time.

## 2. Install WLED Conductor

Connect to the Pi from your computer's terminal (on Windows, use PowerShell), with the user name and hostname you chose:

```bash
ssh pi@lights.local
```

Bring the system up to date, then run the installer:

```bash
sudo apt update && sudo apt full-upgrade -y
curl -fsSL https://raw.githubusercontent.com/LarLTU/WLED-Conductor/main/scripts/install.sh | sudo bash
```

The installer:

- checks that the Pi and its system are 64-bit, with enough free space;
- downloads Node.js (the program that runs the conductor) from nodejs.org into `/opt/wled-conductor/node`. It doesn't touch any other Node.js on the Pi;
- downloads the newest WLED Conductor release from GitHub into `/opt/wled-conductor/app`, checking both downloads against their checksums;
- sets up the `wled-conductor` service, which starts the conductor when the Pi starts and restarts it if it ever stops. It runs as its own user with no special rights;
- waits until the conductor answers, then shows you its address.

It takes a minute or two. You can read [the installer](../scripts/install.sh) before running it.

## 3. Open it

On a phone or computer on the same network, open the address the installer showed, for example:

```
http://lights.local:8080
```

If that name doesn't open (some Android phones and older Windows computers don't look up `.local` names), use the Pi's IP address instead, which the installer also showed: `http://192.168.1.50:8080`. It's worth giving the Pi a fixed address in your router (a *DHCP reservation*), so that address doesn't change.

Then follow [Your first show](../README.md#your-first-show) in the README.

## Settings

Your settings are in `/etc/wled-conductor.env`. Edit it with:

```bash
sudo nano /etc/wled-conductor.env
```

Remove the `#` in front of a line to use it, save with Ctrl+O and Enter, leave with Ctrl+X, and restart the conductor:

```bash
sudo systemctl restart wled-conductor
```

The ones you are most likely to want:

| Setting | What it does |
|---|---|
| `PASSWORD=…` | Asks for this password before anyone can use the page or the API. Set one if other people use your network |
| `PORT=80` | Lets you open it without the port, as `http://lights.local`. The default is `8080` |
| `TZ=America/New_York` | The time zone for set-time schedules, if it isn't the Pi's own. To change the Pi's own, run `sudo raspi-config` → *Localisation Options* → *Timezone*. You can also pick one in the app under Settings → Time zone |

All the settings are listed under [Configuration](../README.md#configuration) in the README. Updates never change this file.

## Updating

Run the install command again:

```bash
curl -fsSL https://raw.githubusercontent.com/LarLTU/WLED-Conductor/main/scripts/install.sh | sudo bash
```

It updates WLED Conductor to the newest release, and Node.js to its newest version, and restarts the conductor if anything changed (the lights stay on the current look for the few seconds that takes). If the new version doesn't start, it puts the one you had back. Your setup and settings stay as they are, and if you changed `/etc/wled-conductor.env` without restarting, this picks up the change. Look at *Before you update* in the [changelog](../CHANGELOG.md) first: it says when a version needs a change from you. Most don't, but a new major version (2.0 and so on) can.

To install a particular release instead, for example to go back to an earlier one:

```bash
curl -fsSL https://raw.githubusercontent.com/LarLTU/WLED-Conductor/main/scripts/install.sh | sudo bash -s -- --version 1.2.0
```

Keep Raspberry Pi OS itself up to date too, now and then: `sudo apt update && sudo apt full-upgrade -y`.

## Logs

```bash
journalctl -u wled-conductor -f          # follow the log (Ctrl+C to stop)
systemctl status wled-conductor          # is it running?
```

The Activity tab in the app shows the same messages.

## Backups and moving to another Pi

The simplest backup is **Settings → Download setup** in the app: a single file with your controllers, groups, shows and settings. To move to another Pi (or after replacing the SD card), install the conductor there and use **Settings → Import setup**.

Everything the conductor keeps is in `/var/lib/wled-conductor`, including the copies of each controller's presets and settings in `backups/`. To copy the whole folder:

```bash
sudo tar -czf ~/wled-conductor-backup.tar.gz -C /var/lib/private wled-conductor
```

(The service runs as its own user, so systemd keeps the folder in `/var/lib/private/wled-conductor`; `/var/lib/wled-conductor` points to it.)

## Uninstalling

```bash
curl -fsSL https://raw.githubusercontent.com/LarLTU/WLED-Conductor/main/scripts/install.sh | sudo bash -s -- --uninstall
```

This removes the app, its Node.js and the service. Your setup and `/etc/wled-conductor.env` are kept, in case you install it again; the uninstaller prints the command that deletes them too.

## Using Docker instead

If the Pi already runs other things in Docker, you can run the conductor there too: the image works on 64-bit Pis. Install Docker with its [convenience script](https://docs.docker.com/engine/install/debian/#install-using-the-convenience-script) (`curl -fsSL https://get.docker.com | sudo sh`), then follow [Docker Compose](../README.md#docker-compose) in the README. Use one or the other, not both: two conductors would fight over the lights.

## Troubleshooting

**"This is a 32-bit system".** The Pi is running a 32-bit Raspberry Pi OS. Older versions of Raspberry Pi Imager used 32-bit by default, even on a Pi 4. Write the SD card again with *Raspberry Pi OS Lite (64-bit)* ([step 1](#1-prepare-the-sd-card)), then install again. If you had already set up a show, use Settings → Download setup first.

**The page doesn't open.** Check that the conductor is running with `systemctl status wled-conductor`, and look at the [logs](#logs). Try the IP address instead of the `.local` name. If you turned on a firewall (ufw), allow the port: `sudo ufw allow 8080/tcp`.

**"Another program is already using port 8080".** Pick another port: add `PORT=8081` (say) to `/etc/wled-conductor.env`, then run the installer again.

**Controllers aren't found.** The Pi and the controllers need to be on the same network for mDNS to work. Add them by IP address, or use the subnet scan, instead. See also [Troubleshooting](../README.md#troubleshooting) in the README.

**The show starts at the wrong time.** Check the Pi's clock and time zone with `timedatectl` ("System clock synchronized: yes" means the clock is right), then Settings → Location and Settings → Time zone in the app.

**The Pi restarts by itself, or shows a lightning bolt.** That is usually the power supply. Use the official one for your model.

**I installed it from source before.** The installer moves that copy to `/opt/wled-conductor.source-<date>` and uses your existing setup in `/var/lib/wled-conductor`. Settings you made with `systemctl edit` still apply. Once everything works, you can delete the old copy: `sudo rm -rf /opt/wled-conductor.source-*`.

Still stuck? [Open an issue](https://github.com/LarLTU/WLED-Conductor/issues/new/choose) with your Pi model, the output of the installer or `journalctl -u wled-conductor -n 50`, and your WLED versions.
