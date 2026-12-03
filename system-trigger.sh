#!/usr/bin/env bash
# Answers one request from nginx on wapa-box's trigger socket, for the System page:
#   GET  /state     whether an update is running, and whether the server needs a restart
#   GET  /health    uptime, load, memory, temperatures, disks, addresses, services, and the GPU test
#   POST /update    starts the system update (system-update.sh, as wapa-box-system-update.service)
#   POST /update-wapa  updates wapa-box alone (system-update.sh wapa, as wapa-box-wapa-update.service)
#   GET  /repair    the running or last repair (repair.json), with the end of its output (repair.log)
#   POST /repair    starts a repair (repair.sh, as wapa-box-repair.service). The body may be
#                   {"user": ..., "password": ...}: a Jellyfin admin's sign-in, for the one part that
#                   needs it; left root-only under /run for repair.sh, which deletes it at once
#   GET  /auto      the automatic updates setting (auto-update.json, for autoupdate.sh), and
#                   whether autoupdate.sh can see who is watching (a Jellyfin key is there)
#   POST /auto/<off|nightly|asap>/<hour 0-23>/<checks|nochecks>   sets it
#   POST /check     checks again for updates (wapa-box-updates.service)
#   POST /gpu       tests the graphics cards again (wapa-box-gpu.service)
#   POST /kiosk     restarts the TV screen (install.sh --with-kiosk), when there is one
#   GET  /perms     who may do what with downloads (permissions.json), for the Accounts page
#   POST /perms/<account id or "default">/<none|view|manage>   sets one of them
#   POST /perms/seerr/<account id>/<none|requests|jobs>   what it may do in Jellyseerr (access.sh)
#   POST /restart   restarts the server, only when an update installed a new kernel
# Server tools (admins with two-factor on, at home; see "Server tools" below):
#   GET  /tools/job                the running or last long action, with the end of its output
#   GET  /tools/log                the newest lines of the server tools' log (admin-tools.log)
#   GET  /tools/pkg/installed      every installed package: name, version, explicit, protected
#   GET  /tools/pkg/orphans        packages installed as dependencies that nothing needs now
#   GET  /tools/pkg/search/<term>  pacman -Ss
#   GET  /tools/pkg/info/<name>    pacman -Qi, or -Si when it isn't installed
#   POST /tools/pkg/install/<name>     pacman -S --needed, official repositories only (202)
#   POST /tools/pkg/remove/<name>      pacman -Rns, refused for what wapa-box stands on (202)
#   POST /tools/pkg/remove-orphans     pacman -Rns on pacman -Qdtq (202)
#   POST /tools/pkg/clean              paccache -rk2 (202)
#   /tools/files/...  and  GET /files-get/<ticket>   the file manager: files.py (see there)
# NAS (samba.sh and backup.sh; see "Server tools: NAS" below):
#   GET  /tools/shares                       shares and share users
#   POST /tools/shares/<id>/<on|off|ro|rw>   a share on or off, read-only or read-write
#   POST /tools/smb/user/<name>              adds a share user; the body is its password
#   POST /tools/smb/passwd/<name>            sets a share user's password; the body is the password
#   POST /tools/smb/remove/<name>            removes a share user
#   GET  /tools/backup                       settings backups, their folder, and the daily timer
#   POST /tools/backup/now                   a settings backup (202)
#   POST /tools/backup/timer/<on|off>        the daily backup
#   POST /tools/backup/delete/<name>         deletes one backup
#   GET  /tools/backup/download/<name>       the backup itself (only as "system-trigger download",
#                                            wapa-box-download.socket, which may take longer)
#   GET  /tools/btrfs                        / and the media folder: btrfs or not, snapshots, scrub
#   POST /tools/btrfs/<root|media>/<snapshot|scrub>, /tools/btrfs/<root|media>/delete/<snapshot>
# Drives (drives.sh; see "Server tools: drives" below):
#   GET  /tools/drives                       the disks, and wapa-box's drives under /srv/disks
#   POST /tools/drives/scan                  looks for drives attached since boot
#   POST /tools/drives/setup/<disk>/<key>/<name>/<ext4|btrfs>/<media|move>   erases and sets up (202)
#   POST /tools/drives/adopt/<partition>/<key>/<name>/<media|move>           uses it as it is (202)
#   POST /tools/drives/remove/<name>         stops using a drive (202)
#   POST /tools/drives/free-old/<name>       deletes the old copies a move left behind (202)
# Bluetooth (bluetooth.sh; see "Server tools: Bluetooth" below):
#   GET  /tools/bluetooth                    installed, the adapter, the devices
#   POST /tools/bluetooth/power/<on|off>     switches the adapter on or off
#   POST /tools/bluetooth/setup              installs BlueZ if needed and starts it (202)
#   POST /tools/bluetooth/scan               looks for devices nearby (202)
#   POST /tools/bluetooth/<pair|connect|disconnect|forget>/<AA-BB-CC-DD-EE-FF>   (202)
# Wi-Fi (wifi.sh, the Network tab; a network's name travels hex-encoded):
#   GET  /tools/wifi                         wired or not, the Wi-Fi now, saved networks, networks in range
#   POST /tools/wifi/scan                    looks again
#   POST /tools/wifi/join/<hex>              joins it; the body is its password (none for an open one)
#   POST /tools/wifi/forget/<hex>            forgets a saved network
# Minecraft (minecraft.sh, only with install.sh --with-minecraft; see "Server tools: Minecraft"):
#   GET  /tools/mc                           the server: installed or not, running, players, TPS
#   GET  /tools/mc/<log|players|props|backups|update-check>
#   POST /tools/mc/<start|stop|restart>, /tools/mc/outside/<on|off>   friends from outside or not
#   POST /tools/mc/<whitelist-add|whitelist-remove|op|deop|kick>/<player>
#   POST /tools/mc/cmd                       one console command; the body is the command
#   POST /tools/mc/props                     new settings; the body is JSON
#   POST /tools/mc/backup, /tools/mc/update  a world backup; a newer Paper build (202)
#   POST /tools/mc/backup-delete/<name>
# The VPN for downloads (vpn.py; see "Server tools: VPN" below):
#   GET  /tools/vpn                on or off, set up or not, the config's server, and its status
#   POST /tools/vpn/config         a WireGuard config from Proton (the body): checked, saved root-only
#   POST /tools/vpn/on             install.sh --with-vpn (202)
#   POST /tools/vpn/off            install.sh --without-vpn; the config stays (202)
#   POST /tools/vpn/remove         off, and the config deleted (202 when it was on)
# install.sh installs this as /usr/lib/wapa-box/system-trigger, started by wapa-box-trigger.socket
# with the connection as its input and output. Only nginx can open the socket, and nginx only
# passes on Jellyfin admins' requests. Nothing from the request is used but its first line, and
# for the server tools the admin nginx names in X-Wapa-User-Id and X-Wapa-User (and the body of
# the few requests that have one: a share user's password, a Minecraft command or settings, a WireGuard config).
set -u

MODULES=${WAPA_MODULES:-/usr/lib/modules}
STATE=${WAPA_STATE:-/var/lib/wapa-box}
CONF=${WAPA_CONF:-/etc/wapa-box.conf}
UPDATE=wapa-box-system-update.service
WAPA_UPDATE=wapa-box-wapa-update.service
REPAIR=wapa-box-repair.service
REPAIR_RUN=${WAPA_REPAIR_RUN:-/run/wapa-box-repair}
LOCK=${WAPA_LOCK:-/run/wapa-box-update.lock}
JF_KEY=${WAPA_JF_KEY:-/etc/wapa-box-jellyfin.key}
SERVICES=(jellyfin nginx transmission transmission-daemon shoko-server jellyseerr seerr sshd avahi-daemon nvidia-persistenced wapa-box-minecraft)

answer() {   # status, JSON body
  local LC_ALL=C   # so the length counts bytes
  printf 'HTTP/1.0 %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nCache-Control: no-store\r\n\r\n%s' \
    "$1" "${#2}" "$2"
  exit 0
}
# An update from this page, a repair, or the automatic update while it updates (each holds the lock then).
# Whether a job (a oneshot service) is going. While one runs systemd calls it "activating", and
# "systemctl is-active" then fails, so that alone said a running repair had stopped.
going() {
  case $(systemctl is-active "$1" 2>/dev/null) in active|activating|reloading|deactivating) return 0 ;; esac
  return 1
}
running() {
  going "$UPDATE" || going "$WAPA_UPDATE" || going "$REPAIR" ||
    ! flock -n "$LOCK" true 2>/dev/null
}
# Arch removes the running kernel's modules when it installs a new kernel.
restart_needed() { [[ ! -d $MODULES/$(uname -r) ]]; }

# The server's health for the System page, read from the kernel and systemd; it changes nothing.
health() {
  local up l1 l5 l15 h n kind t
  read -r up _ < /proc/uptime
  read -r l1 l5 l15 _ < /proc/loadavg
  {
    jq -n --argjson up "${up%.*}" --argjson l1 "$l1" --argjson l5 "$l5" --argjson l15 "$l15" --argjson cpus "$(nproc)" \
      --arg name "$(uname -n)" --arg port "$(sed -n 's/^PORT=//p' "$CONF" 2>/dev/null | tail -n 1)" \
      --argjson mdns "$(systemctl is-active --quiet avahi-daemon.service && echo true || echo false)" \
      '{uptime: $up, load: [$l1, $l5, $l15], cpus: $cpus, name: $name, port: ($port | if . == "" then "8080" else . end), mdns: $mdns}'
    awk '/^MemTotal:/ { t = $2 } /^MemAvailable:/ { a = $2 } END { printf "{\"memory\": {\"total\": %d, \"available\": %d}}\n", t * 1024, a * 1024 }' /proc/meminfo
    # Temperatures from the kernel's hardware monitors: the CPU package, GPUs, and drives.
    for h in /sys/class/hwmon/hwmon*; do
      n=$(cat "$h/name" 2>/dev/null) || continue
      case $n in
        coretemp|k10temp|zenpower|cpu_thermal) kind=CPU ;;
        amdgpu|i915|xe|nouveau) kind=GPU ;;
        nvme|drivetemp) kind=Drive ;;
        *) continue ;;
      esac
      t=$(cat "$h/temp1_input" 2>/dev/null) || continue
      printf '%s\t%s\n' "$kind" "$((t / 1000))"
    done | jq -R -s '{temps: [split("\n")[] | select(length > 0) | split("\t") | {kind: .[0], c: (.[1] | tonumber)}]}'
    nvidia-smi --query-gpu=temperature.gpu --format=csv,noheader,nounits 2>/dev/null |
      jq -R -s '{nvtemps: [split("\n")[] | select(length > 0) | {kind: "GPU", c: tonumber}]}'
    df -B1 --output=target,size,avail -x tmpfs -x devtmpfs -x efivarfs -x overlay -x squashfs -x ramfs 2>/dev/null |
      awk 'NR > 1 && $1 !~ /^\/(boot|efi|run|snap)(\/|$)/ { print $1 "\t" $2 "\t" $3 }' |
      jq -R -s '{disks: [split("\n")[] | select(length > 0) | split("\t") | {mount: .[0], size: (.[1] | tonumber), avail: (.[2] | tonumber)}]}'
    ip -4 -o addr show scope global 2>/dev/null | awk '{ split($4, a, "/"); print a[1] }' |
      jq -R -s '{addresses: [split("\n")[] | select(length > 0)]}'
    systemctl show -p Id -p LoadState -p ActiveState "${SERVICES[@]/%/.service}" 2>/dev/null |
      jq -R -s '{services: [split("\n\n")[] | [split("\n")[] | select(length > 0) | capture("(?<k>[^=]+)=(?<v>.*)")] | from_entries
                 | select(.LoadState == "loaded") | {name: (.Id | rtrimstr(".service")), state: .ActiveState}]}'
    jq -c '{gpu: .}' "$STATE/gpu.json" 2>/dev/null || echo '{"gpu": null}'
    # The TV screen: set up, and showing wapa-box right now.
    if [[ -e /usr/lib/wapa-box/kiosk ]] && id -u wapa-tv >/dev/null 2>&1; then
      jq -n --argjson on "$(pgrep -u wapa-tv -x cage >/dev/null && echo true || echo false)" '{kiosk: {running: $on}}'
    else
      echo '{"kiosk": null}'
    fi
  } | jq -c -s 'add | .temps += (.nvtemps // []) | del(.nvtemps)'
}

# ---------- Server tools: packages (Jellyfin admins with two-factor on, at home) ----------
# nginx passes /tools/... on only after the sign-in service said the request is an admin's with
# two-factor on (auth/wapa-auth.py, /auth/admin-tools), and only from home; it names the admin in
# X-Wapa-User-Id and X-Wapa-User. Only fixed actions exist. Each name from the request must match
# a strict pattern, and goes to pacman as one argument after --, never through a shell.
# Long actions (install, remove, orphans, cache) run in the background as wapa-box-admin-job, one
# at a time (ADMIN_LOCK), with their output in admin-job.log and progress in admin-job.json.
# Every action goes in admin-tools.log: when, who, what, and how it went.
TOOLS_LOG=${WAPA_TOOLS_LOG:-/var/log/wapa-box/admin-tools.log}
TOOLS_LOG_MAX=${WAPA_TOOLS_LOG_MAX:-262144}   # bytes; past that, the oldest lines go
ADMIN_LOCK=${WAPA_ADMIN_LOCK:-/run/wapa-box-admin.lock}
JOB=$STATE/admin-job.json
JOB_LOG=$STATE/admin-job.log
JOB_UNIT=wapa-box-admin-job
PACMAN_LOCK=${WAPA_PACMAN_LOCK:-/var/lib/pacman/db.lck}
PKG_CACHE=${WAPA_PKG_CACHE:-/var/cache/pacman/pkg}
SELF=$(readlink -f -- "${BASH_SOURCE[0]}")
PKG_RE='^[a-z0-9@_+][a-z0-9@._+-]{0,99}$'        # an Arch package name
TERM_RE='^[A-Za-z0-9][A-Za-z0-9@._+-]{0,63}$'    # a search: no spaces, never starts with -
USER_RE='^[A-Za-z0-9 ._@-]{1,64}$'
ID_RE='^[0-9a-f]{32}$'
JOB_RE='^[0-9]{10,}-[0-9]{1,12}$'
# Decision D4: Arch's official repositories only, never the AUR or another repository.
OFFICIAL_REPOS=(core extra multilib)
# What wapa-box and the server stand on: removing these is refused, whatever pacman would allow.
PROTECTED=(base base-devel filesystem glibc gcc-libs bash coreutils util-linux shadow sudo systemd systemd-libs
  systemd-sysvcompat dbus pacman pacman-contrib archlinux-keyring mkinitcpio grub efibootmgr openssh networkmanager
  iproute2 iputils dhcpcd iwd nftables avahi nss-mdns ca-certificates openssl curl git jq python fakeroot
  jellyfin-server jellyfin-web jellyfin-ffmpeg nginx nginx-mainline transmission-cli greetd cage chromium
  mediainfo rhash seerr jellyseerr mesa nodejs)
# pacman's field names and messages in English, so they can be read.
export LC_MESSAGES=C
unset LANGUAGE LC_ALL

protected() {
  local p
  case $1 in
    linux|linux-lts|linux-zen|linux-hardened|linux-rt|linux-rt-lts|linux-firmware*|*-ucode) return 0 ;;
    nvidia*|aspnet-runtime*|dotnet-runtime*|dotnet-host) return 0 ;;
  esac
  for p in "${PROTECTED[@]}"; do [[ $1 == "$p" ]] && return 0; done
  return 1
}
# A long server tool action is running (it holds the lock).
admin_busy() { [[ -e $ADMIN_LOCK ]] && ! flock -n "$ADMIN_LOCK" true 2>/dev/null; }
# Whether a package is in one of the official repositories (as pacman's own list says).
official() {
  local repo r
  repo=$(pacman -Si -- "$1" 2>/dev/null | sed -n 's/^Repository *: *//p' | head -n 1)
  for r in "${OFFICIAL_REPOS[@]}"; do [[ $repo == "$r" ]] && return 0; done
  return 1
}

# One line per action in admin-tools.log, tab-separated: time, admin, account id, action, target,
# result. Kept under TOOLS_LOG_MAX bytes: past that, the older half goes.
tools_log() {
  local line
  line=$(printf '%s\t%s\t%s\t%s\t%s\t%s' "$(date -Is)" "$1" "$2" "$3" "${4:--}" "$5" | tr -d '\r\n')
  mkdir -p -- "$(dirname -- "$TOOLS_LOG")" 2>/dev/null
  printf '%s\n' "$line" >> "$TOOLS_LOG" 2>/dev/null || return 0
  chmod 640 "$TOOLS_LOG" 2>/dev/null
  if (( $(stat -c %s "$TOOLS_LOG" 2>/dev/null || echo 0) > TOOLS_LOG_MAX )); then
    tail -c $((TOOLS_LOG_MAX / 2)) "$TOOLS_LOG" | tail -n +2 > "$TOOLS_LOG.new" && mv -f -- "$TOOLS_LOG.new" "$TOOLS_LOG"
  fi
}
# The job's progress file: state (queued, running, done, failed) and a few words.
job_write() {
  local finished=''
  if [[ $1 != queued && $1 != running ]]; then finished=$(date -Is); fi
  mkdir -p "$STATE"
  jq -n --arg id "$job_id" --arg action "$job_action" --arg target "$job_target" --arg by "$job_user" \
    --arg state "$1" --arg detail "${2:-}" --arg started "$job_started" --arg finished "$finished" \
    '{id: $id, action: $action, target: ($target | select(. != "") // null), by: $by, state: $state, detail: $detail,
      started: $started, finished: ($finished | select(. != "") // null)}' > "$JOB.new" &&
    chmod 644 "$JOB.new" && mv -f -- "$JOB.new" "$JOB"
}

# Runs one long action, as wapa-box-admin-job (start_job starts it through systemd-run):
#   system-trigger job <job id> <install|remove|remove-orphans|clean|backup|mc-backup|mc-update> <package, or -> <account id> <admin>
# Everything is checked again here.
tool_job() {
  job_id=${1:-} job_action=${2:-} job_target=${3:--} job_uid=${4:-} job_user=${5:-unknown}
  if [[ $job_target == - ]]; then job_target=''; fi
  [[ $job_user =~ $USER_RE ]] || job_user=unknown
  if [[ ! $job_id =~ $JOB_RE || ! $job_uid =~ $ID_RE ]]; then echo "Bad job." >&2; return 2; fi
  case $job_action in
    install|remove) [[ $job_target =~ $PKG_RE ]] || { echo "Bad package name." >&2; return 2; } ;;
    remove-orphans|clean|backup|mc-backup|mc-update|vpn-on|vpn-off|vpn-remove) job_target='' ;;
    drive-setup) [[ $job_target =~ $DRIVE_SETUP_RE ]] || { echo "Bad drive." >&2; return 2; } ;;
    drive-adopt) [[ $job_target =~ $DRIVE_ADOPT_RE ]] || { echo "Bad drive." >&2; return 2; } ;;
    drive-remove|drive-free-old) [[ $job_target =~ $DRIVE_NAME_RE ]] || { echo "Bad drive name." >&2; return 2; } ;;
    bt-setup|bt-scan) job_target='' ;;
    bt-pair|bt-connect|bt-disconnect|bt-forget) [[ $job_target =~ $BT_MAC_RE ]] || { echo "Bad Bluetooth address." >&2; return 2; } ;;
    *) echo "Unknown action." >&2; return 2 ;;
  esac
  # start_job holds the lock for a moment while it starts this.
  exec 8>"$ADMIN_LOCK"
  if ! flock -w 30 8; then echo "Another server tool action is running." >&2; return 1; fi
  if [[ $(jq -r '.id // empty' "$JOB" 2>/dev/null) != "$job_id" ]]; then echo "This job was replaced." >&2; return 1; fi
  job_started=$(jq -r '.started // empty' "$JOB" 2>/dev/null)
  [[ -n $job_started ]] || job_started=$(date -Is)
  : > "$JOB_LOG"
  chmod 644 "$JOB_LOG"
  exec >>"$JOB_LOG" 2>&1
  job_write running
  printf '==== %s  %s %s (by %s)\n' "$(date -Is)" "$job_action" "$job_target" "$job_user"
  local ok=false detail='' list=() p before after freed out
  local flags=(--noconfirm --noprogressbar --color never)
  if [[ $job_action != backup && $job_action != mc-* && $job_action != drive-* && ( $job_action != bt-* || $job_action == bt-setup ) && -e $PACMAN_LOCK ]]; then
    detail="Another program is installing packages (pacman's lock file $PACMAN_LOCK is there). Try again when it's done."
  else
    case $job_action in
      install)
        if ! official "$job_target"; then
          detail="$job_target isn't in Arch's official repositories."
        elif pacman -S --needed "${flags[@]}" -- "$job_target"; then
          ok=true detail="Installed $job_target"
        else
          detail="pacman stopped (see the output). If a download failed, the package list may be old: run all updates on the System page first."
        fi ;;
      remove)
        if protected "$job_target"; then
          detail="$job_target is needed by wapa-box or the server, so it can't be removed here."
        elif ! pacman -Q -- "$job_target" >/dev/null 2>&1; then
          detail="$job_target isn't installed."
        elif pacman -Rns "${flags[@]}" -- "$job_target"; then
          ok=true detail="Removed $job_target"
        else
          detail="pacman stopped (see the output). Something installed may still need it."
        fi ;;
      remove-orphans)
        while IFS= read -r p; do
          if [[ $p =~ $PKG_RE ]] && ! protected "$p"; then list+=("$p"); fi
        done < <(pacman -Qdtq 2>/dev/null)
        if (( ${#list[@]} == 0 )); then
          ok=true detail="No orphans to remove"
        elif pacman -Rns "${flags[@]}" -- "${list[@]}"; then
          ok=true detail="Removed ${#list[@]} orphan package$( (( ${#list[@]} == 1 )) || echo s)"
        else
          detail="pacman stopped (see the output)."
        fi ;;
      clean)
        before=$(du -sb -- "$PKG_CACHE" 2>/dev/null | cut -f1)
        if ! command -v paccache >/dev/null; then
          detail="paccache isn't installed (it comes with pacman-contrib)."
        elif paccache -r -k2 --nocolor; then
          after=$(du -sb -- "$PKG_CACHE" 2>/dev/null | cut -f1)
          freed=$(( ${before:-0} - ${after:-0} ))
          if (( freed < 0 )); then freed=0; fi
          ok=true detail="Freed $(numfmt --to=iec --suffix=B "$freed")"
        else
          detail="paccache stopped (see the output)."
        fi ;;
      backup)   # backup.sh; this job holds the lock already
        if detail=$(WAPA_LOCKED=1 "$BACKUP_BIN" run 2>&1); then ok=true; fi
        detail=${detail:-The backup stopped.}
        detail=${detail//$'\n'/ } ;;
      mc-backup|mc-update)   # minecraft.sh; its output goes in the job's log, its last line is the result
        if out=$(WAPA_LOCKED=1 "$MC_BIN" "${job_action#mc-}" 2>&1); then ok=true; fi
        printf '%s\n' "$out"
        detail=$(tail -n 1 <<<"$out")
        detail=${detail:-The Minecraft ${job_action#mc-} stopped.} ;;
      vpn-on|vpn-off|vpn-remove)   # install.sh, as the System page's updates run it
        vpn_job && ok=true ;;
      drive-*)   # drives.sh; its output goes in the job's log, its last line is the result
        local args=()
        IFS=: read -r -a args <<<"$job_target"
        if WAPA_LOCKED=1 WAPA_USER=$job_user WAPA_USER_ID=$job_uid "$DRIVES_BIN" "${job_action#drive-}" "${args[@]}" > "$JOB_LOG.drive" 2>&1; then ok=true; fi
        cat -- "$JOB_LOG.drive"
        detail=$(grep -v '^$' -- "$JOB_LOG.drive" | tail -n 1)
        rm -f -- "$JOB_LOG.drive"
        detail=${detail:-The drive action stopped.} ;;
      bt-*)   # bluetooth.sh; its output goes in the job's log, its last line is the result
        if out=$("$BT_BIN" "${job_action#bt-}" ${job_target:+"$job_target"} 2>&1); then ok=true; fi
        printf '%s
' "$out"
        detail=$(grep -v '^$' <<<"$out" | tail -n 1)
        detail=${detail:-The Bluetooth action stopped.} ;;
    esac
  fi
  printf '\n%s\n==== Finished at %s\n' "$detail" "$(date -Is)"
  if $ok; then
    job_write 'done' "$detail"
    tools_log "$job_user" "$job_uid" "$job_action" "$job_target" "ok: $detail"
    return 0
  fi
  job_write failed "$detail"
  tools_log "$job_user" "$job_uid" "$job_action" "$job_target" "failed: $detail"
  return 1
}
# ---------- Server tools: NAS (shares, settings backups, btrfs snapshots) ----------
# The work is in samba.sh and backup.sh (installed as /usr/lib/wapa-box/samba and backup); this
# checks each name, passes it as one argument, and logs the action. A share user's password is the
# request's body: it goes to samba.sh on its input, never on a command line, and never in a log.
SAMBA_BIN=${WAPA_SAMBA_BIN:-/usr/lib/wapa-box/samba}
BACKUP_BIN=${WAPA_BACKUP_BIN:-/usr/lib/wapa-box/backup}
SMB_USER_RE='^[a-z][a-z0-9_-]{1,31}$'
SHARE_RE='^(media|downloads|lib-[a-z0-9-]{1,40})$'
BACKUP_RE='^wapa-box-settings-[0-9]{8}-[0-9]{6}\.tar\.zst$'
SNAP_RE='^wapa-[0-9]{8}-[0-9]{6}$'
body_len=0
# Runs samba.sh or backup.sh; answers its error (the last line it printed) when it fails.
nas_do() {   # status on success, log action, log target, command...
  local ok=$1 action=$2 target=$3 out
  shift 3
  if out=$("$@" 2>&1); then
    tools_log "$tool_user" "$tool_uid" "$action" "$target" "ok${out:+: ${out//$'\n'/ }}"
    answer "$ok" "$(jq -nc --arg d "${out:-Done}" '{ok: true, detail: $d}')"
  fi
  out=$(tail -n 1 <<<"$out")
  tools_log "$tool_user" "$tool_uid" "$action" "$target" "failed: ${out:-?}"
  answer '409 Conflict' "$(jq -nc --arg e "${out:-That did not work.}" '{error: $e}')"
}
read_password() {   # into pw, counted in bytes
  local LC_ALL=C
  pw=''
  (( body_len > 0 )) && IFS= read -r -N "$body_len" -t 5 pw
  (( ${#pw} >= 8 && ${#pw} <= 128 )) && [[ $pw != *[[:cntrl:]]* ]]
}
nas_route() {
  local id what name pw fs
  if [[ $path =~ ^/tools/(shares|smb)(/|$) && ! -x $SAMBA_BIN ]]; then
    if [[ $path == /tools/shares ]]; then answer '200 OK' '{"installed":false,"shares":[],"users":[]}'; fi
    answer '409 Conflict' '{"error":"Samba is not set up. Run sudo ./install.sh --with-samba on the server."}'
  fi
  if [[ $method == GET && $path == /tools/shares ]]; then answer '200 OK' "$("$SAMBA_BIN" shares)"; fi
  if [[ $method == POST && $path =~ ^/tools/shares/([^/]+)/(on|off|ro|rw)$ ]]; then
    id=${BASH_REMATCH[1]} what=${BASH_REMATCH[2]}
    [[ $id =~ $SHARE_RE ]] || answer '400 Bad Request' '{"error":"That is not a share."}'
    nas_do '200 OK' "share-$what" "$id" "$SAMBA_BIN" set "$id" "$what"
  fi
  if [[ $method == POST && $path =~ ^/tools/smb/(user|passwd|remove)/([^/]+)$ ]]; then
    what=${BASH_REMATCH[1]} name=${BASH_REMATCH[2]}
    [[ $name =~ $SMB_USER_RE ]] || answer '400 Bad Request' '{"error":"Share user names are 2 to 32 lower-case letters, digits, - and _, starting with a letter."}'
    if [[ $what == remove ]]; then nas_do '200 OK' smb-remove "$name" "$SAMBA_BIN" userdel "$name"; fi
    # The password: the body, exactly as long as nginx said, one line of 8 to 128 characters.
    read_password || answer '400 Bad Request' '{"error":"The password must be 8 to 128 characters, with no line breaks."}'
    if [[ $what == user ]]; then nas_do '201 Created' smb-add "$name" "$SAMBA_BIN" useradd "$name" <<<"$pw"; fi
    nas_do '200 OK' smb-passwd "$name" "$SAMBA_BIN" passwd "$name" <<<"$pw"
  fi
  if [[ $method == GET && $path == /tools/backup ]]; then answer '200 OK' "$("$BACKUP_BIN" list)"; fi
  if [[ $method == POST && $path == /tools/backup/now ]]; then start_job backup; fi
  if [[ $method == POST && $path =~ ^/tools/backup/timer/(on|off)$ ]]; then
    if [[ ${BASH_REMATCH[1]} == on ]]; then nas_do '200 OK' backup-timer on systemctl enable --now wapa-box-backup.timer
    else nas_do '200 OK' backup-timer off systemctl disable --now wapa-box-backup.timer; fi
  fi
  if [[ $method == POST && $path =~ ^/tools/backup/delete/([^/]+)$ ]]; then
    name=${BASH_REMATCH[1]}
    [[ $name =~ $BACKUP_RE ]] || answer '400 Bad Request' '{"error":"That is not a backup."}'
    nas_do '200 OK' backup-delete "$name" "$BACKUP_BIN" delete "$name"
  fi
  if [[ $method == GET && $path == /tools/btrfs ]]; then answer '200 OK' "$("$BACKUP_BIN" btrfs)"; fi
  if [[ $method == POST && $path =~ ^/tools/btrfs/(root|media)/(snapshot|scrub|delete/([^/]+))$ ]]; then
    fs=${BASH_REMATCH[1]} what=${BASH_REMATCH[2]} name=${BASH_REMATCH[3]}
    if admin_busy; then answer '409 Conflict' '{"error":"Another server tool action is running. Wait for it to finish."}'; fi
    case $what in
      snapshot) nas_do '200 OK' btrfs-snapshot "$fs" "$BACKUP_BIN" snapshot "$fs" ;;
      scrub) nas_do '200 OK' btrfs-scrub "$fs" "$BACKUP_BIN" scrub "$fs" ;;
      *) [[ $name =~ $SNAP_RE ]] || answer '400 Bad Request' '{"error":"That is not one of wapa-box'"'"'s snapshots."}'
         nas_do '200 OK' btrfs-delete "$fs/$name" "$BACKUP_BIN" snapshot-delete "$fs" "$name" ;;
    esac
  fi
}
# ---------- Server tools: drives ----------
# The work is in drives.sh (installed as /usr/lib/wapa-box/drives). A disk comes with its key from
# the disk report, which drives.sh checks against the disk again. Erasing, moving and removing are
# long, so they're jobs; the job's target is the request's parts, joined with ":".
DRIVES_BIN=${WAPA_DRIVES_BIN:-/usr/lib/wapa-box/drives}
DRIVE_NAME_RE='^[a-z0-9][a-z0-9-]{0,23}$'
DRIVE_DISK='(sd[a-z]{1,2}|vd[a-z]{1,2}|xvd[a-z]{1,2}|nvme[0-9]{1,2}n[0-9]{1,2}|mmcblk[0-9]{1,2})'
DRIVE_PART='(sd[a-z]{1,2}[0-9]{0,3}|vd[a-z]{1,2}[0-9]{0,3}|xvd[a-z]{1,2}[0-9]{0,3}|nvme[0-9]{1,2}n[0-9]{1,2}(p[0-9]{1,3})?|mmcblk[0-9]{1,2}(p[0-9]{1,3})?)'
DRIVE_SETUP_RE="^$DRIVE_DISK:[0-9a-f]{12}:[a-z0-9][a-z0-9-]{0,23}:(ext4|btrfs):(media|move)\$"
DRIVE_ADOPT_RE="^$DRIVE_PART:[0-9a-f]{12}:[a-z0-9][a-z0-9-]{0,23}:(media|move)\$"
drives_route() {
  local out
  [[ $path == /tools/drives || $path == /tools/drives/* ]] || return 0
  if [[ ! -x $DRIVES_BIN ]]; then answer '409 Conflict' '{"error":"The Drives tool is not installed. Update wapa-box first."}'; fi
  if [[ $method == GET && $path == /tools/drives ]]; then answer '200 OK' "$("$DRIVES_BIN" list)"; fi
  if [[ $method == POST && $path == /tools/drives/scan ]]; then
    if out=$("$DRIVES_BIN" scan 2>/dev/null); then
      tools_log "$tool_user" "$tool_uid" drive-scan - ok
      answer '200 OK' "$out"
    fi
    answer '409 Conflict' '{"error":"Looking for drives did not work."}'
  fi
  [[ $method == POST ]] || answer '404 Not Found' '{"error":"Unknown request."}'
  if [[ $path =~ ^/tools/drives/setup/([^/]+)/([^/]+)/([^/]+)/([^/]+)/([^/]+)$ ]]; then
    out="${BASH_REMATCH[1]}:${BASH_REMATCH[2]}:${BASH_REMATCH[3]}:${BASH_REMATCH[4]}:${BASH_REMATCH[5]}"
    [[ $out =~ $DRIVE_SETUP_RE ]] || answer '400 Bad Request' '{"error":"That is not a disk, a drive name (lower-case letters, digits and -), ext4 or btrfs, and media or move."}'
    start_job drive-setup "$out"
  fi
  if [[ $path =~ ^/tools/drives/adopt/([^/]+)/([^/]+)/([^/]+)/([^/]+)$ ]]; then
    out="${BASH_REMATCH[1]}:${BASH_REMATCH[2]}:${BASH_REMATCH[3]}:${BASH_REMATCH[4]}"
    [[ $out =~ $DRIVE_ADOPT_RE ]] || answer '400 Bad Request' '{"error":"That is not a partition, a drive name (lower-case letters, digits and -), and media or move."}'
    start_job drive-adopt "$out"
  fi
  if [[ $path =~ ^/tools/drives/(remove|free-old)/([^/]+)$ ]]; then
    [[ ${BASH_REMATCH[2]} =~ $DRIVE_NAME_RE ]] || answer '400 Bad Request' '{"error":"That is not a drive name."}'
    start_job "drive-${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
  fi
  answer '404 Not Found' '{"error":"Unknown request."}'
}
# ---------- Server tools: Bluetooth ----------
# The work is in bluetooth.sh (installed as /usr/lib/wapa-box/bluetooth), on the server's own adapter:
# devices for the TV screen. Addresses travel with dashes; only that shape gets through.
BT_BIN=${WAPA_BT_BIN:-/usr/lib/wapa-box/bluetooth}
BT_MAC_RE='^([0-9A-F]{2}-){5}[0-9A-F]{2}$'
bt_route() {
  local out
  [[ $path == /tools/bluetooth || $path == /tools/bluetooth/* ]] || return 0
  if [[ ! -x $BT_BIN ]]; then answer '409 Conflict' '{"error":"The Bluetooth tool is not installed. Update wapa-box first."}'; fi
  if [[ $method == GET && $path == /tools/bluetooth ]]; then answer '200 OK' "$("$BT_BIN" status)"; fi
  [[ $method == POST ]] || answer '404 Not Found' '{"error":"Unknown request."}'
  if [[ $path =~ ^/tools/bluetooth/power/(on|off)$ ]]; then
    if out=$("$BT_BIN" power "${BASH_REMATCH[1]}" 2>/dev/null); then
      tools_log "$tool_user" "$tool_uid" bt-power "${BASH_REMATCH[1]}" ok
      answer '200 OK' "$out"
    fi
    answer '409 Conflict' '{"error":"The Bluetooth adapter did not switch."}'
  fi
  if [[ $path =~ ^/tools/bluetooth/(setup|scan)$ ]]; then start_job "bt-${BASH_REMATCH[1]}"; fi
  if [[ $path =~ ^/tools/bluetooth/(pair|connect|disconnect|forget)/([^/]+)$ ]]; then
    local act=${BASH_REMATCH[1]} mac=${BASH_REMATCH[2]}
    [[ $mac =~ $BT_MAC_RE ]] || answer '400 Bad Request' '{"error":"That is not a Bluetooth address."}'
    start_job "bt-$act" "$mac"
  fi
  answer '404 Not Found' '{"error":"Unknown request."}'
}
# ---------- Server tools: Wi-Fi ----------
# The work is in wifi.sh (installed as /usr/lib/wapa-box/wifi), through NetworkManager. Quick
# actions, answered at once (joining waits for the network, at most about a minute). A password is
# the body only: never in the address, a command line, or the log.
WIFI_BIN=${WAPA_WIFI_BIN:-/usr/lib/wapa-box/wifi}
WIFI_HEX_RE='^([0-9a-f]{2}){1,32}$'
wifi_route() {
  local out act hex pw=''
  [[ $path == /tools/wifi || $path == /tools/wifi/* ]] || return 0
  if [[ ! -x $WIFI_BIN ]]; then answer '409 Conflict' '{"error":"The Wi-Fi tool is not installed. Update wapa-box first."}'; fi
  if [[ $method == GET && $path == /tools/wifi ]]; then answer '200 OK' "$("$WIFI_BIN" status)"; fi
  [[ $method == POST ]] || answer '404 Not Found' '{"error":"Unknown request."}'
  if [[ $path == /tools/wifi/scan ]]; then
    if out=$("$WIFI_BIN" scan 2>/dev/null); then answer '200 OK' "$out"; fi
    answer '409 Conflict' '{"error":"Looking for networks did not work."}'
  fi
  if [[ $path =~ ^/tools/wifi/(join|forget)/([^/]+)$ ]]; then
    act=${BASH_REMATCH[1]} hex=${BASH_REMATCH[2]}
    [[ $hex =~ $WIFI_HEX_RE ]] || answer '400 Bad Request' '{"error":"That is not a network name."}'
    if [[ $act == forget ]]; then nas_do '200 OK' wifi-forget "$hex" "$WIFI_BIN" forget "$hex"; fi
    if (( body_len > 0 )); then
      read_password || answer '400 Bad Request' '{"error":"A Wi-Fi password is 8 to 63 characters."}'
      (( ${#pw} <= 63 )) || answer '400 Bad Request' '{"error":"A Wi-Fi password is 8 to 63 characters."}'
    fi
    nas_do '200 OK' wifi-join "$hex" "$WIFI_BIN" join "$hex" <<<"$pw"
  fi
  answer '404 Not Found' '{"error":"Unknown request."}'
}
# ---------- Server tools: Minecraft (install.sh --with-minecraft) ----------
# The work is in minecraft.sh (installed as /usr/lib/wapa-box/minecraft only with --with-minecraft;
# without it, GET /tools/mc says {"installed": false} and the page shows no Minecraft at all). Names
# are checked here and again there; a console command and new settings are the request's body, on
# minecraft.sh's input, never on a command line. Backups and updates are long, so they're jobs.
MC_BIN=${WAPA_MC_BIN:-/usr/lib/wapa-box/minecraft}
MC_NAME_RE='^[A-Za-z0-9_]{1,16}$'
MC_BACKUP_RE='^minecraft-world-[0-9]{8}-[0-9]{6}\.tar\.zst$'
read_body() {   # into body: exactly as long as nginx said, at most $1 bytes
  local LC_ALL=C
  body=''
  (( body_len > 0 && body_len <= $1 )) || return 1
  IFS= read -r -N "$body_len" -t 5 body
  (( ${#body} == body_len ))
}
mc_route() {
  local what name cmd out
  [[ $path == /tools/mc || $path == /tools/mc/* ]] || return 0
  if [[ ! -x $MC_BIN ]]; then
    if [[ $method == GET && $path == /tools/mc ]]; then answer '200 OK' '{"installed":false}'; fi
    answer '404 Not Found' '{"error":"The Minecraft server is not set up. Run sudo ./install.sh --with-minecraft on the server."}'
  fi
  if [[ $method == GET ]]; then
    case $path in
      /tools/mc) answer '200 OK' "$("$MC_BIN" status)" ;;
      /tools/mc/log) answer '200 OK' "$("$MC_BIN" log 300)" ;;
      /tools/mc/players) answer '200 OK' "$("$MC_BIN" players)" ;;
      /tools/mc/props)
        if out=$("$MC_BIN" props 2>/dev/null); then answer '200 OK' "$out"; fi
        answer '409 Conflict' '{"error":"The server'"'"'s settings (server.properties) could not be read."}' ;;
      /tools/mc/backups) answer '200 OK' "$("$MC_BIN" backups)" ;;
      /tools/mc/update-check)
        if out=$("$MC_BIN" update-check 2>&1); then answer '200 OK' "$out"; fi
        answer '502 Bad Gateway' "$(jq -nc --arg e "$(tail -n 1 <<<"$out")" '{error: $e}')" ;;
    esac
    answer '404 Not Found' '{"error":"Unknown request."}'
  fi
  [[ $method == POST ]] || answer '404 Not Found' '{"error":"Unknown request."}'
  case $path in
    /tools/mc/start|/tools/mc/stop|/tools/mc/restart)
      what=${path##*/}
      if admin_busy; then answer '409 Conflict' '{"error":"Another server tool action is running. Wait for it to finish."}'; fi
      nas_do '200 OK' "mc-$what" '' "$MC_BIN" "$what" ;;
    /tools/mc/backup) start_job mc-backup ;;
    /tools/mc/update) start_job mc-update ;;
    /tools/mc/outside/on|/tools/mc/outside/off) nas_do '200 OK' mc-outside "${path##*/}" "$MC_BIN" outside "${path##*/}" ;;
    /tools/mc/cmd)
      read_body 1024 || answer '400 Bad Request' '{"error":"Send one command of at most 256 characters."}'
      cmd=${body%$'\n'}
      cmd=${cmd#/}
      if [[ -z $cmd || ${#cmd} -gt 256 || $cmd == *[[:cntrl:]]* ]]; then answer '400 Bad Request' '{"error":"A command is one line of at most 256 characters."}'; fi
      nas_do '200 OK' mc-console "$cmd" "$MC_BIN" cmd <<<"$cmd" ;;
    /tools/mc/props)
      read_body 2048 || answer '400 Bad Request' '{"error":"Send the settings as JSON, at most 2 KB."}'
      jq -e 'type == "object"' >/dev/null 2>&1 <<<"$body" || answer '400 Bad Request' '{"error":"Send the settings as a JSON object."}'
      nas_do '200 OK' mc-settings "$(jq -r 'keys | join(",")' <<<"$body")" "$MC_BIN" set-props <<<"$body" ;;
  esac
  if [[ $path =~ ^/tools/mc/backup-delete/([^/]+)$ ]]; then
    name=${BASH_REMATCH[1]}
    [[ $name =~ $MC_BACKUP_RE ]] || answer '400 Bad Request' '{"error":"That is not a world backup."}'
    nas_do '200 OK' mc-backup-delete "$name" "$MC_BIN" backup-delete "$name"
  fi
  if [[ $path =~ ^/tools/mc/(whitelist-add|whitelist-remove|op|deop|kick)/([^/]+)$ ]]; then
    what=${BASH_REMATCH[1]} name=${BASH_REMATCH[2]}
    [[ $name =~ $MC_NAME_RE ]] || answer '400 Bad Request' '{"error":"Player names are 1 to 16 letters, digits, and _."}'
    nas_do '200 OK' "mc-$what" "$name" "$MC_BIN" "$what" "$name"
  fi
  answer '404 Not Found' '{"error":"Unknown request."}'
}

# A backup, sent as it is (system-trigger download, behind wapa-box-download.socket).
nas_download() {
  local name file size
  if [[ $method != GET || ! $path =~ ^/tools/backup/download/([^/]+)$ ]]; then answer '404 Not Found' '{"error":"Unknown request."}'; fi
  name=${BASH_REMATCH[1]}
  [[ $name =~ $BACKUP_RE ]] || answer '400 Bad Request' '{"error":"That is not a backup."}'
  file=$("$BACKUP_BIN" path "$name" 2>/dev/null) && [[ -f $file ]] || answer '404 Not Found' '{"error":"There is no backup by that name."}'
  size=$(stat -c %s -- "$file")
  tools_log "$tool_user" "$tool_uid" backup-download "$name" ok
  printf 'HTTP/1.0 200 OK\r\nContent-Type: application/zstd\r\nContent-Length: %d\r\nContent-Disposition: attachment; filename="%s"\r\nCache-Control: no-store\r\n\r\n' "$size" "$name"
  exec cat -- "$file"
}

# ---------- Server tools: the VPN for downloads (vpn.py, install.sh --with-vpn) ----------
# On and off go through install.sh, as the System page's updates run it, so the choice is saved as
# WITH_VPN in wapa-box.conf and later runs and updates keep it. A WireGuard config comes as the
# request's body (16 KB at most): vpn.py checks it and saves it root-only, and says only which
# server it's for. Nothing from it is logged or sent back.
SRC=${WAPA_SRC:-}
VPN_BIN=${WAPA_VPN_BIN:-/usr/lib/wapa-box/vpn}
VPN_DIR=${WAPA_VPN_DIR:-/etc/wapa-box/vpn}
UNITS=${WAPA_UNITS:-/etc/systemd/system}
saved() { sed -n "s/^$1=//p" "$CONF" 2>/dev/null | tail -n 1; }
vpn_on() { [[ $(saved WITH_VPN) == yes || -e $UNITS/wapa-box-vpn.service ]]; }
vpn_here() { [[ $(saved TR_URL) == http://127.0.0.1:9091 && -e $VPN_BIN ]]; }
src_ok() { [[ -n $SRC && -f $SRC/install.sh ]]; }
NO_SRC="The wapa-box folder isn't known here, so install.sh can't run. On the server, in the wapa-box folder: sudo ./setup.sh vpn"
# In tool_job: install.sh --with-vpn or --without-vpn, and for remove, the config deleted after.
vpn_job() {
  local flag=--with-vpn
  if [[ $job_action != vpn-on ]]; then flag=--without-vpn; fi
  if [[ $job_action == vpn-remove ]] && ! vpn_on; then
    if python3 -I "$VPN_BIN" forget; then detail="The WireGuard config is deleted."; return 0; fi
    detail="The WireGuard config couldn't be deleted."
    return 1
  fi
  if ! src_ok; then detail=$NO_SRC; return 1; fi
  printf 'install.sh %s\n' "$flag"
  if ! WAPA_WIZARD=1 WAPA_UNATTENDED=1 bash "$SRC/install.sh" "$flag"; then
    detail="install.sh stopped (see the output; its own log is /var/log/wapa-box/install.log)."
    if [[ $job_action == vpn-remove ]] && python3 -I "$VPN_BIN" forget; then detail+=" The WireGuard config is deleted."; fi
    return 1
  fi
  case $job_action in
    vpn-on) detail="The VPN for downloads is on: Transmission reaches peers through Proton VPN only." ;;
    vpn-off) detail="The VPN for downloads is off: downloads use the home connection directly. The config stays, to turn it on again." ;;
    vpn-remove)
      if ! python3 -I "$VPN_BIN" forget; then detail="The VPN for downloads is off, but its config couldn't be deleted."; return 1; fi
      detail="The VPN for downloads is off, and its WireGuard config is deleted." ;;
  esac
}
# GET /tools/vpn: what the box on the page shows. The config's facts come from vpn.py info (the
# server and its exit country; no key, no address), the status from the watcher's vpn.json.
vpn_now() {
  local on=false configured=false here=false wg=false src=false info='{}' status=null
  if vpn_on; then on=true; fi
  if vpn_here; then here=true; fi
  if command -v wg >/dev/null; then wg=true; fi
  if src_ok; then src=true; fi
  if [[ -s $VPN_DIR/proton.conf ]]; then
    configured=true
    info=$(python3 -I "$VPN_BIN" info 2>/dev/null) && jq -e 'type == "object"' >/dev/null 2>&1 <<<"$info" || info='{}'
  fi
  if $on; then status=$(jq -c 'select(type == "object")' "$STATE/vpn.json" 2>/dev/null) && [[ -n $status ]] || status=null; fi
  jq -nc --argjson here "$here" --argjson on "$on" --argjson configured "$configured" --argjson wg "$wg" --argjson src "$src" \
    --argjson config "$info" --argjson status "$status" \
    '{transmission: $here, on: $on, configured: $configured, wireguard: $wg, source: $src, config: $config, status: $status}'
}
vpn_route() {
  local out first server restarted=false
  if [[ $method == GET && $path == /tools/vpn ]]; then answer '200 OK' "$(vpn_now)"; fi
  if [[ $method != POST || ! $path =~ ^/tools/vpn/(config|on|off|remove)$ ]]; then return 0; fi
  if ! vpn_here; then
    answer '409 Conflict' '{"error":"The VPN for downloads is for a Transmission on this server (sudo ./install.sh --with-transmission)."}'
  fi
  case ${BASH_REMATCH[1]} in
    config)
      if running || admin_busy; then
        tools_log "$tool_user" "$tool_uid" vpn-config - "refused: busy"
        answer '409 Conflict' '{"error":"Another server tool action or an update is running. Wait for it to finish."}'
      fi
      if (( body_len < 1 || body_len > 16384 )); then
        tools_log "$tool_user" "$tool_uid" vpn-config - "refused: no file, or too big"
        answer '400 Bad Request' '{"error":"Pick the WireGuard config file from Proton: a small .conf text file."}'
      fi
      out=$(timeout 10 head -c "$body_len" | python3 -I "$VPN_BIN" save - --json 2>/dev/null)
      if [[ $(jq -r '.ok' <<<"$out" 2>/dev/null) != true ]]; then
        jq -e '.problems | type == "array"' >/dev/null 2>&1 <<<"$out" || out='{"problems":["It could not be read."]}'
        first=$(jq -r '.problems[0]' <<<"$out")
        tools_log "$tool_user" "$tool_uid" vpn-config - "refused: $first"
        answer '400 Bad Request' "$(jq -c '{error: "That WireGuard config can'"'"'t be used.", problems: .problems}' <<<"$out")"
      fi
      server=$(jq -r '.config.server // "-"' <<<"$out")
      # On already: the tunnel starts again with the new config (Transmission waits a moment).
      if systemctl is-active --quiet wapa-box-vpn.service && systemctl restart wapa-box-vpn.service; then restarted=true; fi
      tools_log "$tool_user" "$tool_uid" vpn-config "$server" "ok: saved$($restarted && echo ', and the tunnel started again with it')"
      answer '200 OK' "$(jq -c --argjson r "$restarted" '{ok: true, config: .config, restarted: $r}' <<<"$out")" ;;
    on)
      if [[ ! -s $VPN_DIR/proton.conf ]]; then answer '409 Conflict' '{"error":"There is no WireGuard config yet. Pick the file from Proton first."}'; fi
      if ! src_ok; then answer '409 Conflict' "$(jq -nc --arg e "$NO_SRC" '{error: $e}')"; fi
      start_job vpn-on ;;
    off)
      if ! vpn_on; then answer '409 Conflict' '{"error":"The VPN for downloads is off already."}'; fi
      if ! src_ok; then answer '409 Conflict' "$(jq -nc --arg e "$NO_SRC" '{error: $e}')"; fi
      start_job vpn-off ;;
    remove)
      if vpn_on; then
        if ! src_ok; then answer '409 Conflict' "$(jq -nc --arg e "$NO_SRC" '{error: $e}')"; fi
        start_job vpn-remove
      fi
      if python3 -I "$VPN_BIN" forget >/dev/null 2>&1; then
        tools_log "$tool_user" "$tool_uid" vpn-remove - "ok: the WireGuard config is deleted"
        answer '200 OK' '{"ok":true,"detail":"The WireGuard config is deleted."}'
      fi
      tools_log "$tool_user" "$tool_uid" vpn-remove - "failed: the config couldn't be deleted"
      answer '500 Internal Server Error' '{"error":"The WireGuard config could not be deleted."}' ;;
  esac
}

if [[ ${1:-} == job ]]; then shift; tool_job "$@"; exit; fi
download_mode=false
if [[ ${1:-} == download ]]; then download_mode=true; fi

# Starts a long action in the background, unless one is running already (or an update is).
start_job() {
  local action=$1 target=${2:-} queued now
  if running; then answer '409 Conflict' '{"error":"An update is running. Try again when it is done."}'; fi
  mkdir -p "$STATE"
  exec 8>"$ADMIN_LOCK"
  now=$(date +%s)
  # A job that runs holds the lock; one that was started a moment ago may not have it yet.
  if flock -n 8; then queued=$(jq -r 'select(.state == "queued") | .started' "$JOB" 2>/dev/null); else queued=busy; fi
  if [[ $queued == busy ]] || { [[ -n $queued ]] && (( now - $(date -d "$queued" +%s 2>/dev/null || echo 0) < 60 )); }; then
    tools_log "$tool_user" "$tool_uid" "$action" "$target" "refused: busy"
    answer '409 Conflict' '{"error":"Another server tool action is running. Wait for it to finish."}'
  fi
  job_id="$now-$RANDOM$RANDOM" job_action=$action job_target=$target job_user=$tool_user job_started=$(date -Is)
  job_write queued
  if systemd-run --quiet --no-block --collect --unit="$JOB_UNIT" --description="wapa-box server tools: $action" \
       --property=TimeoutStartSec=1h --setenv=WAPA_SRC="$SRC" -- "$SELF" job "$job_id" "$action" "${target:--}" "$tool_uid" "$tool_user"; then
    tools_log "$tool_user" "$tool_uid" "$action" "$target" started
    answer '202 Accepted' "$(jq -nc --arg id "$job_id" '{started: true, id: $id}')"
  fi
  job_write failed "The action didn't start."
  tools_log "$tool_user" "$tool_uid" "$action" "$target" "failed: didn't start"
  answer '500 Internal Server Error' '{"error":"The action did not start. Check: journalctl -u wapa-box-admin-job"}'
}

# Search results from pacman -Ss: [{repo, name, version, installed, description, official}], at most 150.
pkg_search() {
  pacman -Ss -- "$1" 2>/dev/null | awk '
    /^[^ ]/ { if (n != "") print r "\t" n "\t" v "\t" i "\t" d
              split($1, a, "/"); r = a[1]; n = a[2]; v = $2; i = ($0 ~ /\[installed/) ? 1 : 0; d = ""; next }
    /^ / { sub(/^ +/, ""); d = $0 }
    END { if (n != "") print r "\t" n "\t" v "\t" i "\t" d }' | head -n 150 |
    jq -R -s --arg repos "${OFFICIAL_REPOS[*]}" '($repos | split(" ")) as $off
      | {results: [split("\n")[] | select(length > 0) | split("\t")
        | {repo: .[0], name: .[1], version: .[2], installed: (.[3] == "1"), description: .[4], official: (.[0] as $r | $off | index($r) != null)}]}'
}
# pacman -Qi (or -Si) as {installed, protected, fields: [[name, value]]}; lines that continue a
# field join on to it.
pkg_info() {
  local out installed=true prot=false
  out=$(pacman -Qi -- "$1" 2>/dev/null) || { installed=false; out=$(pacman -Si -- "$1" 2>/dev/null) || return 1; }
  if protected "$1"; then prot=true; fi
  sed '/^$/q' <<<"$out" | awk '
    /^[A-Za-z][A-Za-z ]*[A-Za-z] *: / { if (k != "") print k "\t" v; k = $0; sub(/ *: .*/, "", k); v = $0; sub(/^[^:]*: /, "", v); next }
    /^ +[^ ]/ { sub(/^ +/, ""); v = v ", " $0 }
    END { if (k != "") print k "\t" v }' |
    jq -R -s --argjson inst "$installed" --argjson prot "$prot" '
      {installed: $inst, protected: $prot, fields: [split("\n")[] | select(length > 0) | split("\t") | [.[0], .[1]]]}'
}
pkg_installed() {
  local -A explicit=()
  local n v
  while IFS= read -r n; do explicit[$n]=1; done < <(pacman -Qeq 2>/dev/null)
  while read -r n v; do
    printf '%s\t%s\t%s\t%s\n' "$n" "$v" "${explicit[$n]:-0}" "$(protected "$n" && echo 1 || echo 0)"
  done < <(pacman -Q 2>/dev/null) |
    jq -R -s '{packages: [split("\n")[] | select(length > 0) | split("\t")
      | {name: .[0], version: .[1], explicit: (.[2] == "1"), protected: (.[3] == "1")}]}'
}
pkg_orphans() {
  pacman -Qdt 2>/dev/null | jq -R -s '{orphans: [split("\n")[] | select(length > 0) | split(" ") | {name: .[0], version: .[1]}]}'
}
# The running or last job, with the end of its output.
job_now() {
  local log=''
  if [[ -f $JOB_LOG ]]; then log=$(tail -n 400 -- "$JOB_LOG" | tail -c 60000); fi
  jq -c --arg log "$log" '. + {log: $log}' "$JOB" 2>/dev/null || jq -nc '{state: "none", log: ""}'
}
tools_log_now() {
  tail -n 200 -- "$TOOLS_LOG" 2>/dev/null | jq -R -s -c '{entries: [split("\n")[] | select(length > 0) | split("\t")
    | {at: .[0], by: .[1], action: .[3], target: (if .[4] == "-" then null else .[4] end), result: .[5]}] | reverse}'
}

tools_route() {
  local out term what name
  if [[ $method == GET && $path == /tools/job ]]; then answer '200 OK' "$(job_now)"; fi
  if [[ $method == GET && $path == /tools/log ]]; then answer '200 OK' "$(tools_log_now)"; fi
  if [[ $method == GET && $path == /tools/pkg/installed ]]; then answer '200 OK' "$(pkg_installed)"; fi
  if [[ $method == GET && $path == /tools/pkg/orphans ]]; then answer '200 OK' "$(pkg_orphans)"; fi
  if [[ $method == GET && $path =~ ^/tools/pkg/search/(.+)$ ]]; then
    term=${BASH_REMATCH[1]}
    if [[ ! $term =~ $TERM_RE ]]; then answer '400 Bad Request' '{"error":"Search with letters, digits, and . _ + @ - only."}'; fi
    tools_log "$tool_user" "$tool_uid" search "$term" ok
    answer '200 OK' "$(pkg_search "$term")"
  fi
  if [[ $path =~ ^/tools/pkg/(info|install|remove)/(.+)$ ]]; then
    what=${BASH_REMATCH[1]} name=${BASH_REMATCH[2]}
    if [[ ! $name =~ $PKG_RE ]]; then answer '400 Bad Request' '{"error":"That is not a package name."}'; fi
    if [[ $method == GET && $what == info ]]; then
      if out=$(pkg_info "$name"); then answer '200 OK' "$out"; fi
      answer '404 Not Found' '{"error":"There is no package by that name."}'
    fi
    if [[ $method == POST && $what == install ]]; then
      if ! official "$name"; then
        tools_log "$tool_user" "$tool_uid" install "$name" "refused: not in the official repositories"
        answer '404 Not Found' "$(jq -nc --arg n "$name" '{error: ($n + " is not in the official Arch repositories (core, extra, multilib). The AUR is not offered here.")}')"
      fi
      start_job install "$name"
    fi
    if [[ $method == POST && $what == remove ]]; then
      if protected "$name"; then
        tools_log "$tool_user" "$tool_uid" remove "$name" "refused: protected"
        answer '403 Forbidden' "$(jq -nc --arg n "$name" '{error: ($n + " is needed by wapa-box or the server, so it is not removed from here."), protected: true}')"
      fi
      if ! pacman -Q -- "$name" >/dev/null 2>&1; then answer '404 Not Found' '{"error":"That package is not installed."}'; fi
      start_job remove "$name"
    fi
  fi
  if [[ $method == POST && $path == /tools/pkg/remove-orphans ]]; then start_job remove-orphans; fi
  if [[ $method == POST && $path == /tools/pkg/clean ]]; then
    if ! command -v paccache >/dev/null; then
      answer '409 Conflict' '{"error":"paccache is not installed. Install pacman-contrib first."}'
    fi
    start_job clean
  fi
  vpn_route
  nas_route
  drives_route
  bt_route
  wifi_route
  mc_route
  answer '404 Not Found' '{"error":"Unknown request."}'
}

read -r -t 5 method path _ || answer '400 Bad Request' '{"error":"No request."}'
# The rest of the request head (nginx sends no body). Only the admin nginx names is kept, for
# the server tools: the sign-in service checked the account (see nginx.conf).
tool_user=unknown tool_uid='' body_len=0
while IFS= read -r -t 5 line && [[ -n ${line%$'\r'} ]]; do
  line=${line%$'\r'}
  value=${line#*:}
  value=${value# }
  case ${line,,} in
    x-wapa-user:*) if [[ $value =~ $USER_RE ]]; then tool_user=$value; fi ;;
    x-wapa-user-id:*) if [[ $value =~ $ID_RE ]]; then tool_uid=$value; fi ;;
    # A share user's password (nginx allows 1k there), a Minecraft command or settings (2k), or a
    # file manager upload's piece (9m).
    content-length:*) if [[ $value =~ ^[0-9]{1,9}$ ]]; then body_len=$((10#$value)); fi ;;
  esac
done
# The file manager (files.py) reads the rest itself: an upload's piece follows the head. A
# download link (/files-get/<ticket>) was given to an admin by /tools/files/ticket.
FILES=${WAPA_FILES:-/usr/lib/wapa-box/files}
if [[ $path =~ ^/files-get/[0-9a-f]{32}$ ]]; then exec python3 -I "$FILES" "$method" "$path" '' '' 0; fi
if [[ $path == /tools/* ]]; then
  if [[ -z $tool_uid ]]; then answer '403 Forbidden' '{"error":"The server tools are for admins with two-factor on."}'; fi
  if $download_mode; then nas_download; fi
  if [[ $path == /tools/files/* ]]; then exec python3 -I "$FILES" "$method" "$path" "$tool_uid" "$tool_user" "$body_len"; fi
  tools_route
fi
if $download_mode; then answer '404 Not Found' '{"error":"Unknown request."}'; fi

# Download permissions: {"default": level, "users": {account id: level}}, and Jellyseerr's:
# "seerr": {account id: none|requests|jobs}. access.sh enforces them.
PERMS=$STATE/permissions.json
perms_now() { jq -c '{default: (.default // "none"), users: (.users // {}), seerr: (.seerr // {})}' "$PERMS" 2>/dev/null || echo '{"default":"none","users":{},"seerr":{}}'; }
if [[ $method == GET && $path == /perms ]]; then answer '200 OK' "$(perms_now)"; fi
if [[ $method == POST && $path =~ ^/perms/seerr/([0-9a-f]{32})/(none|requests|jobs)$ ]]; then
  new=$(perms_now | jq -c --arg u "${BASH_REMATCH[1]}" --arg l "${BASH_REMATCH[2]}" '.seerr[$u] = $l')
  mkdir -p "$STATE"
  if [[ -n $new ]] && printf '%s\n' "$new" > "$PERMS.new" && chmod 644 "$PERMS.new" && mv -f -- "$PERMS.new" "$PERMS"; then
    answer '200 OK' "$new"
  fi
  answer '500 Internal Server Error' '{"error":"The permission could not be saved."}'
fi
if [[ $method == POST && $path =~ ^/perms/([0-9a-f]{32}|default)/(none|view|manage)$ ]]; then
  who=${BASH_REMATCH[1]} level=${BASH_REMATCH[2]}
  if [[ $who == default ]]; then new=$(perms_now | jq -c --arg l "$level" '.default = $l')
  else new=$(perms_now | jq -c --arg u "$who" --arg l "$level" '.users[$u] = $l'); fi
  mkdir -p "$STATE"
  if [[ -n $new ]] && printf '%s\n' "$new" > "$PERMS.new" && chmod 644 "$PERMS.new" && mv -f -- "$PERMS.new" "$PERMS"; then
    answer '200 OK' "$new"
  fi
  answer '500 Internal Server Error' '{"error":"The permission could not be saved."}'
fi

# Automatic wapa-box updates (autoupdate.sh): off, nightly at an hour, or as soon as found, and
# whether GitHub's tests must have passed first. Off until set.
AUTO=$STATE/auto-update.json
auto_now() {
  local key=false
  if [[ -s $JF_KEY ]]; then key=true; fi
  jq -c --argjson key "$key" '{mode: (.mode // "off"), hour: (.hour // 4), requireChecks: (.requireChecks != false), watchCheck: $key}' "$AUTO" 2>/dev/null ||
    jq -nc --argjson key "$key" '{mode: "off", hour: 4, requireChecks: true, watchCheck: $key}'
}
if [[ $method == GET && $path == /auto ]]; then answer '200 OK' "$(auto_now)"; fi
if [[ $method == POST && $path =~ ^/auto/(off|nightly|asap)/([0-9]|1[0-9]|2[0-3])/(checks|nochecks)$ ]]; then
  mode=${BASH_REMATCH[1]} hour=${BASH_REMATCH[2]} checks=true
  if [[ ${BASH_REMATCH[3]} == nochecks ]]; then checks=false; fi
  mkdir -p "$STATE"
  if jq -n --arg m "$mode" --argjson h "$hour" --argjson c "$checks" '{mode: $m, hour: $h, requireChecks: $c}' > "$AUTO.new" &&
     chmod 644 "$AUTO.new" && mv -f -- "$AUTO.new" "$AUTO"; then
    answer '200 OK' "$(auto_now)"
  fi
  answer '500 Internal Server Error' '{"error":"The setting could not be saved."}'
fi

# The Repair button (repair.sh): what it did, or is doing, and the end of its output. The output
# stays root-only on disk; nginx passes this on to Jellyfin admins at home only.
repair_now() {
  local log='' on=false
  if going "$REPAIR"; then on=true; fi
  if [[ -f $STATE/repair.log ]]; then log=$(tail -n 80 -- "$STATE/repair.log" | tail -c 20000); fi
  jq -c --arg log "$log" --argjson on "$on" '. + {running: $on, log: $log}' "$STATE/repair.json" 2>/dev/null ||
    jq -nc --argjson on "$on" '{state: "none", running: $on, log: ""}'
}
if [[ $method == GET && $path == /repair ]]; then answer '200 OK' "$(repair_now)"; fi
if [[ $method == POST && $path == /repair ]]; then
  if running; then answer '409 Conflict' '{"error":"An update or a repair is running. Try again when it is done."}'; fi
  if admin_busy; then answer '409 Conflict' '{"error":"A server tool action is running (Server tools). Try again when it is done."}'; fi
  rm -f -- "$REPAIR_RUN/login"
  if (( body_len > 0 )); then
    # A Jellyfin admin's name and password, for Jellyseerr's link: never in the address or a log.
    read_body 1024 || answer '400 Bad Request' '{"error":"Send the name and password as JSON, at most 1 KB."}'
    r_user=$(jq -r 'if type == "object" and (.user | type) == "string" then .user else empty end' 2>/dev/null <<<"$body")
    r_pw=$(jq -r 'if type == "object" and (.password | type) == "string" then .password else empty end' 2>/dev/null <<<"$body")
    if [[ ! $r_user =~ ^[A-Za-z0-9._@\ -]{1,64}$ ]]; then answer '400 Bad Request' '{"error":"That is not a Jellyfin account name."}'; fi
    if [[ -z $r_pw || ${#r_pw} -gt 128 || $r_pw == *[[:cntrl:]]* ]]; then answer '400 Bad Request' '{"error":"Type the password: at most 128 characters."}'; fi
    if ! (umask 077 && mkdir -p -- "$REPAIR_RUN" && chmod 700 -- "$REPAIR_RUN" && printf '%s\n%s\n' "$r_user" "$r_pw" > "$REPAIR_RUN/login"); then
      answer '500 Internal Server Error' '{"error":"The password could not be handed to the repair."}'
    fi
    r_pw=''
  fi
  if systemctl start --no-block "$REPAIR"; then answer '202 Accepted' '{"started":true}'; fi
  rm -f -- "$REPAIR_RUN/login"
  answer '500 Internal Server Error' '{"error":"The repair did not start. Check: journalctl -u wapa-box-repair"}'
fi

case "$method $path" in
  'GET /state')
    r=false n=false
    if running; then r=true; fi
    if restart_needed; then n=true; fi
    answer '200 OK' "{\"running\":$r,\"restartNeeded\":$n}" ;;
  'POST /update')
    if running; then answer '409 Conflict' '{"error":"An update is already running."}'; fi
    if admin_busy; then answer '409 Conflict' '{"error":"A server tool action is running (Server tools). Try again when it is done."}'; fi
    if systemctl start --no-block "$UPDATE"; then answer '202 Accepted' '{"started":true}'; fi
    answer '500 Internal Server Error' '{"error":"The update service did not start. Check: journalctl -u wapa-box-system-update"}' ;;
  'POST /update-wapa')
    if running; then answer '409 Conflict' '{"error":"An update is already running."}'; fi
    if admin_busy; then answer '409 Conflict' '{"error":"A server tool action is running (Server tools). Try again when it is done."}'; fi
    if systemctl start --no-block "$WAPA_UPDATE"; then answer '202 Accepted' '{"started":true}'; fi
    answer '500 Internal Server Error' '{"error":"The update service did not start. Check: journalctl -u wapa-box-wapa-update"}' ;;
  'GET /health')
    answer '200 OK' "$(health)" ;;
  'POST /gpu')
    if systemctl start --no-block wapa-box-gpu.service; then answer '202 Accepted' '{"started":true}'; fi
    answer '500 Internal Server Error' '{"error":"The graphics card test did not start. Check: journalctl -u wapa-box-gpu"}' ;;
  'POST /kiosk')
    if [[ ! -e /usr/lib/wapa-box/kiosk ]] || ! id -u wapa-tv >/dev/null 2>&1; then
      answer '409 Conflict' '{"error":"There is no TV screen set up. sudo ./install.sh --with-kiosk adds one."}'
    fi
    # Closing the browser starts it again (kiosk.sh). If the TV screen had stopped, greetd starts it.
    if pgrep -u wapa-tv -x cage >/dev/null; then
      if pkill -o -u wapa-tv -x chromium; then answer '202 Accepted' '{"restarting":true}'; fi
    elif systemctl restart greetd.service; then
      answer '202 Accepted' '{"restarting":true}'
    fi
    answer '500 Internal Server Error' '{"error":"The TV screen did not restart. Its log is /var/lib/wapa-tv/kiosk.log"}' ;;
  'POST /check')
    if systemctl start --no-block wapa-box-updates.service; then answer '202 Accepted' '{"started":true}'; fi
    answer '500 Internal Server Error' '{"error":"The update check did not start. Check: journalctl -u wapa-box-updates"}' ;;
  'POST /restart')
    if running; then answer '409 Conflict' '{"error":"Wait for the update to finish."}'; fi
    if ! restart_needed; then answer '409 Conflict' '{"error":"Nothing needs a restart."}'; fi
    # In a few seconds, so this answer reaches the page before nginx stops.
    if systemd-run --quiet --on-active=5 --timer-property=AccuracySec=1s /usr/bin/systemctl reboot; then
      answer '202 Accepted' '{"restarting":true}'
    fi
    answer '500 Internal Server Error' '{"error":"The restart could not be scheduled."}' ;;
  *) answer '404 Not Found' '{"error":"Unknown request."}' ;;
esac
