# HTTP API

All endpoints are JSON. The UI receives a full snapshot over `GET /api/live` (WebSocket) whenever something changes. It doesn't need to send anything there: messages are ignored, and one over 4 KB closes the connection.

With `PASSWORD` set, send it as `Authorization: Bearer <password>` (or Basic auth with any user name). Requests from scripts and tools like curl need no other headers; requests from a browser on another website are refused.

For Home Assistant and other home automation, the [MQTT bridge](../README.md#home-assistant--mqtt) is usually easier than this API.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/snapshot` | Everything the UI shows |
| GET | `/api/log/problems` | The latest 200 warnings and errors, oldest first: they go back further than the `log` in the snapshot |
| GET | `/api/health` | Health check (503 if the show engine has stopped) |
| GET | `/api/session` | Whether a password is required and whether this browser is signed in |
| POST | `/api/login` · `/api/logout` | `{password}` sign in (sets a cookie) · sign out |
| GET | `/api/export` | Download the whole setup |
| POST | `/api/import` | `{content}`: replace the setup with an exported file (the old one is kept in `DATA_DIR`) |
| POST | `/api/controllers` | Add `{host, name?}` |
| PATCH/DELETE | `/api/controllers/:id` | Rename / change host / set LED `volts` / remove. A new `host` re-learns the MAC of the controller at that address; `acceptDevice: true` makes the controller now answering at its address (another MAC) this one |
| POST | `/api/controllers/:id/state` | `{on?, bri?, ps?}` (pauses its group's show) |
| POST | `/api/controllers/:id/refresh-presets` | Re-read presets.json |
| GET | `/api/controllers/trends` | Each controller's last 7 days, hour by hour: time online, Wi-Fi signal (average and lowest), fps, watts and restarts |
| POST | `/api/controllers/:id/check-settings` | Read its WLED settings again and return the checks (also in the snapshot under `audit`) |
| POST | `/api/controllers/:id/fix-settings` | `{checks: ["udp-send", "udp-recv", "timers", "boot", "nightlight"]}`: fix those. Settings changes back up `cfg.json` first and restart the controller |
| GET/POST | `/api/controllers/:id/backups` | List / take a backup |
| GET | `/api/controllers/:id/backups/:backupId` | Download a backup |
| POST | `/api/controllers/:id/restore-presets` | `{backupId}` or `{content}` |
| POST | `/api/controllers/:id/restore-cfg` | `{backupId}` of a `cfg.json` backup; restarts the controller |
| POST | `/api/controllers/:id/copy-preset` | `{fromControllerId, fromPresetId, toPresetId}` |
| GET | `/api/controllers/:id/location` | Lat/long from the controller's settings |
| POST | `/api/groups` | Create `{name}` |
| PATCH/DELETE | `/api/groups/:id` | Update steps, seasons, schedule, members, presetMap, resumeAfterMin, setupDone, exceptions… / delete. `exceptions` is the whole list of one-off dates: `[{date: "2026-12-24", off?: true, start?: "17:00", stop?: "01:00"}]` |
| GET | `/api/groups/:id/upcoming` | The next 14 nights: each day's show start and stop, seasons, one-off change, and why there is no show (`skipped`, `weekday`, `dates`, `none`, `times`) |
| POST | `/api/groups/:id/import-playlist` | `{controllerId, presetId, seasonId?}` |
| GET | `/api/groups/:id/compare/:presetId` | A show preset on each controller (after its numbering), side by side |
| POST | `/api/groups/:id/actions` | `{action: start\|stop\|lights-off\|next\|prev\|jump\|hold\|resume\|preset\|power\|look\|rehearse\|rehearse-end, …}`. `stop` ends the show the way it normally ends (the group's end action); `lights-off` turns every controller's power off and keeps it off until the next scheduled show (or `resume`/`start`). `rehearse` takes optional `stepSec` (5-300, default 15) and `seasonId` (`null` = everyday steps). Also `skip-night` (`date?`, or `start?`: the start time of the show to skip; default the running or next show's night; skipping a skipped night does nothing), `set-night` (`date`, `night`: an object, `{off: true}` or `{start?, stop?}`, or `null` to remove; only for a sun or set-times schedule) and `extend` (`minutes`, 1-720: tonight's running show) |
| PATCH | `/api/settings` | `{latitude, longitude, timezone, alerts: {url, format, chatId, afterMinutes, summary}, mqtt: {url, username, password, prefix, homeAssistant}, energy: {price, currency}, followMac}`. Secrets in `alerts.url`, `mqtt.url` and `mqtt.password` come back as `********`; send a value back unchanged to keep what is saved. When `mqtt.url` changes to another broker, or is set again after `null`, the saved password is not used for it: send `mqtt.password` too (`""` for none), or the answer is 400 |
| POST | `/api/settings/check` | Takes the same body as `PATCH /api/settings` and saves nothing: `{starts: [group names]}`, the shows that saving it would start right away |
| POST | `/api/alerts/test` | Send a test alert with the saved alert settings |
| POST | `/api/alerts/telegram/chats` | `{token?}` → `{chats: [{id, name, type}]}`: the chats a Telegram bot has heard from in the last 24 hours. Without `token`, the saved bot is used |
| POST | `/api/discovery/rescan` · `/api/discovery/scan` | mDNS re-query · subnet scan `{subnet}` |

Example: start a group's show from a script.

```bash
curl -X POST http://wled-conductor.local:8080/api/groups/<group id>/actions \
  -H 'Authorization: Bearer <password>' -H 'Content-Type: application/json' \
  -d '{"action":"start"}'
```

The API is not versioned yet; it may change between minor releases. The MQTT topics are the stable way to automate the conductor.
