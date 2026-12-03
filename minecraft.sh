#!/usr/bin/env bash
# The Minecraft server add-on (install.sh --with-minecraft; off unless asked for), and the server
# tools' Minecraft tab: admins with two-factor on, at home only (nginx and system-trigger.sh check
# that before anything here runs). Installed as /usr/lib/wapa-box/minecraft.
#
#   minecraft java                 the Java version the release needs (install.sh asks before pacman)
#   minecraft setup                the minecraft user, its folder, the server's jar (checked against
#                                  the SHA-256 or SHA-1 its makers publish), the service; started
#                                  only once Mojang's EULA is accepted (MC_EULA=yes)
#   minecraft off                  stops and removes the service and the jar; the world stays
#   minecraft status               the server, for the page, as JSON
#   minecraft start|stop|restart   the service (stop: "stop" over RCON, which saves the world first)
#   minecraft log [LINES]          the newest lines of its log, as JSON
#   minecraft cmd                  one console command, from standard input, through RCON
#   minecraft players              who is online, the whitelist, and the operators, as JSON
#   minecraft whitelist-add|whitelist-remove|op|deop|kick NAME
#   minecraft props                the settings the page shows, as JSON
#   minecraft set-props            changes them (JSON on standard input; minecraft-rcon checks it)
#   minecraft backup               a world backup now (save-off, save-all flush, tar, save-on)
#   minecraft backups              the world backups, their folder, and how many are kept, as JSON
#   minecraft backup-delete NAME   deletes one world backup
#   minecraft update-check         whether Paper has a newer build of this version, as JSON
#   minecraft update               that build: a world backup first, then the new jar, then a restart
#   minecraft outside on|off       friends outside: port 25565 open to everyone, or to home only
#   minecraft render-unit          the service, as setup writes it
#
# The server is Paper (MC_SOFTWARE=paper, the default: faster, and takes plugins) or Mojang's own
# (MC_SOFTWARE=vanilla), of the Minecraft version install.sh pins (MC_VERSION). Paper's build comes
# from PaperMC's API with its SHA-256; Mojang's from its version manifest with its SHA-1. The jar is
# root's, in /usr/share/wapa-box/minecraft; the world and the server's own files are the minecraft
# user's, in MC_DIR (/srv/minecraft). Java is Arch's package for the version the release needs.
# RCON listens on 127.0.0.1's port 25575 only as far as anyone else can tell: Minecraft opens it on
# every address, so the service adds an nftables table of its own that drops it from anywhere but
# this machine. The game's port, 25565, is opened in wapa-box's firewall (FIREWALL=on) to the home
# network, or to everyone with friends outside on; the router is never touched.
#
# Every page action is written to the server tools' log (system-trigger.sh does that). WAPA_LOCKED=1:
# the caller holds the server tools' lock already (a backup or update as system-trigger.sh's job).
# The WAPA_ variables point it elsewhere, for the tests:
#   WAPA_CONF WAPA_MC_JAR_DIR WAPA_MC_UNIT_DIR WAPA_MC_NFT WAPA_FW_RULES WAPA_MC_RCON WAPA_MC_USER
#   WAPA_JVM WAPA_PAPER_API WAPA_MOJANG_MANIFEST WAPA_MC_TEST_HTTP (lets http://127.0.0.1 downloads
#   through) WAPA_TOOLS_LOG WAPA_ADMIN_LOCK WAPA_NOW WAPA_NFT (the nft command)
set -uo pipefail

CONF=${WAPA_CONF:-/etc/wapa-box.conf}
JAR_DIR=${WAPA_MC_JAR_DIR:-/usr/share/wapa-box/minecraft}
UNIT_DIR=${WAPA_MC_UNIT_DIR:-/etc/systemd/system}
UNIT=wapa-box-minecraft.service
NFT_GUARD=${WAPA_MC_NFT:-/etc/wapa-box/minecraft-rcon.nft}
FW_RULES=${WAPA_FW_RULES:-/etc/wapa-box/firewall.nft}
RCON=${WAPA_MC_RCON:-/usr/lib/wapa-box/minecraft-rcon}
MC_USER=${WAPA_MC_USER:-minecraft}
JVM=${WAPA_JVM:-/usr/lib/jvm}
NFT=${WAPA_NFT:-nft}
PAPER_API=${WAPA_PAPER_API:-https://fill.papermc.io/v3}
MOJANG_MANIFEST=${WAPA_MOJANG_MANIFEST:-https://piston-meta.mojang.com/mc/game/version_manifest_v2.json}
TOOLS_LOG=${WAPA_TOOLS_LOG:-/var/log/wapa-box/admin-tools.log}
ADMIN_LOCK=${WAPA_ADMIN_LOCK:-/run/wapa-box-admin.lock}
# PaperMC asks downloaders to say who they are. No contact details: nothing about the owner is sent.
UA='wapa-box/1 (self-hosted home server; Minecraft add-on)'
GAME_PORT=25565
RCON_PORT=25575
NAME_RE='^[A-Za-z0-9_]{1,16}$'                                  # a Minecraft player name
BACKUP_RE='^minecraft-world-[0-9]{8}-[0-9]{6}\.tar\.zst$'
FW_TAG='comment "wapa-box minecraft"'

conf_get() { [[ -r $CONF ]] && sed -n "s/^$1=//p" "$CONF" | tail -n 1; }
die() { printf '%s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }

# The settings: from the environment (install.sh passes this run's), else /etc/wapa-box.conf.
MC_SOFTWARE=${MC_SOFTWARE:-$(conf_get MC_SOFTWARE)}
MC_SOFTWARE=${MC_SOFTWARE:-paper}
MC_VERSION=${MC_VERSION:-$(conf_get MC_VERSION)}
MC_MEMORY=${MC_MEMORY:-$(conf_get MC_MEMORY)}
MC_MEMORY=${MC_MEMORY:-4G}
MC_EULA=${MC_EULA:-$(conf_get MC_EULA)}
MC_OUTSIDE=${MC_OUTSIDE:-$(conf_get MC_OUTSIDE)}
MC_OUTSIDE=${MC_OUTSIDE:-off}
MC_DIR=${MC_DIR:-$(conf_get MC_DIR)}
MC_DIR=${MC_DIR:-/srv/minecraft}
MC_DIR=${MC_DIR%/}
MC_BACKUP_DIR=${MC_BACKUP_DIR:-$(conf_get MC_BACKUP_DIR)}
MC_BACKUP_DIR=${MC_BACKUP_DIR:-/srv/backups/minecraft}
MC_BACKUP_DIR=${MC_BACKUP_DIR%/}
MC_BACKUP_KEEP=${MC_BACKUP_KEEP:-$(conf_get MC_BACKUP_KEEP)}
[[ $MC_BACKUP_KEEP =~ ^[1-9][0-9]{0,2}$ ]] || MC_BACKUP_KEEP=7

check_settings() {
  [[ $MC_SOFTWARE == paper || $MC_SOFTWARE == vanilla ]] || die "MC_SOFTWARE must be paper or vanilla (got: $MC_SOFTWARE)."
  [[ $MC_VERSION =~ ^[0-9]{1,3}(\.[0-9]{1,3}){1,2}$ ]] || die "MC_VERSION must be a Minecraft release such as 26.3 (got: ${MC_VERSION:-nothing})."
  [[ $MC_MEMORY =~ ^[1-9][0-9]{0,5}[MG]$ ]] || die "MC_MEMORY must be like 4G or 3072M (got: $MC_MEMORY)."
  (( $(mem_mb) >= 512 )) || die "MC_MEMORY must be at least 512M (got: $MC_MEMORY)."
  for d in "$MC_DIR" "$MC_BACKUP_DIR"; do
    [[ $d =~ ^/[A-Za-z0-9._/-]+$ && $d != *..* && $d != / ]] || die "MC_DIR and MC_BACKUP_DIR must be full paths of letters, digits, . _ - and / (got: $d)."
  done
}
mem_mb() { local n=${MC_MEMORY%[MG]}; if [[ $MC_MEMORY == *G ]]; then echo $((n * 1024)); else echo "$n"; fi; }

# Runs a command as the minecraft user, so it can reach only what that user can (its own folder).
as_mc() {
  if (( EUID == 0 )) && [[ $MC_USER != root ]]; then runuser -u "$MC_USER" -- "$@"; else "$@"; fi
}
rcon() { as_mc python3 -I "$RCON" --dir "$MC_DIR" "$@"; }

# ---------- The release: which jar, from where, checked how ----------

api() { curl -fsS --retry 2 --max-time 60 -A "$UA" "$1"; }
https_only() {   # a download address must be https (the tests' stand-ins are on 127.0.0.1)
  [[ $1 =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?/[A-Za-z0-9._~/%+-]*$ ]] && return 0
  [[ ${WAPA_MC_TEST_HTTP:-} == 1 && $1 =~ ^http://127\.0\.0\.1:[0-9]+/[A-Za-z0-9._~/%+-]*$ ]]
}
installed() { jq -c . "$JAR_DIR/release.json" 2>/dev/null; }
installed_get() { jq -r --arg k "$1" '.[$k] // empty' "$JAR_DIR/release.json" 2>/dev/null; }
# Which Java the release needs (a whole number). Read from what's installed when it's the same
# release; otherwise asked from PaperMC's API or Mojang's manifest. Plain sed: install.sh asks this
# before pacman has installed jq.
java_major() {
  local f=$JAR_DIR/release.json url v n
  if [[ -r $f ]] && grep -q "\"software\": *\"$MC_SOFTWARE\"" "$f" && grep -q "\"version\": *\"${MC_VERSION//./\\.}\"" "$f"; then
    n=$(sed -n 's/.*"java": *\([0-9][0-9]*\).*/\1/p' "$f" | head -n 1)
    if [[ -n $n ]]; then echo "$n"; return 0; fi
  fi
  v=${MC_VERSION//./\\.}
  if [[ $MC_SOFTWARE == paper ]]; then
    n=$(api "$PAPER_API/projects/paper/versions/$MC_VERSION" | grep -o '"minimum": *[0-9]*' | head -n 1 | grep -o '[0-9]*$')
  else
    url=$(api "$MOJANG_MANIFEST" | grep -o "{\"id\": *\"$v\"[^}]*}" | grep -o '"url": *"[^"]*"' | head -n 1 | sed 's/.*"\([^"]*\)"$/\1/')
    https_only "$url" || { echo "Mojang's version list has no release $MC_VERSION." >&2; return 1; }
    n=$(api "$url" | grep -o '"majorVersion": *[0-9]*' | head -n 1 | grep -o '[0-9]*$')
  fi
  [[ $n =~ ^[0-9]{1,3}$ ]] || { echo "Couldn't tell which Java Minecraft $MC_VERSION needs ($MC_SOFTWARE)." >&2; return 1; }
  echo "$n"
}
# The newest stable Paper build of a version: {id, name, url, sha256}.
paper_newest() {
  api "$PAPER_API/projects/paper/versions/$1/builds" | jq -ce '[.[] | select(.channel == "STABLE")] | max_by(.id)
    | {id, name: .downloads["server:default"].name, url: .downloads["server:default"].url, sha256: .downloads["server:default"].checksums.sha256}' 2>/dev/null
}
# Downloads the release into $1 (a folder) as server.jar, checked, and writes release.json beside it.
fetch_release() {
  local tmp=$1 build=null sum algo url name java meta vurl vsum
  if [[ $MC_SOFTWARE == paper ]]; then
    meta=$(paper_newest "$MC_VERSION") || die "PaperMC has no stable Paper build for Minecraft $MC_VERSION yet (or its API didn't answer). Try again later, or MC_SOFTWARE=vanilla."
    build=$(jq -r '.id' <<<"$meta") url=$(jq -r '.url' <<<"$meta") sum=$(jq -r '.sha256' <<<"$meta") name=$(jq -r '.name' <<<"$meta") algo=sha256
    [[ $build =~ ^[0-9]{1,6}$ && $sum =~ ^[0-9a-f]{64}$ ]] || die "PaperMC's API answered something unexpected for build $build."
    java=$(api "$PAPER_API/projects/paper/versions/$MC_VERSION" | jq -e '.version.java.version.minimum' 2>/dev/null)
    say "Downloading Paper $MC_VERSION build $build ($name)"
  else
    meta=$(api "$MOJANG_MANIFEST" | jq -ce --arg v "$MC_VERSION" '.versions[] | select(.id == $v and .type == "release") | {url, sha1}' 2>/dev/null) ||
      die "Mojang's version list has no release $MC_VERSION."
    vurl=$(jq -r '.url' <<<"$meta") vsum=$(jq -r '.sha1' <<<"$meta")
    https_only "$vurl" && [[ $vsum =~ ^[0-9a-f]{40}$ ]] || die "Mojang's version list answered something unexpected for $MC_VERSION."
    curl -fsS --retry 2 --max-time 60 -A "$UA" -o "$tmp/version.json" "$vurl" || die "Couldn't download Minecraft $MC_VERSION's details from Mojang."
    printf '%s  %s\n' "$vsum" "$tmp/version.json" | sha1sum -c --quiet - >/dev/null 2>&1 ||
      die "Minecraft $MC_VERSION's details from Mojang aren't what its version list says (SHA-1 differs), so nothing was installed."
    url=$(jq -r '.downloads.server.url // empty' "$tmp/version.json") sum=$(jq -r '.downloads.server.sha1 // empty' "$tmp/version.json")
    java=$(jq -e '.javaVersion.majorVersion' "$tmp/version.json" 2>/dev/null) algo=sha1
    [[ $sum =~ ^[0-9a-f]{40}$ ]] || die "Mojang has no server for Minecraft $MC_VERSION."
    say "Downloading Minecraft's own server $MC_VERSION"
  fi
  [[ $java =~ ^[0-9]{1,3}$ ]] || die "Couldn't tell which Java Minecraft $MC_VERSION needs."
  https_only "$url" || die "The server's download address isn't https ($url), so it wasn't used."
  curl -fL --retry 3 --max-time 900 -A "$UA" -o "$tmp/server.jar" "$url" || die "Couldn't download the server. Check the internet connection and run this again."
  printf '%s  %s\n' "$sum" "$tmp/server.jar" | "${algo}sum" -c --quiet - >/dev/null 2>&1 ||
    die "The downloaded server isn't the file its makers published (${algo^^} differs), so it wasn't installed. Nothing changed."
  jq -n --arg software "$MC_SOFTWARE" --arg version "$MC_VERSION" --argjson build "$build" --arg algo "$algo" --arg sum "$sum" \
    --argjson java "$java" --arg url "$url" --arg at "$(date -Is)" \
    '{software: $software, version: $version, build: $build, java: $java, ($algo): $sum, url: $url, installed: $at}' > "$tmp/release.json"
}
# Puts the checked jar in place (root's; the minecraft user can't change it).
place_release() {
  local tmp=$1
  install -d -m 755 -- "$JAR_DIR"
  install -m 644 -- "$tmp/server.jar" "$JAR_DIR/server.jar.new" && mv -f -- "$JAR_DIR/server.jar.new" "$JAR_DIR/server.jar" || die "Couldn't put the server in $JAR_DIR."
  install -m 644 -- "$tmp/release.json" "$JAR_DIR/release.json"
}
# version a is older than version b
older() { [[ $1 != "$2" && $(printf '%s\n%s\n' "$1" "$2" | sort -V | head -n 1) == "$1" ]]; }

# ---------- The service ----------

# Paper's recommended flags (its API lists them per version); the compact object headers need Java 25.
render_unit() {
  local java=${1:-} mb flags
  [[ -n $java ]] || java=$(installed_get java)
  mb=$(mem_mb)
  flags="-XX:+AlwaysPreTouch -XX:+DisableExplicitGC -XX:+PerfDisableSharedMem -XX:+UnlockExperimentalVMOptions -XX:+UseG1GC -XX:G1HeapRegionSize=8M -XX:G1MaxNewSizePercent=40 -XX:G1MixedGCCountTarget=4 -XX:G1MixedGCLiveThresholdPercent=90 -XX:G1NewSizePercent=30 -XX:G1RSetUpdatingPauseTimePercent=5 -XX:G1ReservePercent=20 -XX:InitiatingHeapOccupancyPercent=15 -XX:MaxTenuringThreshold=1 -XX:SurvivorRatio=32"
  if (( ${java:-0} >= 25 )); then flags="-XX:+UseCompactObjectHeaders $flags"; fi
  cat <<EOF
# Written by wapa-box (minecraft.sh setup); install.sh --with-minecraft writes it again.
[Unit]
Description=Minecraft server for wapa-box (${MC_SOFTWARE^} $MC_VERSION; Server tools, Minecraft tab)
Wants=network-online.target
After=network-online.target

[Service]
User=$MC_USER
Group=$MC_USER
WorkingDirectory=$MC_DIR
# RCON only from this machine (Minecraft opens it on every address).
ExecStartPre=+/usr/bin/nft -f $NFT_GUARD
ExecStart=$JVM/java-$java-openjdk/bin/java -Xms${mb}M -Xmx${mb}M $flags -jar $JAR_DIR/server.jar --nogui
# Stopping: "stop" over RCON (the world is saved first), then wait for it to end.
ExecStop=/usr/bin/python3 -I $RCON --dir $MC_DIR stop \$MAINPID
ExecStopPost=-+/usr/bin/nft delete table inet wapa_box_mc
TimeoutStopSec=150
SuccessExitStatus=0 143
Restart=on-failure
RestartSec=15
UMask=0027
MemoryMax=$((mb + mb / 2 + 512))M
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ReadWritePaths=$MC_DIR
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native

[Install]
WantedBy=multi-user.target
EOF
}
render_guard() {
  cat <<EOF
# Written by wapa-box (minecraft.sh): Minecraft's RCON (port $RCON_PORT) only from this machine.
table inet wapa_box_mc
delete table inet wapa_box_mc
table inet wapa_box_mc {
    chain input {
        type filter hook input priority filter - 10; policy accept;
        iif != lo tcp dport $RCON_PORT drop
    }
}
EOF
}
state() { systemctl show -p ActiveState --value "$UNIT" 2>/dev/null; }
active() { [[ $(state) == active ]]; }

setup() {
  local tmp want_java have_sw have_ver changed=false eula_now
  check_settings
  command -v jq >/dev/null || die "jq isn't installed (pacman -S jq)."
  [[ -r $RCON ]] || die "minecraft-rcon isn't installed in $RCON."
  # The minecraft user: no shell, no home of its own but its folder.
  if ! id -u "$MC_USER" >/dev/null 2>&1; then
    useradd --system --user-group --home-dir "$MC_DIR" --no-create-home --shell /usr/bin/nologin --comment 'wapa-box Minecraft server' "$MC_USER" ||
      die "Couldn't add the $MC_USER user."
  fi
  install -d -m 750 -- "$MC_DIR" || die "Couldn't make $MC_DIR."
  chown -- "$MC_USER:" "$MC_DIR" && chmod 750 -- "$MC_DIR"   # "user:" is the user and its own group
  # The release: kept while it's the same software and version (its jar still matching); a newer
  # version gets a world backup first; an older one is refused (worlds don't go back).
  have_sw=$(installed_get software) have_ver=$(installed_get version)
  if [[ -n $have_ver && $have_sw == "$MC_SOFTWARE" ]] && older "$MC_VERSION" "$have_ver"; then
    die "Minecraft $have_ver is installed, and its world can't go back to $MC_VERSION. To keep $have_ver: sudo MC_VERSION=$have_ver ./install.sh"
  fi
  if [[ $have_sw == "$MC_SOFTWARE" && $have_ver == "$MC_VERSION" ]] && jar_ok; then
    say "${MC_SOFTWARE^} $MC_VERSION$( [[ $(installed_get build) =~ ^[0-9]+$ ]] && printf ' build %s' "$(installed_get build)") is already installed"
  else
    if [[ $have_sw == paper && $MC_SOFTWARE == vanilla ]]; then
      say "Going from Paper to Minecraft's own server: Paper keeps the Nether and the End in world_nether and world_the_end, which the vanilla server doesn't read. They stay in $MC_DIR."
    fi
    if [[ -n $have_ver && -d $MC_DIR/world ]]; then
      say "Backing up the world before the change"
      run_backup_locked || die "The world backup didn't work, so the server wasn't changed."
    fi
    tmp=$(mktemp -d) || die "Couldn't make a folder to work in."
    # shellcheck disable=SC2064
    trap "rm -rf -- '$tmp'" EXIT
    fetch_release "$tmp"
    place_release "$tmp"
    rm -rf -- "$tmp"
    trap - EXIT
    changed=true
  fi
  want_java=$(installed_get java)
  [[ -x $JVM/java-$want_java-openjdk/bin/java ]] ||
    die "Java $want_java isn't installed ($JVM/java-$want_java-openjdk). It comes from Arch's repos: pacman -S jre$want_java-openjdk-headless"
  # server.properties: RCON for wapa-box, the game on 25565, the whitelist on the first time.
  rcon setup-props || die "Couldn't write $MC_DIR/server.properties."
  # The RCON guard, and the service.
  install -d -m 755 -- "$(dirname -- "$NFT_GUARD")"
  render_guard > "$NFT_GUARD.new" && chmod 644 -- "$NFT_GUARD.new" && mv -f -- "$NFT_GUARD.new" "$NFT_GUARD"
  render_unit "$want_java" > "$UNIT_DIR/$UNIT.new" || die "Couldn't write the service."
  if ! cmp -s -- "$UNIT_DIR/$UNIT.new" "$UNIT_DIR/$UNIT"; then changed=true; fi
  mv -f -- "$UNIT_DIR/$UNIT.new" "$UNIT_DIR/$UNIT"
  systemctl daemon-reload
  # Mojang's EULA: only the owner accepts it (install.sh --accept-minecraft-eula, or yes in setup.sh).
  if [[ $MC_EULA == yes ]]; then
    eula_now="#By changing the setting below to TRUE you are indicating your agreement to our EULA (https://aka.ms/MinecraftEULA).
# Accepted by the owner with install.sh --accept-minecraft-eula (MC_EULA=yes in $CONF).
eula=true"
    if [[ $(as_mc cat -- "$MC_DIR/eula.txt" 2>/dev/null | sed -n 's/^eula=//p') != true ]]; then
      printf '%s\n' "$eula_now" | as_mc tee -- "$MC_DIR/eula.txt" >/dev/null || die "Couldn't write $MC_DIR/eula.txt."
    fi
    systemctl enable --quiet "$UNIT"
    if active && $changed; then
      say "Restarting the Minecraft server for the change (players are disconnected for a moment)"
      systemctl restart "$UNIT" || die "The Minecraft server didn't start: journalctl -u wapa-box-minecraft"
    elif ! active; then
      systemctl start "$UNIT" || die "The Minecraft server didn't start: journalctl -u wapa-box-minecraft"
    fi
    say "Minecraft server on: ${MC_SOFTWARE^} $MC_VERSION, $MC_MEMORY of memory, the world in $MC_DIR. Manage it in Server tools, Minecraft tab."
  else
    systemctl disable --now "$UNIT" >/dev/null 2>&1 || true
    say "The Minecraft server is installed but not started: it needs Mojang's EULA (https://aka.ms/MinecraftEULA)."
    say "Read it; if you agree: sudo ./install.sh --accept-minecraft-eula"
  fi
}
jar_ok() {
  local sum
  [[ -r $JAR_DIR/server.jar ]] || return 1
  sum=$(installed_get sha256)
  if [[ -n $sum ]]; then printf '%s  %s\n' "$sum" "$JAR_DIR/server.jar" | sha256sum -c --quiet - >/dev/null 2>&1; return; fi
  sum=$(installed_get sha1)
  [[ -n $sum ]] && printf '%s  %s\n' "$sum" "$JAR_DIR/server.jar" | sha1sum -c --quiet - >/dev/null 2>&1
}

off() {
  systemctl disable --now "$UNIT" >/dev/null 2>&1 || true
  "$NFT" delete table inet wapa_box_mc >/dev/null 2>&1 || true
  rm -f -- "$UNIT_DIR/$UNIT" "$NFT_GUARD"
  rm -rf -- "$JAR_DIR"
  systemctl daemon-reload 2>/dev/null || true
  (fw_apply none) || say "Port $GAME_PORT is still in $FW_RULES; install.sh writes the firewall again without it."
  say "Minecraft server off: its service and the server program are gone, and port $GAME_PORT is closed."
  say "The world stays in $MC_DIR, and its backups in $MC_BACKUP_DIR. --with-minecraft brings the server back with it."
  say "To remove them for good: sudo rm -r $MC_DIR $MC_BACKUP_DIR; sudo userdel $MC_USER. Java stays installed (pacman -Rns removes it)."
}

# ---------- Friends outside (wapa-box's firewall) ----------

# Port 25565 in wapa-box's firewall: from the home network (the firewall's home sets), from
# anywhere, or not at all. The lines are marked, so they can be swapped without install.sh.
fw_lines() {
  case $1 in
    anywhere) printf '        tcp dport %s accept %s\n' "$GAME_PORT" "$FW_TAG" ;;
    home)
      if grep -q '^    set home4 ' "$FW_RULES"; then printf '        ip saddr @home4 tcp dport %s accept %s\n' "$GAME_PORT" "$FW_TAG"; fi
      if grep -q '^    set home6 ' "$FW_RULES"; then printf '        ip6 saddr @home6 tcp dport %s accept %s\n' "$GAME_PORT" "$FW_TAG"; fi ;;
  esac
}
fw_apply() {
  local new
  [[ -f $FW_RULES ]] || return 0   # no wapa-box firewall: nothing to open or close
  new=$(mktemp "$FW_RULES.XXXXXX") || die "Couldn't write the firewall's rules."
  # The old lines out; the new ones at the end of the input chain (the "    }" that closes it).
  MC_LINES=$(fw_lines "$1") awk '
    index($0, "comment \"wapa-box minecraft\"") { next }
    /^    chain input \{$/ { chain = 1 }
    chain && !done && /^    }$/ { if (ENVIRON["MC_LINES"] != "") print ENVIRON["MC_LINES"]; done = 1 }
    { print }' "$FW_RULES" > "$new"
  if ! "$NFT" -c -f "$new" >/dev/null 2>&1; then rm -f -- "$new"; die "nftables rejected the changed firewall rules, so they stay as they were."; fi
  chmod 644 -- "$new" && mv -f -- "$new" "$FW_RULES"
  # Loaded at once (the file replaces the table in one go) when the firewall is on now.
  if "$NFT" list table inet wapa_box >/dev/null 2>&1; then "$NFT" -f "$FW_RULES" || die "nftables didn't load the changed rules."; fi
}
set_conf() {   # NAME VALUE in /etc/wapa-box.conf (install.sh keeps it on its next run)
  local tmp
  tmp=$(mktemp "$CONF.XXXXXX") || die "Couldn't write $CONF."
  { grep -v "^$1=" "$CONF" 2>/dev/null; printf '%s=%s\n' "$1" "$2"; } > "$tmp"
  chmod 644 -- "$tmp" && mv -f -- "$tmp" "$CONF"
}
outside() {
  local ip
  [[ $1 == on || $1 == off ]] || die "Friends outside is on or off."
  if [[ $1 == on ]]; then fw_apply anywhere; else fw_apply home; fi
  set_conf MC_OUTSIDE "$1"
  ip=$(addresses | head -n 1)
  if [[ ! -f $FW_RULES ]]; then
    say "Friends outside: $1. wapa-box's firewall is off, so nothing on this server blocks port $GAME_PORT either way.$([[ $1 == on ]] && printf ' Friends outside also need TCP port %s forwarded on your router to this server (%s); do that there yourself.' "$GAME_PORT" "${ip:-its address at home}")"
  elif [[ $1 == on ]]; then
    say "Friends outside: on. Port $GAME_PORT is open to everyone in wapa-box's firewall. Forward TCP port $GAME_PORT on your router to this server (${ip:-its address at home}) yourself; wapa-box never changes the router."
  else
    say "Friends outside: off. Only the home network can join. If you forwarded port $GAME_PORT on your router, you can remove that there."
  fi
}
addresses() { ip -4 -o addr show scope global 2>/dev/null | awk '{ split($4, a, "/"); print a[1] }'; }

# ---------- What the page shows ----------

status_json() {
  local show live='{}' fw props
  show=$(systemctl show -p ActiveState -p SubState -p ActiveEnterTimestamp -p MemoryCurrent "$UNIT" 2>/dev/null)
  if [[ $(sed -n 's/^ActiveState=//p' <<<"$show") == active ]]; then live=$(rcon status 2>/dev/null) || live='{"online": false}'; fi
  [[ -n $live ]] || live='{}'
  fw=$(conf_get FIREWALL)
  props=$(rcon props 2>/dev/null) || props=null
  [[ -n $props ]] || props=null
  jq -nc --argjson rel "$(installed || echo null)" --arg show "$show" --argjson live "$live" --argjson props "$props" \
    --arg eula "$MC_EULA" --arg outside "$MC_OUTSIDE" --arg fw "${fw:-off}" --arg dir "$MC_DIR" --arg bdir "$MC_BACKUP_DIR" \
    --arg memory "$MC_MEMORY" --argjson mb "$(mem_mb)" --arg addrs "$(addresses)" --argjson port "$GAME_PORT" '
    ($show | split("\n") | map(select(test("=")) | capture("^(?<key>[^=]+)=(?<value>.*)$")) | from_entries) as $s
    | {installed: true, software: ($rel.software // null), version: ($rel.version // null), build: ($rel.build // null),
       java: ($rel.java // null), eula: ($eula == "yes"),
       state: ($s.ActiveState // "inactive"), sub: ($s.SubState // ""),
       since: (if ($s.ActiveState // "") == "active" and ($s.ActiveEnterTimestamp // "") != "" then $s.ActiveEnterTimestamp else null end),
       memory: {used: (($s.MemoryCurrent // "") | tonumber? // null), max: ($mb * 1048576), setting: $memory},
       online: ($live.online // false), players: ($live.players // []), count: ($live.count // 0), max: ($live.max // ($props.maxPlayers // null)),
       tps: ($live.tps // null), mspt: ($live.mspt // null), pvp: ($live.pvp // null),
       outside: ($outside == "on"), firewall: $fw, port: $port, dir: $dir, backupDir: $bdir,
       addresses: ($addrs | split("\n") | map(select(length > 0)))}'
}
log_json() {
  local n=${1:-200}
  [[ $n =~ ^[0-9]{1,3}$ ]] && (( n > 0 )) || n=200
  as_mc tail -n "$n" -- "$MC_DIR/logs/latest.log" 2>/dev/null | LC_ALL=C sed -e 's/\x1b\[[0-9;]*[A-Za-z]//g' -e 's/\xc2\xa7.//g' | tr -d '\r' |
    jq -R -s -c '{lines: (split("\n") | if .[-1] == "" then .[:-1] else . end)}'
}
players_json() {
  local live='{}' wl ops
  if active; then live=$(rcon status 2>/dev/null) || live='{}'; fi
  [[ -n $live ]] || live='{}'
  wl=$(as_mc cat -- "$MC_DIR/whitelist.json" 2>/dev/null | jq -c '[.[]? | .name? | strings]' 2>/dev/null)
  [[ -n $wl ]] || wl='[]'
  ops=$(as_mc cat -- "$MC_DIR/ops.json" 2>/dev/null | jq -c '[.[]? | {name: (.name? // ""), level: (.level? // 4)} | select(.name | length > 0)]' 2>/dev/null)
  [[ -n $ops ]] || ops='[]'
  jq -nc --argjson live "$live" --argjson wl "$wl" --argjson ops "$ops" --argjson running "$(active && echo true || echo false)" \
    '{running: $running, online: ($live.players // []), whitelist: ($wl | sort_by(ascii_downcase)), ops: ($ops | sort_by(.name | ascii_downcase))}'
}
need_running() { active || die "The server isn't running. Start it first."; }
player_cmd() {
  local what=$1 name=${2:-} out
  [[ $name =~ $NAME_RE ]] || die "Player names are 1 to 16 letters, digits, and _."
  need_running
  case $what in
    whitelist-add) out=$(rcon run whitelist add "$name" 2>&1) ;;
    whitelist-remove) out=$(rcon run whitelist remove "$name" 2>&1) ;;
    op) out=$(rcon run op "$name" 2>&1) ;;
    deop) out=$(rcon run deop "$name" 2>&1) ;;
    kick) out=$(rcon run kick "$name" "Kicked by an admin" 2>&1) ;;
  esac || die "${out:-The server did not answer.}"
  printf '%s\n' "${out:-Done}"
}
console_cmd() {
  local cmd out
  IFS= read -r -N 300 cmd
  cmd=${cmd%$'\n'}
  cmd=${cmd#/}
  [[ -n $cmd && ${#cmd} -le 256 && $cmd != *[[:cntrl:]]* ]] || die "A command is one line of at most 256 characters."
  need_running
  out=$(rcon run "$cmd" 2>&1) || die "${out:-The server did not answer.}"
  printf '%s\n' "${out:-(no answer)}"
}

# ---------- World backups ----------

backups_sorted() { find "$MC_BACKUP_DIR" -maxdepth 1 -type f -name 'minecraft-world-*.tar.zst' -printf '%f\n' 2>/dev/null | grep -E "$BACKUP_RE" | sort -r; }
backups_json() {
  backups_sorted | while IFS= read -r n; do
    printf '%s\t%s\t%s\n' "$n" "$(stat -c %s -- "$MC_BACKUP_DIR/$n")" "$(date -Is -r "$MC_BACKUP_DIR/$n")"
  done | jq -R -s -c --arg dir "$MC_BACKUP_DIR" --argjson keep "$MC_BACKUP_KEEP" '
    {dir: $dir, keep: $keep, backups: [split("\n")[] | select(length > 0) | split("\t") | {name: .[0], size: (.[1] | tonumber), date: .[2]}]}'
}
# One tar.zst of the server's folder (the world, its settings, the whitelist, plugins), without
# what the server makes again by itself (libraries, versions, cache, logs). While it runs, saving
# is paused (save-off, save-all flush), so the files don't change under tar; save-on after, always.
# tar runs as the minecraft user; root writes the archive, root's alone (0600, in a 0700 folder).
paused=false
bk_tmp=
resume_saving() { if $paused; then rcon run save-on >/dev/null 2>&1; paused=false; fi; }
run_backup() {
  local now name size list p gone=0 rc
  command -v zstd >/dev/null || die "zstd isn't installed (pacman -S zstd)."
  [[ -d $MC_DIR ]] || die "There's no Minecraft folder ($MC_DIR) to back up."
  now=${WAPA_NOW:-$(date +%Y%m%d-%H%M%S)}
  name=minecraft-world-$now.tar.zst
  install -d -m 700 -- "$MC_BACKUP_DIR" || die "Couldn't make the backup folder $MC_BACKUP_DIR."
  chmod 700 -- "$MC_BACKUP_DIR"
  bk_tmp=$(mktemp -- "$MC_BACKUP_DIR/.making-XXXXXX") || die "Couldn't write in $MC_BACKUP_DIR."
  trap 'resume_saving; rm -f -- "$bk_tmp"' EXIT
  if active; then
    rcon run save-off >/dev/null 2>&1 && paused=true
    rcon run save-all flush >/dev/null 2>&1 || say "The server didn't confirm saving; the backup is made anyway."
  fi
  as_mc tar --zstd -C "$MC_DIR" --exclude=./libraries --exclude=./versions --exclude=./cache --exclude=./logs \
    --exclude=./crash-reports --exclude=./plugins/.paper-remapped --exclude='./.server.properties.*' -cf - . > "$bk_tmp"
  rc=$?
  resume_saving
  # 1: a file changed while it was read (a log, say); the archive is still good.
  (( rc <= 1 )) && [[ -s $bk_tmp ]] || die "tar couldn't make the archive (is the disk full?)."
  chmod 600 -- "$bk_tmp"
  mv -f -- "$bk_tmp" "$MC_BACKUP_DIR/$name" || die "Couldn't move the archive into $MC_BACKUP_DIR."
  trap - EXIT
  mapfile -t list < <(backups_sorted)
  if (( ${#list[@]} > MC_BACKUP_KEEP )); then
    for p in "${list[@]:MC_BACKUP_KEEP}"; do rm -f -- "$MC_BACKUP_DIR/$p" && gone=$((gone + 1)); done
  fi
  size=$(numfmt --to=iec --suffix=B "$(stat -c %s -- "$MC_BACKUP_DIR/$name")")
  printf 'Backed up the world to %s (%s)%s\n' "$name" "$size" "$( (( gone )) && printf '; removed %d older' "$gone")"
}
tools_log() {   # as system-trigger.sh writes them: time, admin, account id, action, target, result
  mkdir -p -- "$(dirname -- "$TOOLS_LOG")" 2>/dev/null
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -Is)" "$1" "${2:--}" "$3" "${4:--}" "$5" | tr -d '\r' >> "$TOOLS_LOG" 2>/dev/null
  chmod 640 "$TOOLS_LOG" 2>/dev/null
  return 0
}
# With the server tools' lock (unless the caller has it), like backup.sh.
run_backup_locked() {
  local out
  if [[ ${WAPA_LOCKED:-} != 1 ]]; then
    exec 8>"$ADMIN_LOCK"
    flock -w 600 8 || die "Another server tool action is running."
  fi
  if out=$(run_backup 2>&1); then
    [[ ${WAPA_LOCKED:-} == 1 ]] || tools_log install.sh '' mc-backup '' "ok: $out"
    printf '%s\n' "$out"
  else
    [[ ${WAPA_LOCKED:-} == 1 ]] || tools_log install.sh '' mc-backup '' "failed: $out"
    printf '%s\n' "$out" >&2
    return 1
  fi
}
backup_delete() {
  [[ $1 =~ $BACKUP_RE && -f $MC_BACKUP_DIR/$1 ]] || die "There's no world backup by that name."
  rm -f -- "$MC_BACKUP_DIR/$1" || die "Couldn't delete it."
  printf 'Deleted %s\n' "$1"
}

# ---------- Updates: a newer Paper build of the same Minecraft version ----------

update_check() {
  local have newest
  have=$(installed_get build)
  if [[ $(installed_get software) != paper ]]; then
    jq -nc --arg v "$(installed_get version)" '{software: "vanilla", version: $v, build: null, newest: null, newer: false}'
    return 0
  fi
  newest=$(paper_newest "$(installed_get version)" | jq -r '.id' 2>/dev/null)
  [[ $newest =~ ^[0-9]+$ ]] || die "PaperMC's API didn't answer. Try again later."
  jq -nc --arg v "$(installed_get version)" --argjson have "${have:-0}" --argjson newest "$newest" \
    '{software: "paper", version: $v, build: $have, newest: $newest, newer: ($newest > $have)}'
}
update() {
  local tmp have newest was_active=false
  [[ $(installed_get software) == paper ]] || die "Updates from here are for Paper. Minecraft's own server has one build per version: a newer version comes with install.sh (MC_VERSION)."
  MC_SOFTWARE=paper MC_VERSION=$(installed_get version)
  have=$(installed_get build)
  newest=$(paper_newest "$MC_VERSION" | jq -r '.id' 2>/dev/null)
  [[ $newest =~ ^[0-9]+$ ]] || die "PaperMC's API didn't answer. Try again later."
  if (( newest <= have )); then say "Paper $MC_VERSION build $have is the newest already"; return 0; fi
  say "Paper $MC_VERSION: build $have is installed, $newest is out. Backing up the world first."
  run_backup || die "The world backup didn't work, so nothing was updated."
  tmp=$(mktemp -d) || die "Couldn't make a folder to work in."
  # shellcheck disable=SC2064
  trap "rm -rf -- '$tmp'" EXIT
  fetch_release "$tmp"
  if active; then was_active=true; fi
  place_release "$tmp"
  render_unit "$(installed_get java)" > "$UNIT_DIR/$UNIT.new" && mv -f -- "$UNIT_DIR/$UNIT.new" "$UNIT_DIR/$UNIT"
  systemctl daemon-reload
  if $was_active; then
    say "Restarting the server with the new build"
    systemctl restart "$UNIT" || die "Updated to build $newest, but the server didn't start again: journalctl -u wapa-box-minecraft"
  fi
  say "Updated Paper $MC_VERSION to build $newest$($was_active && echo ', and restarted')"
}

# ---------- Start, stop ----------

service() {
  case $1 in
    start|restart)
      [[ $MC_EULA == yes ]] || die "Mojang's EULA isn't accepted, so the server doesn't start. On the server: sudo ./install.sh --accept-minecraft-eula (https://aka.ms/MinecraftEULA)."
      systemctl --no-block "$1" "$UNIT" || die "systemd didn't $1 it: journalctl -u wapa-box-minecraft" ;;
    stop) systemctl --no-block stop "$UNIT" || die "systemd didn't stop it: journalctl -u wapa-box-minecraft" ;;
  esac
  case $1 in
    start) say "Starting; it takes a minute before players can join." ;;
    restart) say "Restarting; players are disconnected, and can join again in a minute." ;;
    stop) say "Stopping; the world is saved first." ;;
  esac
}

case ${1:-} in
  java) check_settings; java_major ;;
  setup) setup ;;
  off) off ;;
  status) status_json ;;
  start|stop|restart) service "$1" ;;
  log) log_json "${2:-}" ;;
  cmd) console_cmd ;;
  players) players_json ;;
  whitelist-add|whitelist-remove|op|deop|kick) player_cmd "$1" "${2:-}" ;;
  props) rcon props ;;
  set-props) rcon set-props ;;
  backup) run_backup_locked ;;
  backups) backups_json ;;
  backup-delete) backup_delete "${2:-}" ;;
  update-check) update_check ;;
  update)
    if [[ ${WAPA_LOCKED:-} != 1 ]]; then exec 8>"$ADMIN_LOCK"; flock -w 600 8 || die "Another server tool action is running."; fi
    update ;;
  outside) outside "${2:-}" ;;
  render-unit) check_settings; render_unit "${2:-}" ;;
  *) die "Usage: minecraft java|setup|off|status|start|stop|restart|log|cmd|players|whitelist-add|whitelist-remove|op|deop|kick NAME|props|set-props|backup|backups|backup-delete NAME|update-check|update|outside on|off|render-unit" ;;
esac
