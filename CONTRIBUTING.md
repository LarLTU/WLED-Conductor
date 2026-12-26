# Contributing

Thanks for helping. Bug reports, ideas and pull requests are all welcome.

- **Bugs**: [open an issue](https://github.com/LarLTU/WLED-Conductor/issues/new/choose) with your WLED versions, how you run the conductor (Docker, Unraid, Pi…) and the relevant part of the Activity tab or the logs.
- **Ideas and questions**: start a [discussion](https://github.com/LarLTU/WLED-Conductor/discussions). Ideas already on the list are in [TODO.md](TODO.md).
- **Security problems**: see [SECURITY.md](SECURITY.md); please don't open a public issue.
- **Pull requests**: for anything larger than a small fix, open an issue first so we can agree on the approach.

## Running it locally

Needs Node.js 22.19 or newer (the app itself runs on any 22, but the test MQTT broker needs 22.19). You don't need any WLED hardware.

```bash
npm install
npm run dev:mock  # fake controllers + API on :8080 + UI on http://localhost:5173
```

With `dev:mock` the conductor won't find or contact real controllers on its own: discovery is off, the API only listens on this computer, the data is in a temporary folder that is removed when you stop it, and the two fake controllers (:9001 and :9002, not advertised on the network) are already added. It stops if something else is already using the API port. The app itself can still reach any address you give it, so on a network with real controllers don't run a subnet scan, add a controller by its real IP, or import a real setup.

`npm run dev` on its own has discovery on and keeps its data in `./data`, so it can find and control real controllers. If you prefer two terminals, keep the fakes off the network and turn discovery off:

```bash
MOCK_MDNS=false npm run mock                                    # terminal 1: two fake controllers on :9001 and :9002
DISCOVERY=off HOST=127.0.0.1 DATA_DIR=$(mktemp -d) npm run dev  # terminal 2: API on :8080 (auto-restart) + UI on http://localhost:5173
```

(Plain `npm run mock` announces the fake controllers on the network, where a real conductor could find them.)

To simulate a power cut on a fake controller: `curl -X POST 'http://127.0.0.1:9002/mock/reboot?down=8'`.

## Checks

Run these before opening a pull request; CI runs the same ones.

```bash
npm run typecheck
npm test          # unit and API tests (node:test)
npm run test:e2e  # build, then browser tests of the UI (Playwright)
```

CI also packages the app (`npm run build && npm run package`) and runs `scripts/install.sh` on amd64 and arm64 runners: it installs, updates and removes the app there and checks it answers. Don't run the installer on your own computer: it installs a system service with discovery on.

The browser tests start their own fake controllers (on :9301 and :9302, not advertised) and the app (on :8790) with an empty setup in a temporary folder and discovery off, so they never touch real controllers. The first time, install the browser with `npx playwright install --only-shell chromium`.

`npm run screenshots` re-takes the README screenshots in `docs/screenshots/` the same way, against three fake controllers.

## Layout

```
server/            Fastify API, show engine, WLED connections, discovery, backups
  conductor.ts     the show engine (schedule → step → send → verify → re-sync)
  mqtt.ts          MQTT bridge and Home Assistant discovery
  auth.ts          optional password and host allow-list
  schedule.ts      sunset/sunrise and show-window math
  wled/            WLED HTTP client and live WebSocket connection
shared/            types and helpers used by both server and UI
web/               Preact UI (Vite)
tools/             fake WLED controllers, screenshot script
test/              unit and API tests (node:test)
e2e/               browser tests (Playwright)
deploy/            systemd unit for a copy built from source
scripts/           dev runner, release packaging (package.sh) and the Linux / Raspberry Pi installer (install.sh)
docs/              API reference, screenshots
```

The HTTP API is described in [docs/API.md](docs/API.md).

## Guidelines

- Keep the show safe: anything that sends commands to controllers should be covered by a test against the fake controllers (`test/conductor.test.ts`, `test/api.test.ts`).
- Settings saved by an older version must keep loading. New fields in `conductor.json` need a default in `server/store.ts`.
- UI text is plain and short, written for someone setting up lights rather than for developers.
- Give lengths in inline styles a unit (`marginTop: '12px'`, not `12`): Preact 11 doesn't add `px`, so a bare number does nothing. `test/styles.test.ts` checks this.
- Add a line to the *Unreleased* section of [CHANGELOG.md](CHANGELOG.md) for anything a user would notice.

## Dependency updates

Dependabot opens weekly pull requests for npm packages, GitHub Actions and the Docker base image. Don't merge them on GitHub: apply the update in a commit of your own (on a branch, through a normal pull request) and Dependabot closes its pull request by itself once `main` has the new version. Check the release notes of major updates first. The Docker image build only runs on `main`, so updates to the `docker/*` actions or the base image are only fully tested by the build after merging.

Recent npm versions (the one that comes with current Node.js 24 and 26) only run the install scripts of the package versions approved under `allowScripts` in `package.json`: esbuild is approved, and fsevents (macOS only) is denied because it ships a ready-built binary. npm 10, which comes with Node.js 22, ignores `allowScripts` and runs every install script, so check this with Node.js 24 or 26. When an update brings a new esbuild version, `npm install` ends with a note that its script was blocked, and the e2e job in CI fails (it installs with `--strict-allow-scripts`): check the new version's release notes, run `npm install-scripts approve esbuild`, and commit the updated `allowScripts` with the update.

`overrides` in `package.json` makes vite-prerender-plugin (used by `@preact/preset-vite`) use node-html-parser 9.0.22 instead of 6, whose css-what has three advisories (GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff). The prerender plugin only runs when prerendering is on, which it isn't here. When an update brings a vite-prerender-plugin that depends on node-html-parser 9.0.22 or newer by itself (9.0.19 and earlier still bring in the old css-what; [vite-prerender-plugin#48](https://github.com/preactjs/vite-prerender-plugin/issues/48) asks for this), remove the override and check that `npm audit` stays clean.

## Releasing

1. Move the *Unreleased* notes in `CHANGELOG.md` under a new version heading, and set the same version in `package.json` (`npm version <x.y.z> --no-git-tag-version`). If some people have to change something when they update, start the notes with *Before you update*.
2. Commit, then tag and push: `git tag v<x.y.z> && git push origin main v<x.y.z>`.
3. The *Docker image* workflow tests, builds and publishes `ghcr.io/larltu/wled-conductor` with the tags `<x.y.z>`, `<x.y>`, `<x>` and `latest`, and creates the GitHub release with the notes from the changelog. It attaches `wled-conductor.tar.gz` and its `.sha256`, which `scripts/install.sh` downloads (always from the newest release that isn't a pre-release), so the installer only picks up a new version once its release exists.
