#!/usr/bin/env bash
# Builds the download that scripts/install.sh installs: the built app with its
# runtime packages, ready to run with Node.js on any 64-bit Linux (they are all
# plain JavaScript, so the same file works on a Raspberry Pi and on a PC).
#
#   npm run build && npm run package     -> release/wled-conductor.tar.gz and .sha256
#
# The release workflow attaches both files to each GitHub release.
set -euo pipefail

cd "$(dirname "$0")/.."
out="${1:-release}"
version="$(node -p 'require("./package.json").version')"

if [ ! -f dist/server/server/index.js ] || [ ! -f dist/web/index.html ]; then
  echo "Build the app first: npm run build" >&2
  exit 1
fi

stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
dir="$stage/wled-conductor-$version"
mkdir -p "$dir"
cp -R dist package.json package-lock.json LICENSE README.md CHANGELOG.md "$dir/"
# Only the runtime packages, exactly as locked. None of them has an install script.
(cd "$dir" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)

mkdir -p "$out"
tar -C "$stage" --owner=0 --group=0 --numeric-owner -czf "$out/wled-conductor.tar.gz" "wled-conductor-$version"
(cd "$out" && sha256sum wled-conductor.tar.gz > wled-conductor.tar.gz.sha256)
echo "Packaged WLED Conductor $version: $out/wled-conductor.tar.gz ($(du -h "$out/wled-conductor.tar.gz" | cut -f1))"
