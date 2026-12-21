#!/usr/bin/env bash
# Installs or updates WLED Conductor on a Raspberry Pi, or on any other 64-bit
# Linux with systemd (Raspberry Pi OS, Debian, Ubuntu...):
#
#   curl -fsSL https://raw.githubusercontent.com/LarLTU/WLED-Conductor/main/scripts/install.sh | sudo bash
#
# Run the same line again to update to the newest release. Options go after
# "bash -s --" when piping, e.g. "... | sudo bash -s -- --version 1.2.0":
#
#   --version <x.y.z>   install that release instead of the newest one
#   --file <path>       install a wled-conductor.tar.gz you downloaded (checked
#                       against the wled-conductor.tar.gz.sha256 next to it)
#   --uninstall         remove the app and its service, keeping your setup
#
# What it puts where:
#   /opt/wled-conductor/app                    the app (replaced on update)
#   /opt/wled-conductor/node                   its own Node.js from nodejs.org (other Node.js installs are left alone)
#   /etc/systemd/system/wled-conductor.service the service that starts it at boot (replaced on update)
#   /etc/wled-conductor.env                    your settings: port, password... (never replaced)
#   /var/lib/wled-conductor                    your controllers, shows and backups (never touched)
#
# Everything runs from main() on the last line, so a download cut off halfway does nothing.
set -euo pipefail

REPO="LarLTU/WLED-Conductor"
NODE_MAJOR=26
PREFIX=/opt/wled-conductor
UNIT=/etc/systemd/system/wled-conductor.service
ENV_FILE=/etc/wled-conductor.env
WAIT_SYNC_DROPIN=/etc/systemd/system/systemd-time-wait-sync.service.d/wled-conductor.conf
# Overridable for testing only.
RELEASES_URL="${WLEDC_RELEASES_URL:-https://github.com/$REPO/releases}"
NODE_DIST_URL="${WLEDC_NODE_DIST_URL:-https://nodejs.org/dist}"

VERSION=""
FILE=""
UNINSTALL=0
WORK=""
NODE_ARCH=""
RESTART=0

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[33mWarning:\033[0m %s\n' "$*" >&2; }
die() {
  printf '\033[31mError:\033[0m %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<EOF
Installs or updates WLED Conductor. Run it again to update.

  sudo bash install.sh [--version <x.y.z>] [--file <path>] [--uninstall]

  --version <x.y.z>   install that release instead of the newest one
  --file <path>       install a wled-conductor.tar.gz you downloaded
  --uninstall         remove the app and its service, keeping your setup

When piping it from curl, put the options after "bash -s --":
  curl -fsSL https://raw.githubusercontent.com/$REPO/main/scripts/install.sh | sudo bash -s -- --version 1.2.0
EOF
}

cleanup() {
  if [ -n "$WORK" ]; then rm -rf "$WORK"; fi
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --version)
        [ $# -ge 2 ] || die "--version needs a version number, e.g. --version 1.2.0"
        VERSION="${2#v}"
        shift 2
        ;;
      --version=*) VERSION="${1#*=}"; VERSION="${VERSION#v}"; shift ;;
      --file)
        [ $# -ge 2 ] || die "--file needs the path of a wled-conductor.tar.gz"
        FILE="$2"
        shift 2
        ;;
      --file=*) FILE="${1#*=}"; shift ;;
      --uninstall) UNINSTALL=1; shift ;;
      -h | --help) usage; exit 0 ;;
      *) die "Unknown option: $1 (try --help)" ;;
    esac
  done
  if [ -n "$VERSION" ] && ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$ ]]; then
    die "\"$VERSION\" isn't a version number like 1.2.0"
  fi
  if [ -n "$FILE" ]; then
    [ -f "$FILE" ] || die "There is no file $FILE"
    FILE="$(cd "$(dirname "$FILE")" && pwd)/$(basename "$FILE")"
  fi
}

too_old_32bit() {
  die "This is a 32-bit system, and WLED Conductor needs a 64-bit one.
On a Raspberry Pi 3, 4, 5, 400 or Zero 2 W, use Raspberry Pi Imager to put
\"Raspberry Pi OS Lite (64-bit)\" on the SD card, then run this again.
The Pi 1, Pi 2 and the first Pi Zero / Zero W can't run it."
}

check_system() {
  [ "$(id -u)" -eq 0 ] || die "Run it with sudo:
  curl -fsSL https://raw.githubusercontent.com/$REPO/main/scripts/install.sh | sudo bash"
  [ "$(uname -s)" = Linux ] || die "This installer is for Linux. On other systems, use Docker (see the README)."
  [ -d /run/systemd/system ] || die "This system doesn't use systemd, which the installer needs. Use Docker instead (see the README)."
  local cmd
  for cmd in curl tar gzip sha256sum; do
    command -v "$cmd" >/dev/null || die "$cmd is missing. Install it with: sudo apt install $cmd"
  done

  # A Pi can run a 64-bit kernel under a 32-bit system, so check the programs, not just the kernel.
  case "$(uname -m)" in
    aarch64 | arm64) NODE_ARCH=arm64 ;;
    x86_64 | amd64) NODE_ARCH=x64 ;;
    armv6l | armv7l | armv8l | i?86) too_old_32bit ;;
    *) die "This kind of processor ($(uname -m)) isn't supported. Use a 64-bit ARM or x86 machine." ;;
  esac
  if [ "$(getconf LONG_BIT 2>/dev/null || echo 64)" = 32 ]; then too_old_32bit; fi
  case "$(dpkg --print-architecture 2>/dev/null || true)" in
    armhf | armel | i386) too_old_32bit ;;
  esac
  if ldd --version 2>&1 | grep -qi musl; then
    die "This system uses musl (Alpine?), which the Node.js from nodejs.org doesn't run on. Use Docker instead."
  fi

  local model mem_kb free_kb
  model="$(tr -d '\0' </proc/device-tree/model 2>/dev/null || true)"
  if [ -n "$model" ]; then say "Found a $model"; fi
  mem_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
  if [ "${mem_kb:-0}" -lt 350000 ]; then
    warn "This machine has only $((mem_kb / 1024)) MB of memory. WLED Conductor needs about 100 MB; close other programs if it runs slowly."
  fi
  mkdir -p "$PREFIX"
  free_kb="$(df -Pk "$PREFIX" | awk 'NR == 2 {print $4}')"
  if [ "${free_kb:-0}" -lt 400000 ]; then
    die "Not enough free space: the installer needs about 400 MB in $PREFIX, and there is $((free_kb / 1024)) MB."
  fi
}

# Earlier versions of the README had you clone the repository into /opt/wled-conductor and build it there.
move_source_install() {
  if [ -e "$PREFIX/.git" ] || [ -f "$PREFIX/package.json" ]; then
    local backup
    backup="$PREFIX.source-$(date +%Y%m%d-%H%M%S)"
    say "Moving the copy built from source in $PREFIX to $backup (your setup in /var/lib/wled-conductor stays where it is)"
    systemctl stop wled-conductor 2>/dev/null || true
    mv "$PREFIX" "$backup"
    mkdir -p "$PREFIX"
    RESTART=1
  fi
}

install_node() {
  local base="$NODE_DIST_URL/latest-v$NODE_MAJOR.x"
  local current="" sums line name hash latest folder
  if [ -x "$PREFIX/node/bin/node" ]; then current="$("$PREFIX/node/bin/node" --version 2>/dev/null || true)"; fi

  if ! sums="$(curl -fsSL --retry 3 "$base/SHASUMS256.txt")"; then
    if [ -n "$current" ]; then
      warn "Couldn't reach nodejs.org to check for a Node.js update; keeping Node.js $current."
      return
    fi
    die "Couldn't reach nodejs.org to download Node.js. Is this machine online?"
  fi
  line="$(printf '%s\n' "$sums" | grep -E "  node-v[0-9]+\.[0-9]+\.[0-9]+-linux-$NODE_ARCH\.tar\.gz\$" | head -n 1 || true)"
  [ -n "$line" ] || die "nodejs.org has no Node.js $NODE_MAJOR for linux-$NODE_ARCH."
  name="${line##* }"
  hash="${line%% *}"
  folder="${name%.tar.gz}"
  latest="${folder#node-}"
  latest="${latest%-linux-*}"

  if [ "$current" = "$latest" ]; then
    say "Node.js $current is up to date"
    return
  fi
  say "Downloading Node.js $latest"
  curl -fL --retry 3 --progress-bar -o "$WORK/$name" "$base/$name" || die "Couldn't download Node.js from $base/$name"
  [ "$(sha256sum "$WORK/$name" | cut -d ' ' -f 1)" = "$hash" ] || die "The Node.js download is damaged (its checksum doesn't match). Try again."
  mkdir -p "$WORK/node"
  # Only the node program itself (and its license): the app brings its own packages, so npm isn't needed.
  tar -xzf "$WORK/$name" -C "$WORK/node" --strip-components=1 --no-same-owner "$folder/bin/node" "$folder/LICENSE"
  rm -f "$WORK/$name"
  "$WORK/node/bin/node" --version >/dev/null 2>&1 ||
    die "Node.js $latest doesn't run on this system, which is probably too old. Use Raspberry Pi OS Bookworm or newer (or Debian 12 / Ubuntu 22.04 or newer)."

  rm -rf "$PREFIX/node.old"
  if [ -d "$PREFIX/node" ]; then mv "$PREFIX/node" "$PREFIX/node.old"; fi
  mv "$WORK/node" "$PREFIX/node"
  rm -rf "$PREFIX/node.old"
  RESTART=1
}

# Prints the version of the release it unpacked into $WORK/app.
fetch_release() {
  local tarball sumfile url expected
  if [ -n "$FILE" ]; then
    tarball="$FILE"
    sumfile="$FILE.sha256"
    if [ ! -f "$sumfile" ]; then
      warn "There is no $(basename "$sumfile") next to $(basename "$FILE"), so the file can't be checked."
      sumfile=""
    fi
  else
    if [ -n "$VERSION" ]; then
      url="$RELEASES_URL/download/v$VERSION/wled-conductor.tar.gz"
    else
      url="$RELEASES_URL/latest/download/wled-conductor.tar.gz"
    fi
    say "Downloading WLED Conductor ${VERSION:-(newest release)}" >&2
    tarball="$WORK/wled-conductor.tar.gz"
    sumfile="$WORK/wled-conductor.tar.gz.sha256"
    curl -fL --retry 3 --progress-bar -o "$tarball" "$url" ||
      die "Couldn't download $url. Check that this machine is online${VERSION:+ and that version $VERSION exists on $RELEASES_URL}."
    curl -fsSL --retry 3 -o "$sumfile" "$url.sha256" || die "Couldn't download $url.sha256"
  fi
  if [ -n "$sumfile" ]; then
    expected="$(cut -d ' ' -f 1 "$sumfile")"
    [ "$(sha256sum "$tarball" | cut -d ' ' -f 1)" = "$expected" ] ||
      die "The WLED Conductor download is damaged (its checksum doesn't match). Try again."
  fi
  mkdir -p "$WORK/app"
  tar -xzf "$tarball" -C "$WORK/app" --strip-components=1 --no-same-owner
  [ -f "$WORK/app/dist/server/server/index.js" ] && [ -f "$WORK/app/package.json" ] ||
    die "$(basename "$tarball") isn't a WLED Conductor download."
  "$PREFIX/node/bin/node" -p 'require(process.argv[1]).version' "$WORK/app/package.json"
}

installed_version() {
  if [ -f "$PREFIX/app/package.json" ]; then
    "$PREFIX/node/bin/node" -p 'require(process.argv[1]).version' "$PREFIX/app/package.json" 2>/dev/null || true
  fi
}

install_app() {
  local new_version="$1" old_version
  old_version="$(installed_version)"
  if [ "$old_version" = "$new_version" ]; then
    say "WLED Conductor $new_version is already installed"
    return
  fi
  if [ -n "$old_version" ] && [ "$(printf '%s\n%s\n' "$old_version" "$new_version" | sort -V | tail -n 1)" = "$old_version" ]; then
    warn "Going back from $old_version to $new_version. An older version may not understand everything a newer one saved; if something looks wrong, install $old_version again with --version $old_version."
  fi
  say "Installing WLED Conductor $new_version${old_version:+ (replacing $old_version)}"
  chmod -R u=rwX,go=rX "$WORK/app"
  rm -rf "$PREFIX/app.old"
  if [ -d "$PREFIX/app" ]; then mv "$PREFIX/app" "$PREFIX/app.old"; fi
  mv "$WORK/app" "$PREFIX/app"
  rm -rf "$PREFIX/app.old"
  RESTART=1
}

write_unit() {
  local tmp="$WORK/wled-conductor.service"
  cat >"$tmp" <<EOF
# Written by the WLED Conductor installer, which replaces it on every update.
# Put your settings in $ENV_FILE instead.
[Unit]
Description=WLED Conductor
Documentation=https://github.com/$REPO
# Wait for the network and, where it is turned on, for the clock to be set.
After=network-online.target time-sync.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$PREFIX/app
ExecStart=$PREFIX/node/bin/node dist/server/server/index.js
Environment=NODE_ENV=production
Environment=PORT=8080
Environment=DATA_DIR=/var/lib/wled-conductor
EnvironmentFile=-$ENV_FILE
# Runs as its own unprivileged user. systemd creates /var/lib/wled-conductor for it.
DynamicUser=yes
StateDirectory=wled-conductor
# So PORT=80 works too.
AmbientCapabilities=CAP_NET_BIND_SERVICE
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  if ! cmp -s "$tmp" "$UNIT"; then
    install -m 0644 "$tmp" "$UNIT"
    RESTART=1
  fi

  if [ ! -e "$ENV_FILE" ]; then
    install -m 0600 /dev/null "$ENV_FILE"
    cat >"$ENV_FILE" <<'EOF'
# Settings for WLED Conductor. After changing them, run:
#   sudo systemctl restart wled-conductor
# Remove the # in front of a line to use it. All the settings are listed under
# "Configuration" in https://github.com/LarLTU/WLED-Conductor#configuration

# The port of the web page. With 80 you can leave it out of the address.
#PORT=8080

# Ask for a password before anyone can use the web page or the API.
#PASSWORD=change-me

# The time zone for set-time schedules, if it isn't this machine's own
# (on a Raspberry Pi, "sudo raspi-config" → Localisation Options sets that).
#TZ=America/New_York

# Don't look for controllers on the network by mDNS.
#DISCOVERY=false
EOF
  fi
}

# A Pi has no clock battery (or an optional one, on the Pi 5), so it boots with the wrong time until it
# reaches a time server. Hold the start back until the clock is set, for at most 2 minutes, so the show
# doesn't start at the wrong hour, but still starts on a network without internet.
wait_for_clock() {
  [ -e /proc/device-tree/model ] && grep -qa "Raspberry Pi" /proc/device-tree/model || return 0
  systemctl is-active --quiet systemd-timesyncd 2>/dev/null || return 0
  systemctl cat systemd-time-wait-sync.service >/dev/null 2>&1 || return 0
  if [ ! -e "$WAIT_SYNC_DROPIN" ]; then
    if systemctl is-enabled --quiet systemd-time-wait-sync.service 2>/dev/null; then return 0; fi
    say "Turning on waiting for the clock at startup (at most 2 minutes)"
    mkdir -p "$(dirname "$WAIT_SYNC_DROPIN")"
    printf '%s\n' "# Added by the WLED Conductor installer: wait at most 2 minutes for the clock," \
      "# so the Pi still starts up on a network without internet." "[Service]" "TimeoutStartSec=2min" >"$WAIT_SYNC_DROPIN"
    systemctl daemon-reload
    systemctl enable --quiet systemd-time-wait-sync.service
  fi
}

# The port from the settings file, then from "systemctl edit" overrides, then the default.
configured_port() {
  local port
  port="$(sed -n 's/^[[:space:]]*PORT[[:space:]]*=[[:space:]]*["'\'']\{0,1\}\([0-9]*\).*/\1/p' "$ENV_FILE" 2>/dev/null | tail -n 1)"
  if [ -z "$port" ]; then
    port="$(systemctl show wled-conductor -p Environment --value 2>/dev/null | tr ' ' '\n' | sed -n 's/^PORT=\([0-9]*\).*/\1/p' | tail -n 1)"
  fi
  echo "${port:-8080}"
}

start_service() {
  local port="$1"
  systemctl daemon-reload
  systemctl enable --quiet wled-conductor
  if ! systemctl is-active --quiet wled-conductor; then
    if command -v ss >/dev/null && [ -n "$(ss -Hltn "sport = :$port" 2>/dev/null)" ]; then
      die "Another program is already using port $port. Pick another port: add PORT=8081 (say) to $ENV_FILE, then run this again."
    fi
    RESTART=1
  fi
  if [ "$RESTART" = 1 ]; then
    say "Starting WLED Conductor"
    systemctl restart wled-conductor
  fi
}

wait_until_running() {
  local port="$1" want="$2" health="" i
  for i in $(seq 1 60); do
    if health="$(curl -fsS --max-time 2 "http://127.0.0.1:$port/api/health" 2>/dev/null)"; then break; fi
    health=""
    sleep 1
  done
  if [ -z "$health" ]; then
    journalctl -u wled-conductor -n 30 --no-pager >&2 || true
    die "WLED Conductor didn't start (its last log lines are above). See them all with: journalctl -u wled-conductor"
  fi
  case "$health" in
    *"\"version\":\"$want\""*) ;;
    *) warn "Something answered on port $port, but it isn't WLED Conductor $want: $health" ;;
  esac
}

print_done() {
  local port="$1" version="$2" suffix="" ip
  if [ "$port" != 80 ]; then suffix=":$port"; fi
  ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
  echo
  say "WLED Conductor $version is running."
  echo
  echo "  Open it on a phone or computer on the same network:"
  if systemctl is-active --quiet avahi-daemon 2>/dev/null; then echo "    http://$(hostname).local$suffix"; fi
  if [ -n "$ip" ]; then echo "    http://$ip$suffix"; fi
  echo
  echo "  Settings:  sudo nano $ENV_FILE   then: sudo systemctl restart wled-conductor"
  echo "  Logs:      journalctl -u wled-conductor -f"
  echo "  Update:    run the install command again"
  if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
    echo
    warn "The ufw firewall is on. To let other devices open the page: sudo ufw allow $port/tcp"
  fi
}

uninstall() {
  say "Removing WLED Conductor"
  systemctl disable --now --quiet wled-conductor 2>/dev/null || true
  rm -f "$UNIT"
  if [ -e "$WAIT_SYNC_DROPIN" ]; then
    rm -f "$WAIT_SYNC_DROPIN"
    rmdir "$(dirname "$WAIT_SYNC_DROPIN")" 2>/dev/null || true
    systemctl disable --quiet systemd-time-wait-sync.service 2>/dev/null || true
  fi
  rm -rf "$PREFIX"
  systemctl daemon-reload
  say "WLED Conductor is removed. Your setup and settings are still here, in case you install it again:"
  echo "    /var/lib/wled-conductor (your controllers, shows and backups)"
  echo "    $ENV_FILE"
  echo "  To delete them as well:"
  echo "    sudo rm -rf /var/lib/private/wled-conductor /var/lib/wled-conductor $ENV_FILE /etc/systemd/system/wled-conductor.service.d"
}

main() {
  # The service runs as its own user, which has to be able to read everything installed here.
  umask 022
  parse_args "$@"
  if [ "$UNINSTALL" = 1 ]; then
    [ "$(id -u)" -eq 0 ] || die "Run it with sudo."
    uninstall
    return
  fi
  check_system
  move_source_install
  WORK="$(mktemp -d "$PREFIX/.install.XXXXXX")"
  trap cleanup EXIT
  install_node
  local version port
  version="$(fetch_release)"
  install_app "$version"
  write_unit
  wait_for_clock
  port="$(configured_port)"
  start_service "$port"
  wait_until_running "$port" "$version"
  print_done "$port" "$version"
}

main "$@"
