# Security

## Reporting a problem

Please report security problems privately, through GitHub: on this repository's **Security** tab, choose **Report a vulnerability**. Don't open a public issue for them.

Include what an attacker could do, how to reproduce it, and the version you tested. You'll get a reply within a week. Once a fix is released, the advisory is published with credit to you, unless you'd rather not be named.

## Supported versions

Fixes go into the newest release. Update to it (see [Updating and backups](README.md#updating-and-backups)) before reporting.

## How the conductor is meant to be run

WLED Conductor is built for a home network. Keep these in mind:

- **WLED itself has no authentication** by default. Anyone who can reach a controller can change it, with or without the conductor.
- **Without `PASSWORD`, anyone on your network can use the conductor.** Set one if other people use your network.
- **Don't expose the port to the internet directly.** If you want to reach it from outside, use a VPN (WireGuard, Tailscale) or a reverse proxy with HTTPS and its own authentication, and set `ALLOWED_HOSTS`.
- **Other websites can't show the conductor inside their own page**, where they could trick you into clicking its buttons, unless you list them in `ALLOWED_FRAMES`. List only sites you run yourself.
- **Sign-in sessions** last a year and are tied to the password. Signing out removes the session from that browser; to sign out every browser (for example after a lost phone), change `PASSWORD` and restart.
- **The setup file** (Settings → Download setup) contains your alert address and MQTT password. Keep it private. Anyone who can use the conductor can download it, so set `PASSWORD` if that matters to you.
- **The data folder** holds the same secrets in `conductor.json` and its copies. The conductor makes those files readable only by the user it runs as (some network shares don't support that).

What the conductor does to protect you: saved alert and MQTT secrets are never shown in the browser again, the saved MQTT password is never sent to a new broker address, requests from other websites in your browser are refused (checked with the `Origin` header), unknown domain names are refused (DNS rebinding), the session cookie is `HttpOnly` and `SameSite=Strict`, and repeated wrong passwords from one address are blocked for 10 minutes.
