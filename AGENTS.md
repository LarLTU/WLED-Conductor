# WLED Conductor: notes for agents

A self-hosted Fastify + Preact app that keeps several WLED controllers playing the same show.
The commands, layout and contribution rules are in `CONTRIBUTING.md`; read it first. This file covers what it doesn't.

## Don't touch real lights
Assume the network has real WLED controllers on it.
- For local work, use `npm run dev:mock`: it starts fake controllers (already added, not advertised on mDNS),
  with discovery off, the API on 127.0.0.1 only, and a temporary data folder.
  It only keeps the app from finding controllers on its own: the subnet scan, add-by-IP, probe and setup import
  still reach any address. Never point them at anything but the 127.0.0.1 fakes.
- Don't run plain `npm run dev` or `npm start`: they have mDNS discovery on and keep state in `./data`.
  `npm run mock` on its own announces the fake controllers to the whole network.
- Don't run `scripts/install.sh` on this machine: it installs a system service with discovery on. CI tests it (the `installer` job).
- Never send HTTP or WebSocket commands to a real controller's address, and never point a test at one.
  Anything that sends commands to controllers needs a test against the fakes (`test/conductor.test.ts`, `test/api.test.ts`).

## Checks
- `npm run typecheck && npm test` is fast; run it on every change. `npm run test:e2e` builds first, then runs Playwright.
- The e2e tests use fixed ports (app 8790, fakes 9301/9302), so only one checkout can run them at a time.
- CI tests on Node 22, 24 and 26 (`engines` is `>=22`). Don't use Node APIs or syntax newer than 22. Running the tests needs 22.19 or newer, because the MQTT test broker (aedes 2) does.
- After a dependency update, run `npm install-scripts ls` (Node 24 or 26): the e2e job installs with `--strict-allow-scripts` and fails if a new esbuild version isn't approved under `allowScripts` (CONTRIBUTING.md § Dependency updates).
- After a visible UI change, run `npm run screenshots` so the README images in `docs/screenshots/` stay current.

## Rules that are easy to miss
- Settings saved by an older version must keep loading: every new `conductor.json` field needs a default in `server/store.ts`.
- Add a line under *Unreleased* in `CHANGELOG.md` for anything a user would notice.
- UI text is plain and short, written for someone setting up lights rather than for a developer.
- `TODO.md` items are numbered. Keep the numbers when checking items off or removing them, because issues and reviews refer to them.
- Times are hard here: schedules cross midnight, DST and time zones (`shared/tz.ts`, `test/dst.test.ts`, `test/nights.test.ts`).
  Add a case to those tests for any schedule change.

## Git, releases and Docker images
- Work on a branch and open a PR to `main`. Commit subjects are plain sentences
  ("Add Telegram as an alert format"). No Co-Authored-By trailers or other AI attribution.
- Don't merge Dependabot PRs on GitHub. Apply the update in your own commit (see CONTRIBUTING.md).
- A push to `main` publishes `ghcr.io/larltu/wled-conductor:edge`, which gives a new image **without** a release.
  A `v*` tag publishes `:latest` and a public GitHub release (a pre-release tag such as `v1.3.0-rc.1` gets only its own tag and a pre-release), so tag only when the maintainer explicitly asks for a release
  (CONTRIBUTING.md § Releasing).
