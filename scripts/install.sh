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
# Also stop on errors inside $(...).
shopt -s inherit_errexit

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
NODE_BIN=""
NEW_NODE=0
NEW_APP=0
OLD_VERSION=""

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

# Downloads $1 to $2; fails unless the server answered 200. Sets FETCH_CODE (000: no answer).
fetch() {
  local rc=0
  FETCH_CODE="$(curl -L --retry 3 --connect-timeout 20 "${3:--sS}" -w '%{http_code}' -o "$2" "$1")" || rc=$?
  [ "$rc" -eq 0 ] && [ "$FETCH_CODE" = 200 ]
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
The Pi 1, the first Pi Zero / Zero W and most Pi 2s can't run a 64-bit system."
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
  local libc
  libc="$(ldd --version 2>&1 || true)"
  case "$libc" in
    *musl* | *MUSL*) die "This system uses musl (Alpine?), which the Node.js from nodejs.org doesn't run on. Use Docker instead." ;;
  esac

  local model mem_kb free_kb
  model=""
  if [ -r /proc/device-tree/model ]; then model="$(tr -d '\0' </proc/device-tree/model || true)"; fi
  if [ -n "$model" ]; then say "Found a $model"; fi
  mem_kb="$(awk '/^MemTotal:/ {print $2}' /proc/meminfo)"
  if [ "${mem_kb:-0}" -lt 350000 ]; then
    warn "This machine has only $((mem_kb / 1024)) MB of memory. WLED Conductor needs about 100 MB; close other programs if it runs slowly."
  fi
  mkdir -p "$(dirname "$PREFIX")"
  free_kb="$(df -Pk "$(dirname "$PREFIX")" | awk 'NR == 2 {print $4}')"
  if [ "${free_kb:-0}" -lt 400000 ]; then
    if [ -x "$PREFIX/node/bin/node" ]; then
      warn "Only $((free_kb / 1024)) MB of space is free. An update with a new Node.js needs about 400 MB."
    else
      die "Not enough free space: the installer needs about 400 MB in $(dirname "$PREFIX"), and there is $((free_kb / 1024)) MB."
    fi
  fi
}

# Earlier versions of the README had you clone the repository into /opt/wled-conductor and build it there.
is_source_install() {
  [ -e "$PREFIX/.git" ] || [ -f "$PREFIX/package.json" ]
}

# The installer owns $PREFIX: refuse to mix its files with anything else that is there.
check_prefix() {
  [ -d "$PREFIX" ] || return 0
  is_source_install && return 0
  local entry
  for entry in "$PREFIX"/* "$PREFIX"/.[!.]*; do
    [ -e "$entry" ] || continue
    case "$(basename "$entry")" in
      app | node | app.old | node.old) ;;
      *) die "$PREFIX already has other files in it ($(basename "$entry"), for example), and the installer needs that folder for itself. Move them somewhere else, then run this again." ;;
    esac
  done
}

# Moves such a copy aside. Only called once everything new has been downloaded and checked.
move_source_install() {
  if is_source_install; then
    local backup
    backup="$PREFIX.source-$(date +%Y%m%d-%H%M%S)"
    say "Moving the copy built from source in $PREFIX to $backup (your setup in /var/lib/wled-conductor stays where it is)"
    systemctl stop wled-conductor 2>/dev/null || true
    mv "$PREFIX" "$backup"
    RESTART=1
  fi
}

# Downloads Node.js into $WORK/node if this machine doesn't have the newest one yet; sets NODE_BIN to
# the node program to use for the rest of the install.
prepare_node() {
  local base="$NODE_DIST_URL/latest-v$NODE_MAJOR.x"
  local current="" line name hash latest folder
  if [ -x "$PREFIX/node/bin/node" ]; then
    current="$("$PREFIX/node/bin/node" --version 2>/dev/null || true)"
    if [ -n "$current" ]; then NODE_BIN="$PREFIX/node/bin/node"; fi
  fi

  if ! fetch "$base/SHASUMS256.txt" "$WORK/SHASUMS256.txt"; then
    if [ -n "$current" ]; then
      warn "Couldn't reach nodejs.org to check for a Node.js update; keeping Node.js $current."
      return
    fi
    die "Couldn't reach nodejs.org to download Node.js (HTTP $FETCH_CODE). Is this machine online?"
  fi
  line="$(grep -E "  node-v[0-9]+\.[0-9]+\.[0-9]+-linux-$NODE_ARCH\.tar\.gz\$" "$WORK/SHASUMS256.txt" | head -n 1 || true)"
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
  fetch "$base/$name" "$WORK/$name" --progress-bar || die "Couldn't download Node.js from $base/$name (HTTP $FETCH_CODE)"
  [ "$(sha256sum "$WORK/$name" | cut -d ' ' -f 1)" = "$hash" ] || die "The Node.js download is damaged (its checksum doesn't match). Try again."
  mkdir -p "$WORK/node"
  # Only the node program itself (and its license): the app brings its own packages, so npm isn't needed.
  tar -xzf "$WORK/$name" -C "$WORK/node" --strip-components=1 --no-same-owner "$folder/bin/node" "$folder/LICENSE" ||
    die "Couldn't unpack Node.js. Is the SD card full?"
  rm -f "$WORK/$name"
  local out
  if ! out="$("$WORK/node/bin/node" --version 2>&1)"; then
    case "$out" in
      *libatomic*)
        command -v apt-get >/dev/null || die "Node.js needs libatomic, which is missing: install the libatomic1 package, then run this again."
        say "Installing libatomic1, which Node.js needs"
        apt-get install -y -q libatomic1 </dev/null >/dev/null || die "Couldn't install libatomic1. Run: sudo apt update && sudo apt install libatomic1, then run this again."
        out="$("$WORK/node/bin/node" --version 2>&1)" || true
        ;;
    esac
    "$WORK/node/bin/node" --version >/dev/null 2>&1 ||
      die "Node.js $latest doesn't run on this system ($out). Use Raspberry Pi OS Bookworm or newer (or Debian 12 / Ubuntu 22.04 or newer)."
  fi
  NODE_BIN="$WORK/node/bin/node"
  NEW_NODE=1
}

# Prints the version of the release it unpacked into $WORK/app.
# Downloads (or takes the --file), checks and unpacks the release into $WORK/app, and prints its version.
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
    if ! fetch "$url" "$tarball" --progress-bar || ! fetch "$url.sha256" "$sumfile"; then
      case "$FETCH_CODE" in
        000) die "Couldn't reach GitHub to download WLED Conductor. Is this machine online?" ;;
        404)
          if [ -n "$VERSION" ]; then
            die "Release $VERSION has no download for this installer. Only releases made since the installer was added have one: see $RELEASES_URL"
          fi
          die "The newest release has no download for this installer yet. See $RELEASES_URL"
          ;;
        *) die "Couldn't download $url (HTTP $FETCH_CODE). Try again later." ;;
      esac
    fi
  fi
  if [ -n "$sumfile" ]; then
    expected="$(cut -d ' ' -f 1 "$sumfile")"
    [ "$(sha256sum "$tarball" | cut -d ' ' -f 1)" = "$expected" ] ||
      die "The WLED Conductor download is damaged (its checksum doesn't match). Try again."
  fi
  mkdir -p "$WORK/app"
  tar -xzf "$tarball" -C "$WORK/app" --strip-components=1 --no-same-owner ||
    die "Couldn't unpack $(basename "$tarball"). Is it a WLED Conductor download, and is there space on the SD card?"
  if [ ! -f "$WORK/app/dist/server/server/index.js" ] || [ ! -f "$WORK/app/package.json" ]; then
    die "$(basename "$tarball") isn't a WLED Conductor download."
  fi
  "$NODE_BIN" -p 'require(process.argv[1]).version' "$WORK/app/package.json"
}

installed_version() {
  if [ -f "$PREFIX/app/package.json" ]; then
    "$NODE_BIN" -p 'require(process.argv[1]).version' "$PREFIX/app/package.json" 2>/dev/null || true
  fi
}

# Is version $1 older than version $2? A pre-release (1.3.0-rc.1) is older than its release (1.3.0).
version_older() {
  local a="${1%%-*}" b="${2%%-*}"
  if [ "$a" != "$b" ]; then
    [ "$(printf '%s\n%s\n' "$a" "$b" | sort -V | sed -n 1p)" = "$a" ]
    return
  fi
  [ "$1" != "$2" ] || return 1
  case "$1" in *-*) ;; *) return 1 ;; esac
  case "$2" in *-*) ;; *) return 0 ;; esac
  [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | sed -n 1p)" = "$1" ]
}

# Decides whether the downloaded release replaces the installed one.
check_app_version() {
  local new_version="$1" old_version
  old_version="$(installed_version)"
  OLD_VERSION="$old_version"
  if [ "$old_version" = "$new_version" ]; then
    say "WLED Conductor $new_version is already installed"
    return
  fi
  if [ -n "$old_version" ] && version_older "$new_version" "$old_version"; then
    warn "Going back from $old_version to $new_version. An older version may not understand everything a newer one saved; if something looks wrong, install $old_version again with --version $old_version."
  fi
  say "Installing WLED Conductor $new_version${old_version:+ (replacing $old_version)}"
  NEW_APP=1
}

# Puts everything downloaded into place. Nothing installed is changed before this point.
# Puts everything downloaded into place. Nothing installed is changed before this point. The copies it
# replaces are kept as app.old and node.old until the new ones have started.
put_in_place() {
  move_source_install
  mkdir -p "$PREFIX"
  rm -rf "$PREFIX/node.old" "$PREFIX/app.old"
  if [ "$NEW_NODE" = 1 ]; then
    if [ -d "$PREFIX/node" ]; then mv "$PREFIX/node" "$PREFIX/node.old"; fi
    mv "$WORK/node" "$PREFIX/node"
    RESTART=1
  fi
  if [ "$NEW_APP" = 1 ]; then
    chmod -R u=rwX,go=rX "$WORK/app"
    if [ -d "$PREFIX/app" ]; then mv "$PREFIX/app" "$PREFIX/app.old"; fi
    mv "$WORK/app" "$PREFIX/app"
    RESTART=1
  fi
}

# Puts back the copies put_in_place replaced and starts them again. Fails if there is nothing to go back to.
roll_back() {
  [ -d "$PREFIX/app.old" ] || [ -d "$PREFIX/node.old" ] || return 1
  systemctl stop wled-conductor 2>/dev/null || true
  local dir
  for dir in app node; do
    if [ -d "$PREFIX/$dir.old" ]; then
      rm -rf "${PREFIX:?}/$dir"
      mv "$PREFIX/$dir.old" "$PREFIX/$dir"
    fi
  done
  systemctl restart wled-conductor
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
  [ ! -e "$WAIT_SYNC_DROPIN" ] || return 0
  local enabled_here=""
  if ! systemctl is-enabled --quiet systemd-time-wait-sync.service 2>/dev/null; then
    say "Turning on waiting for the clock at startup (at most 2 minutes)"
    enabled_here="# The installer also turned this service on (and --uninstall turns it off again)."
  else
    say "Limiting the wait for the clock at startup to 2 minutes"
  fi
  mkdir -p "$(dirname "$WAIT_SYNC_DROPIN")"
  printf '%s\n' "# Added by the WLED Conductor installer: wait at most 2 minutes for the clock," \
    "# so the Pi still starts up on a network without internet." ${enabled_here:+"$enabled_here"} \
    "[Service]" "TimeoutStartSec=2min" >"$WAIT_SYNC_DROPIN"
  systemctl daemon-reload
  if [ -n "$enabled_here" ]; then systemctl enable --quiet systemd-time-wait-sync.service; fi
}

# A setting from the settings file, then from "systemctl edit" overrides; empty if it isn't set.
setting() {
  local value="" environment
  if [ -f "$ENV_FILE" ]; then
    value="$(sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$ENV_FILE" | tail -n 1 | tr -d "\"' \r")"
  fi
  if [ -z "$value" ]; then
    environment="$(systemctl show wled-conductor -p Environment --value 2>/dev/null || true)"
    value="$(printf '%s\n' "$environment" | tr ' ' '\n' | sed -n "s/^$1=//p" | tail -n 1)"
  fi
  echo "$value"
}

configured_port() {
  local port
  port="$(setting PORT)"
  case "$port" in
    '' | *[!0-9]*) echo 8080 ;;
    *) echo "$port" ;;
  esac
}

# The address to check the conductor on: HOST if it only listens on one address.
check_host() {
  local host
  host="$(setting HOST)"
  case "$host" in
    '' | 0.0.0.0 | :: | '[::]') echo 127.0.0.1 ;;
    \[*) echo "$host" ;;
    *:*) echo "[$host]" ;;
    *) echo "$host" ;;
  esac
}

# Were the settings changed after the running conductor started? Then a restart picks them up.
settings_changed() {
  local started file
  systemctl is-active --quiet wled-conductor || return 1
  started="$(systemctl show wled-conductor -p ActiveEnterTimestamp --value 2>/dev/null || true)"
  [ -n "$started" ] || return 1
  started="$(date -d "$started" +%s 2>/dev/null)" || return 1
  for file in "$ENV_FILE" /etc/systemd/system/wled-conductor.service.d/*.conf; do
    if [ -e "$file" ] && [ "$(stat -c %Y "$file")" -gt "$started" ]; then return 0; fi
  done
  return 1
}

# Is the port used by something other than the running conductor?
port_taken() {
  command -v ss >/dev/null || return 1
  local out pid
  out="$(ss -Hltnp "sport = :$1" 2>/dev/null || true)"
  [ -n "$out" ] || return 1
  pid="$(systemctl show -p MainPID --value wled-conductor 2>/dev/null || true)"
  if [ -n "$pid" ] && [ "$pid" != 0 ] && grep -q "pid=$pid," <<<"$out"; then return 1; fi
  return 0
}

start_service() {
  systemctl daemon-reload
  systemctl enable --quiet wled-conductor
  if ! systemctl is-active --quiet wled-conductor; then RESTART=1; fi
  if [ "$RESTART" = 0 ] && settings_changed; then
    say "Your settings changed since WLED Conductor started"
    RESTART=1
  fi
  if [ "$RESTART" = 1 ]; then
    say "Starting WLED Conductor"
    systemctl restart wled-conductor
  fi
}

# Waits for the conductor to answer on its port; with a version, it has to be that version.
wait_until_running() {
  local port="$1" want="${2:-}" host health="" _
  host="$(check_host)"
  for _ in $(seq 1 60); do
    if health="$(curl -fsS --max-time 2 "http://$host:$port/api/health" 2>/dev/null)"; then
      case "$health" in
        *"\"version\":\"$want"*) return 0 ;;
      esac
    fi
    sleep 1
  done
  return 1
}

print_done() {
  local port="$1" version="$2" suffix="" ip
  if [ "$port" != 80 ]; then suffix=":$port"; fi
  ip="$(hostname -I 2>/dev/null || true)"
  ip="${ip%% *}"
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
  local firewall=""
  if command -v ufw >/dev/null; then firewall="$(ufw status 2>/dev/null || true)"; fi
  if [[ "$firewall" == *"Status: active"* ]]; then
    echo
    warn "The ufw firewall is on. To let other devices open the page: sudo ufw allow $port/tcp"
  fi
}

uninstall() {
  say "Removing WLED Conductor"
  systemctl disable --now --quiet wled-conductor 2>/dev/null || true
  rm -f "$UNIT"
  if [ -e "$WAIT_SYNC_DROPIN" ]; then
    if grep -q "also turned this service on" "$WAIT_SYNC_DROPIN"; then
      systemctl disable --quiet systemd-time-wait-sync.service 2>/dev/null || true
    fi
    rm -f "$WAIT_SYNC_DROPIN"
    rmdir "$(dirname "$WAIT_SYNC_DROPIN")" 2>/dev/null || true
  fi
  if is_source_install; then
    warn "Left the copy built from source in $PREFIX alone. To delete it: sudo rm -rf $PREFIX"
  else
    # Only what the installer put there.
    rm -rf "$PREFIX/app" "$PREFIX/node" "$PREFIX/app.old" "$PREFIX/node.old"
    rmdir "$PREFIX" 2>/dev/null || warn "Left $PREFIX in place, because it has other files in it."
  fi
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
  check_prefix
  # Next to $PREFIX, on the same disk, so the new files can be moved into place in one step.
  WORK="$(mktemp -d "$(dirname "$PREFIX")/.wled-conductor-install.XXXXXX")"
  trap cleanup EXIT
  prepare_node
  local version port
  version="$(fetch_release)"
  check_app_version "$version"
  port="$(configured_port)"
  if port_taken "$port"; then
    die "Another program is already using port $port. Pick another port: add PORT=8081 (say) to $ENV_FILE, then run this again."
  fi
  put_in_place
  write_unit
  wait_for_clock
  start_service
  if ! wait_until_running "$port" "$version"; then
    journalctl -u wled-conductor -n 30 --no-pager >&2 || true
    if roll_back && wait_until_running "$port" "$OLD_VERSION"; then
      rm -rf "$PREFIX/app.old" "$PREFIX/node.old"
      die "WLED Conductor $version didn't start (its last log lines are above), so ${OLD_VERSION:-the copy that was installed before} is running again."
    fi
    die "WLED Conductor didn't start on port $port (its last log lines are above). See them all with: journalctl -u wled-conductor
To install it again from scratch, run the installer with --uninstall, then without it: your setup is kept."
  fi
  rm -rf "$PREFIX/app.old" "$PREFIX/node.old"
  print_done "$port" "$version"
}

main "$@"
