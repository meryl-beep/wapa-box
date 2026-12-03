#!/usr/bin/env bash
# Drives for wapa-box: the server tools' Drives tab (admins with two-factor on, at home only; nginx
# and system-trigger.sh check that before anything here runs), and ./setup.sh drives.
#
#   drives list                                  the disks (from the disk report) and wapa-box's drives, as JSON
#   drives scan                                  looks for drives attached since boot, then list
#   drives setup <disk> <key> <name> <ext4|btrfs> <media|move>
#                                                erases the disk and sets it up as one of wapa-box's drives
#   drives adopt <partition> <key> <name> <media|move>
#                                                uses a drive's filesystem as it is, keeping its files
#   drives remove <name>                         stops using a drive (its files stay on it)
#   drives free-old <name>                       deletes the old copies a move left on the system disk
#   drives check                                 the 30-minute check (wapa-box-drivecheck.timer): a
#                                                waiting drive takes over when the media runs low
#
# A drive is mounted at /srv/disks/<name>, by its filesystem's UUID in /etc/fstab, with nofail so
# the server still starts when it's unplugged (a backup of fstab is kept first, and the new fstab
# must pass findmnt --verify). Jellyfin and the other services wait for it at boot. Its use:
#   media  More room for media: movies, shows and anime folders on it. The drive waits: nothing
#          saves to it, and its empty folders stay out of Jellyfin's libraries, until the media
#          (wherever new shows and movies go now) has under DRIVE_SPILL_GB GB (50) or
#          DRIVE_SPILL_PCT percent (5) free. Then, at the next check, it takes over: its folders
#          become Sonarr's and Radarr's root folders and Jellyseerr's folders for new requests, and
#          Sonarr moves the shows still airing onto it, so their next episodes have room. A folder
#          goes into its Jellyfin library once it has files (an anime one once Shoko has found
#          them): an empty folder in a library the Shoko plugin runs stops the plugin, and the
#          library empties. A drive used as it is goes into the libraries at once for the folders
#          that hold something.
#   move   Downloads and media move here: DOWNLOAD_DIR and /srv/media are copied onto it in one go
#          (rsync -aHAX, so hardlinks between them stay hardlinks), then bind-mounted back at the
#          same paths, so nothing else changes. The services stop while it copies. The old copies
#          stay on the system disk, renamed, until free-old.
# NTFS, exFAT and FAT drives keep no Linux permissions: they're used as they are for media only,
# with the media group able to write, and never for downloads.
#
# <key> is the disk's key in the disk report (diskhealth.sh: a hash of its serial number, or of its
# path when it has none). It's checked against the disk again here, so a page that's out of date
# can't point at another disk that took the same name. The system disk, a disk with anything
# mounted, and a disk fstab mentions are always refused.
#
# Every action is in the server tools' log. WAPA_LOCKED=1: the caller holds the server tools' lock
# already (system-trigger.sh's background job); otherwise a run takes it first.
#
# The WAPA_ variables point it elsewhere, for the tests:
#   WAPA_CONF WAPA_STATE WAPA_FSTAB WAPA_DISKS (the drives' folder) WAPA_MEDIA WAPA_SYSTEMD_ETC
#   WAPA_JF WAPA_JF_KEY WAPA_ARR_DIR (where sonarr/ and radarr/ keep config.xml) WAPA_SCSI (sysfs)
#   WAPA_TOOLS_LOG WAPA_ADMIN_LOCK WAPA_STAMP (the time in old copies' names)
#   WAPA_SEERR_SETTINGS (Jellyseerr's settings.json, for its key)
set -uo pipefail

CONF=${WAPA_CONF:-/etc/wapa-box.conf}
STATE=${WAPA_STATE:-/var/lib/wapa-box}
SETTINGS=$STATE/drives.json
REPORT=$STATE/disks.json
FSTAB=${WAPA_FSTAB:-/etc/fstab}
DISKS=${WAPA_DISKS:-/srv/disks}
MEDIA=${WAPA_MEDIA:-/srv/media}
SYSTEMD_ETC=${WAPA_SYSTEMD_ETC:-/etc/systemd}
JF=${WAPA_JF:-http://127.0.0.1:8096}
JF_KEY=${WAPA_JF_KEY:-/etc/wapa-box-jellyfin.key}
ARR_DIR=${WAPA_ARR_DIR:-/var/lib}
SCSI=${WAPA_SCSI:-/sys/class/scsi_host}
TOOLS_LOG=${WAPA_TOOLS_LOG:-/var/log/wapa-box/admin-tools.log}
ADMIN_LOCK=${WAPA_ADMIN_LOCK:-/run/wapa-box-admin.lock}
MARK='# wapa-box drive:'
# Names as the trigger and the page check them too.
NAME_RE='^[a-z0-9][a-z0-9-]{0,23}$'
DISK_RE='^(sd[a-z]{1,2}|vd[a-z]{1,2}|xvd[a-z]{1,2}|nvme[0-9]{1,2}n[0-9]{1,2}|mmcblk[0-9]{1,2})$'
PART_RE='^(sd[a-z]{1,2}[0-9]{0,3}|vd[a-z]{1,2}[0-9]{0,3}|xvd[a-z]{1,2}[0-9]{0,3}|nvme[0-9]{1,2}n[0-9]{1,2}(p[0-9]{1,3})?|mmcblk[0-9]{1,2}(p[0-9]{1,3})?)$'
KEY_RE='^[0-9a-f]{12}$'
LINUX_FS=(ext4 btrfs xfs)
WINDOWS_FS=(ntfs ntfs3 exfat vfat)
# wapa-box's services that use the media and download folders (the ones that exist here).
SERVICES=(jellyfin transmission transmission-daemon shoko-server jellyseerr seerr sonarr radarr prowlarr)

conf_get() { [[ -r $CONF ]] && sed -n "s/^$1=//p" "$CONF" | tail -n 1; }
die() { printf '%s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }
in_list() { local x=$1 y; shift; for y in "$@"; do [[ $x == "$y" ]] && return 0; done; return 1; }
# A tool from Arch's repositories, installed the first time it's needed (rsync for a move, mkfs.btrfs
# for a btrfs drive), so installs that never use them don't carry them.
need() {   # command, package
  command -v "$1" >/dev/null && return 0
  say "Installing $2 (needed for this)"
  pacman -S --needed --noconfirm --noprogressbar -- "$2" || { say "Couldn't install $2."; return 1; }
}

DOWNLOADS=$(conf_get DOWNLOAD_DIR)
DOWNLOADS=${DOWNLOADS:-/srv/downloads}
DOWNLOADS=${DOWNLOADS%/}
# When a waiting drive takes over: under this many GB, or this percent, free where media goes now.
SPILL_GB=$(conf_get DRIVE_SPILL_GB)
[[ $SPILL_GB =~ ^[0-9]{1,6}$ ]] || SPILL_GB=50
SPILL_PCT=$(conf_get DRIVE_SPILL_PCT)
[[ $SPILL_PCT =~ ^[0-9]{1,2}$ ]] || SPILL_PCT=5
SEERR=$(conf_get SEERR_URL)
SEERR=${SEERR:-http://127.0.0.1:5055}
SEERR=${SEERR%/}
read -r -a SEERR_SETTINGS <<<"${WAPA_SEERR_SETTINGS:-/var/lib/seerr/settings.json /var/lib/jellyseerr/settings.json}"
SHOKOFIN=5216ccbf-d24a-4eb3-8a7e-7da4230b7052

tools_log() {   # action, target, result
  local line
  line=$(printf '%s\t%s\t%s\t%s\t%s\t%s' "$(date -Is)" "${WAPA_USER:-setup.sh}" "${WAPA_USER_ID:--}" "$1" "${2:--}" "$3" | tr -d '\r\n')
  mkdir -p -- "$(dirname -- "$TOOLS_LOG")" 2>/dev/null
  printf '%s\n' "$line" >> "$TOOLS_LOG" 2>/dev/null || return 0
  chmod 640 "$TOOLS_LOG" 2>/dev/null
}
take_lock() {
  [[ ${WAPA_LOCKED:-} == 1 ]] && return 0
  exec 8>"$ADMIN_LOCK"
  flock -n 8 || die "Another server tool action is running. Wait for it to finish."
}

# ---------- What's there ----------

settings() { jq -c 'if type == "object" then . else {} end' "$SETTINGS" 2>/dev/null || echo '{}'; }
save_settings() {   # the new settings on standard input
  mkdir -p -- "$STATE"
  jq -c . > "$SETTINGS.new" && chmod 644 "$SETTINGS.new" && mv -f -- "$SETTINGS.new" "$SETTINGS"
}
set_drive() { settings | jq -c --arg n "$1" --argjson d "$2" '.[$n] = ((.[$n] // {}) + $d)' | save_settings; }
drive_get() { settings | jq -r --arg n "$1" --arg k "$2" '.[$n][$k] // empty | if type == "array" then .[] else . end'; }

# The same key diskhealth.sh gives a disk: its serial number, or its path, hashed.
disk_key() {
  local serial
  serial=$(lsblk -dno SERIAL -- "/dev/$1" 2>/dev/null | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')
  printf '%s' "${serial:-/dev/$1}" | sha256sum | cut -c1-12
}
# The disk a partition is on (itself, for a whole disk).
disk_of() {
  local parent
  parent=$(lsblk -dno PKNAME -- "/dev/$1" 2>/dev/null | head -n 1)
  printf '%s' "${parent:-$1}"
}
# Every way fstab might name the disk or its partitions: path, UUID, PARTUUID, LABEL.
names_of() {
  lsblk -rno PATH,UUID,PARTUUID,LABEL -- "/dev/$1" 2>/dev/null | while read -r p u pu l; do
    [[ -n $p ]] && printf '%s\n' "$p"
    [[ -n $u ]] && printf 'UUID=%s\n' "$u"
    [[ -n $pu ]] && printf 'PARTUUID=%s\n' "$pu"
    [[ -n $l ]] && printf 'LABEL=%s\n' "$l"
  done
}
in_fstab() {
  local n
  while IFS= read -r n; do
    awk -v n="$n" '!/^[[:space:]]*#/ && $1 == n { found = 1 } END { exit !found }' "$FSTAB" 2>/dev/null && return 0
  done < <(names_of "$1")
  return 1
}
# Refuses anything but a whole disk, with that key, that holds nothing in use.
check_disk() {   # disk, key
  local disk=$1 key=$2 mounts
  [[ $disk =~ $DISK_RE ]] || die "That isn't a disk."
  [[ $key =~ $KEY_RE ]] || die "That isn't a disk's key."
  [[ $(lsblk -dno TYPE -- "/dev/$disk" 2>/dev/null) == disk ]] || die "There's no disk $disk now. Look for drives again."
  [[ $(disk_key "$disk") == "$key" ]] || die "$disk isn't the disk the page showed (it may have been swapped). Look for drives again."
  mounts=$(lsblk -rno MOUNTPOINTS -- "/dev/$disk" 2>/dev/null | grep -v '^$' | paste -sd' ')
  [[ -z $mounts ]] || die "$disk is in use (mounted at $mounts), so it's left alone."
  ! in_fstab "$disk" || die "$disk is in /etc/fstab already, so it's left alone."
}
check_name() {   # name: free, and fit for a folder
  [[ $1 =~ $NAME_RE ]] || die "A drive's name is 1 to 24 lower-case letters, digits and -, starting with a letter or digit."
  [[ -z $(settings | jq -r --arg n "$1" '.[$n] // empty') ]] || die "There's a drive called $1 already."
  if [[ -e $DISKS/$1 ]] && [[ -n $(ls -A -- "$DISKS/$1" 2>/dev/null) ]]; then die "$DISKS/$1 is there already and isn't empty."; fi
  return 0
}

list() {
  local report
  report=$(jq -c 'if type == "object" then . else {} end' "$REPORT" 2>/dev/null) || report='{}'
  [[ -n $report ]] || report='{}'
  local used=() n m size free
  # Each drive's space, where it's mounted now.
  while IFS= read -r n; do
    m=$DISKS/$n
    if mountpoint -q -- "$m" 2>/dev/null; then
      read -r size free < <(df -B1 --output=size,avail -- "$m" 2>/dev/null | tail -n 1)
      used+=("$(jq -nc --arg n "$n" --argjson s "${size:-0}" --argjson f "${free:-0}" '{($n): {mounted: true, size: $s, free: $f}}')")
    else
      used+=("$(jq -nc --arg n "$n" '{($n): {mounted: false}}')")
    fi
  done < <(settings | jq -r 'keys[]')
  settings | jq -c --argjson report "$report" --argjson now "$(printf '%s\n' "${used[@]}" | jq -s 'add // {}')" \
    --arg disks "$DISKS" --arg dl "$DOWNLOADS" --arg media "$MEDIA" '
    {checked: ($report.checked // null), folder: $disks, downloads: $dl, media: $media,
     disks: [$report.disks[]? | {key, name, path, model, size, transport, state, partitions: (.partitions // [])}],
     drives: [to_entries[] | .value + {name: .key, mount: ($disks + "/" + .key)} + ($now[.key] // {mounted: false})]}'
}

# A SCSI rescan finds a virtual disk attached while the server runs (Hyper-V, VirtualBox); USB and
# NVMe drives show up by themselves. Then the disk report is made again.
scan() {
  local h
  for h in "$SCSI"/host*/scan; do [[ -w $h ]] && printf '%s\n' '- - -' > "$h" 2>/dev/null; done
  udevadm settle --timeout=10 2>/dev/null
  systemctl start wapa-box-diskhealth.service 2>/dev/null
  list
}

# ---------- fstab ----------

# Data drives in fstab, as setup.sh's Headless step finds them: everything but the system's own
# filesystems, swap and pseudo filesystems, and parts of the system disk.
data_mounts() {
  awk 'NR == FNR { if (!/^[[:space:]]*#/ && $2 == "/") root = $1; next }
       !/^[[:space:]]*#/ && NF >= 4 && $3 !~ /^(swap|tmpfs|proc|sysfs|devtmpfs|devpts|efivarfs|cgroup2?|overlay)$/ &&
       $2 !~ /^(\/|\/boot|\/boot\/.*|\/efi|\/usr|\/var|\/home|\/tmp|\/\.snapshots|none)$/ &&
       (root == "" || $1 != root) { print $2 }' "$FSTAB" "$FSTAB" 2>/dev/null
}
# Writes fstab from standard input after a backup, once findmnt agrees it's sound.
fstab_write() {
  local new=$FSTAB.wapa-box.new
  cat > "$new" || return 1
  if command -v findmnt >/dev/null && ! findmnt --verify --tab-file "$new" >/dev/null 2>&1; then
    findmnt --verify --tab-file "$new" 2>&1 | tail -n 5
    rm -f -- "$new"
    say "The changed fstab didn't check out, so it was left as it was."
    return 1
  fi
  cp -p -- "$FSTAB" "$FSTAB.wapa-box.bak" 2>/dev/null
  chmod 644 "$new" && mv -f -- "$new" "$FSTAB" && systemctl daemon-reload 2>/dev/null
  return 0
}
fstab_add() {   # name, then the fstab line's fields
  local name=$1
  shift
  { cat -- "$FSTAB"; printf '%s %s\n' "$MARK" "$name"; printf '%s\t' "${@:1:$#-1}"; printf '%s\n' "${!#}"; } | fstab_write
}
# Removes the lines a drive added (each follows its mark), and nothing else.
fstab_drop() {   # name
  awk -v mark="$MARK $1" '$0 == mark { skip = 1; next } skip { skip = 0; next } { print }' "$FSTAB" | fstab_write
}

# Jellyfin and the others wait for the data drives at boot, as setup.sh's Headless step sets up.
services_wait() {
  local list=() units svc dir
  mapfile -t list < <(data_mounts)
  units=$(for m in "${list[@]}"; do systemd-escape --path --suffix=mount "$m"; done | paste -sd' ')
  for svc in "${SERVICES[@]}"; do
    systemctl cat "$svc.service" >/dev/null 2>&1 || continue
    dir=$SYSTEMD_ETC/system/$svc.service.d
    if [[ -n $units ]]; then
      mkdir -p -- "$dir" && printf '[Unit]\nWants=%s\nAfter=%s\n' "$units" "$units" > "$dir/wapa-box-drives.conf"
    else
      rm -f -- "$dir/wapa-box-drives.conf"
    fi
  done
  systemctl daemon-reload 2>/dev/null
}

# ---------- Permissions ----------

# The drive's top folder: group media can write and new files stay in the group; Jellyfin reads.
# Only the top folder: a drive with files keeps its own owners inside.
top_access() {   # folder
  # The group install.sh makes for Transmission, Sonarr, Radarr and Samba; made here when none of
  # them is installed yet, so a drive set up now is ready for them.
  getent group media >/dev/null || groupadd --system media || return 1
  chgrp media -- "$1" && chmod 2775 -- "$1" &&
    setfacl -m u:jellyfin:rX -m d:u:jellyfin:rX -m g:media:rwX -m d:g:media:rwX -- "$1"
}
# Folders a drive adds (movies, shows, anime, downloads, media) get the same, but on a Windows
# filesystem, where the mount options already decide and chgrp would fail.
DRIVE_FS=
new_folder() {   # folder
  mkdir -p -- "$1" || return 1
  in_list "$DRIVE_FS" "${WINDOWS_FS[@]}" && return 0
  top_access "$1"
}

# ---------- Jellyfin, Sonarr and Radarr ----------

jf() {   # method, path, [JSON body]
  local key
  key=$(tr -d '[:space:]' < "$JF_KEY" 2>/dev/null)
  [[ $key =~ ^[0-9a-f]{32}$ ]] || return 1
  curl -fsS --max-time 30 -X "$1" -H "Authorization: MediaBrowser Client=\"wapa-box\", Token=\"$key\"" \
    -H 'Content-Type: application/json' ${3:+--data-binary "$3"} "$JF$2"
}
uri() { jq -rn --arg s "$1" '$s | @uri'; }
# Whether a folder holds any file (in it, or a few folders down).
has_files() { [[ -n $(find "$1" -mindepth 1 -maxdepth 4 -type f -print -quit 2>/dev/null) ]]; }

# Jellyfin's Shoko plugin: its settings, and Shoko's API with the address and key the plugin uses.
shoko_cfg() { jf GET "/Plugins/$SHOKOFIN/Configuration" 2>/dev/null; }
shoko() {   # method, path, [JSON body]
  local cfg url key
  cfg=$(shoko_cfg) || return 1
  url=$(jq -r '.Url // empty' <<<"$cfg" 2>/dev/null)
  key=$(jq -r '.ApiKey // empty' <<<"$cfg" 2>/dev/null)
  [[ -n $url && -n $key ]] || return 1
  curl -fsS --max-time 30 -X "$1" -H "apikey: $key" -H 'Content-Type: application/json' ${3:+--data-binary "$3"} "${url%/}$2"
}
# True once Shoko has found files in the folder. Until then Shoko is given it to watch (and to look
# up on AniDB), and it waits out of the library: the Shoko plugin can't place a folder Shoko knows
# nothing in.
shoko_ready() {   # folder
  local f=${1%/} folders n
  folders=$(shoko GET /api/v3/ManagedFolder || shoko GET /api/v3/ImportFolder) || return 1
  n=$(jq -r --arg p "$f" '[.[]? | select(((.Path // "") | rtrimstr("/")) == $p)][0]
    | if . == null then "none" else (.Size // .FileCount // 0) end' <<<"$folders" 2>/dev/null)
  if [[ $n == none ]]; then
    if shoko POST /api/v3/ManagedFolder "$(jq -nc --arg n "$(basename -- "$(dirname -- "$f")") anime" --arg p "$f" \
         '{Name: $n, Path: $p, WatchForNewFiles: true, DropFolderType: "None"}')" >/dev/null; then
      say "Shoko watches $f now; it joins the anime library once Shoko has found its files."
    else
      say "Shoko wouldn't watch $f, so it stays out of the anime library for now."
    fi
    return 1
  fi
  [[ $n =~ ^[1-9][0-9]*$ ]]
}
# Takes a folder out of the Shoko plugin's own list of a library's folders. Jellyfin forgets a
# folder by itself, but the plugin keeps it, and builds nothing while one of its folders is empty.
shokofin_forget() {   # folder
  local cfg
  cfg=$(shoko_cfg) || return 0
  jq -e --arg p "$1" '[.LibraryFolders[]?, .Libraries[]?.MediaFolders[]?] | any(.Path == $p)' <<<"$cfg" >/dev/null 2>&1 || return 0
  if jf POST "/Plugins/$SHOKOFIN/Configuration" "$(jq -c --arg p "$1" '
       (if (.LibraryFolders | type) == "array" then .LibraryFolders |= map(select(.Path != $p)) else . end)
       | (if (.Libraries | type) == "array" then .Libraries |= map(if (.MediaFolders | type) == "array"
           then .MediaFolders |= map(select(.Path != $p)) else . end) else . end)' <<<"$cfg")" >/dev/null; then
    say "Jellyfin's Shoko plugin no longer looks in $1"
  fi
}

# Puts the drive's folders that hold something into the Jellyfin library of their kind: movies,
# anime (a show library named for anime), shows. Empty ones wait (see the top of this file); each
# check tries again.
add_to_libraries() {   # drive, its folder
  local name=$1 top=$2 libs lib type folder added=()
  if id -u shoko >/dev/null 2>&1 && [[ -d $top/anime ]]; then setfacl -m u:shoko:rX -m d:u:shoko:rX -- "$top/anime"; fi
  if ! libs=$(jf GET /Library/VirtualFolders); then
    say "Jellyfin didn't answer (or wapa-box has no key for it), so the drive's folders join its libraries at a later check."
    return 0
  fi
  while IFS=$'\t' read -r lib type; do
    case $type in
      movies) folder=movies ;;
      tvshows) if [[ ${lib,,} == *anime* ]]; then folder=anime; else folder=shows; fi ;;
      *) continue ;;
    esac
    [[ -d $top/$folder ]] && has_files "$top/$folder" || continue
    settings | jq -e --arg n "$name" --arg l "$lib" --arg p "$top/$folder" \
      'any(.[$n].libraries[]?; .library == $l and .path == $p)' >/dev/null && continue
    if [[ $folder == anime ]] && shoko_cfg | jq -e '(.ApiKey // "") != ""' >/dev/null 2>&1; then
      shoko_ready "$top/$folder" || continue
    fi
    if jf POST "/Library/VirtualFolders/Paths?refreshLibrary=true" \
         "$(jq -nc --arg n "$lib" --arg p "$top/$folder" '{Name: $n, PathInfo: {Path: $p}}')" >/dev/null; then
      added+=("$(jq -nc --arg l "$lib" --arg p "$top/$folder" '{library: $l, path: $p}')")
      say "Added $top/$folder to Jellyfin's $lib library"
    else
      say "Jellyfin wouldn't add $top/$folder to $lib."
    fi
  done < <(jq -r '.[] | [.Name, (.CollectionType // "")] | @tsv' <<<"$libs")
  (( ${#added[@]} )) || return 0
  settings | jq -c --arg n "$name" --argjson add "$(printf '%s\n' "${added[@]}" | jq -sc .)" \
    '.[$n].libraries = ((.[$n].libraries // []) + $add)' | save_settings
}
unlist() {   # library, folder
  if jf DELETE "/Library/VirtualFolders/Paths?name=$(uri "$1")&path=$(uri "$2")&refreshLibrary=true" >/dev/null; then
    say "Took $2 out of Jellyfin's $1 library"
  else
    say "Jellyfin wouldn't take $2 out of $1; do that in Jellyfin."
  fi
  shokofin_forget "$2"
}
remove_from_libraries() {   # drive
  local lib p
  while IFS=$'\t' read -r lib p; do
    [[ -n $lib ]] && unlist "$lib" "$p"
  done < <(settings | jq -r --arg n "$1" '.[$n].libraries[]? | [.library, .path] | @tsv')
}
arr() {   # app (sonarr|radarr), method, path, [JSON body]
  local cfg key port base
  cfg=$ARR_DIR/$1/config.xml
  [[ -r $cfg ]] || return 1
  key=$(sed -n 's:.*<ApiKey>\([^<]*\)</ApiKey>.*:\1:p' "$cfg" | head -n 1)
  port=$(sed -n 's:.*<Port>\([0-9]*\)</Port>.*:\1:p' "$cfg" | head -n 1)
  base=$(sed -n 's:.*<UrlBase>\([^<]*\)</UrlBase>.*:\1:p' "$cfg" | head -n 1)
  [[ -n $key ]] || return 1
  if [[ -z $port ]]; then if [[ $1 == sonarr ]]; then port=8989; else port=7878; fi; fi
  curl -fsS --max-time 30 -X "$2" -H "X-Api-Key: $key" -H 'Content-Type: application/json' ${4:+--data-binary "$4"} \
    "http://127.0.0.1:$port${base%/}/api/v3$3"
}
add_arr_roots() {   # drive, its folder
  local name=$1 top=$2 app folder added=()
  for app in sonarr radarr; do
    [[ -r $ARR_DIR/$app/config.xml ]] || continue
    for folder in $(if [[ $app == sonarr ]]; then echo shows anime; else echo movies; fi); do
      [[ -d $top/$folder ]] || new_folder "$top/$folder" || continue
      if arr "$app" POST /rootfolder "$(jq -nc --arg p "$top/$folder" '{path: $p}')" >/dev/null; then
        added+=("$(jq -nc --arg a "$app" --arg p "$top/$folder" '{app: $a, path: $p}')")
        say "Added $top/$folder to ${app^}'s root folders"
      fi
    done
  done
  (( ${#added[@]} )) && set_drive "$name" "$(printf '%s\n' "${added[@]}" | jq -sc '{arr: .}')"
  return 0
}
remove_arr_roots() {   # drive
  local app p id
  while IFS=$'\t' read -r app p; do
    [[ -n $app ]] || continue
    id=$(arr "$app" GET /rootfolder | jq -r --arg p "$p" '.[] | select(.path == $p or .path == ($p + "/")) | .id' | head -n 1)
    [[ $id =~ ^[0-9]+$ ]] && arr "$app" DELETE "/rootfolder/$id" >/dev/null && say "Took $p out of ${app^}'s root folders"
  done < <(settings | jq -r --arg n "$1" '.[$n].arr[]? | [.app, .path] | @tsv')
}

# ---------- Taking over when the media runs low ----------

seerr() {   # method, path, [JSON body]
  local key='' f
  for f in "${SEERR_SETTINGS[@]}"; do
    key=$(jq -r '.main.apiKey // empty' "$f" 2>/dev/null) && [[ -n $key ]] && break
  done
  [[ -n $key ]] || return 1
  curl -fsS --max-time 30 -X "$1" -H "X-Api-Key: $key" -H 'Content-Type: application/json' ${3:+--data-binary "$3"} "$SEERR/api/v1$2"
}
# Jellyseerr's requests for new shows, anime and movies go to the drive's folders.
seerr_folders() {   # drive's folder
  local top=$1 app list s id body
  for app in sonarr radarr; do
    list=$(seerr GET "/settings/$app") || continue
    while IFS= read -r s; do
      id=$(jq -r '.id' <<<"$s")
      [[ $id =~ ^[0-9]+$ ]] || continue
      if [[ $app == sonarr ]]; then
        body=$(jq -c --arg s "$top/shows" --arg a "$top/anime" '.activeDirectory = $s | .activeAnimeDirectory = $a' <<<"$s")
      else
        body=$(jq -c --arg m "$top/movies" '.activeDirectory = $m' <<<"$s")
      fi
      if seerr PUT "/settings/$app/$id" "$body" >/dev/null; then
        say "Jellyseerr's requests through ${app^} are saved to $top now"
      else
        say "Jellyseerr didn't take $top for ${app^}; pick it in Jellyseerr under Settings → Services."
      fi
    done < <(jq -c '.[]? | select(.is4k != true)' <<<"$list")
  done
}
# Sonarr moves the shows still airing from the full media to the drive: their next episodes need
# the room. Ended shows stay where they are.
move_airing() {   # drive's folder, where media went until now
  local top=$1 full=${2%/} series kind ids
  series=$(arr sonarr GET /series) || return 0
  for kind in anime shows; do
    ids=$(jq -c --arg f "$full/" --arg k "$kind" '[.[]? | select(.status != "ended" and ((.path // "") | startswith($f))
      and ((.seriesType == "anime") == ($k == "anime"))) | .id]' <<<"$series" 2>/dev/null) || continue
    [[ $ids != '[]' ]] || continue
    if arr sonarr PUT /series/editor "$(jq -nc --argjson i "$ids" --arg r "$top/$kind" '{seriesIds: $i, rootFolderPath: $r, moveFiles: true}')" >/dev/null; then
      say "Sonarr is moving $(jq length <<<"$ids") airing $([[ $kind == anime ]] && echo anime || echo show)$( (( $(jq length <<<"$ids") == 1 )) || echo s) to $top/$kind"
    else
      say "Sonarr wouldn't move the airing $kind to $top/$kind."
    fi
  done
}
# Whether the filesystem a folder is on is low on room.
low_room() {   # folder
  local size free
  read -r size free < <(df -B1 --output=size,avail -- "$1" 2>/dev/null | tail -n 1)
  [[ $size =~ ^[0-9]+$ && $free =~ ^[0-9]+$ ]] || return 1
  (( free < SPILL_GB * 1000000000 || free * 100 < size * SPILL_PCT ))
}
# Where new shows and movies go now: the drive that took over last, or else the media folder.
current() {
  settings | jq -r --arg m "$MEDIA" --arg d "$DISKS" \
    '[to_entries[] | select(.value.active == true)] | sort_by(.value.since) | last | if . == null then $m else $d + "/" + .key end'
}
take_over() {   # drive, where media went until now
  local name=$1 full=$2 top=$DISKS/$1 f
  say "$full has under ${SPILL_GB} GB or ${SPILL_PCT}% free, so $name takes over"
  DRIVE_FS=$(drive_get "$name" fstype)
  for f in movies shows anime; do [[ -d $top/$f ]] || new_folder "$top/$f"; done
  add_arr_roots "$name" "$top"
  seerr_folders "$top"
  move_airing "$top" "$full"
  set_drive "$name" "$(jq -nc --arg t "$(date -Is)" --arg f "$full" '{standby: false, active: true, since: $t, from: $f}')"
  add_to_libraries "$name" "$top"
  tools_log takeover "$name" "from $full"
  systemctl start wapa-box-diskhealth.service 2>/dev/null
}
# A drive set up for media before drives waited: its empty folders come out of the libraries and
# the root folders (the ones with files stay), and it waits like a new one.
to_standby() {   # drive
  local name=$1 lib p app keep_libs='[]' keep_arr='[]' id
  while IFS=$'\t' read -r lib p; do
    [[ -n $lib ]] || continue
    if has_files "$p"; then
      keep_libs=$(jq -c --arg l "$lib" --arg p "$p" '. + [{library: $l, path: $p}]' <<<"$keep_libs")
    else
      unlist "$lib" "$p"
    fi
  done < <(settings | jq -r --arg n "$name" '.[$n].libraries[]? | [.library, .path] | @tsv')
  while IFS=$'\t' read -r app p; do
    [[ -n $app ]] || continue
    id=$(arr "$app" GET /rootfolder | jq -r --arg p "$p" '.[] | select(.path == $p or .path == ($p + "/")) | .id' | head -n 1)
    if ! has_files "$p" && [[ $id =~ ^[0-9]+$ ]] && arr "$app" DELETE "/rootfolder/$id" >/dev/null; then
      say "Took $p out of ${app^}'s root folders"
    else
      keep_arr=$(jq -c --arg a "$app" --arg p "$p" '. + [{app: $a, path: $p}]' <<<"$keep_arr")
    fi
  done < <(settings | jq -r --arg n "$name" '.[$n].arr[]? | [.app, .path] | @tsv')
  settings | jq -c --arg n "$name" --argjson l "$keep_libs" --argjson a "$keep_arr" \
    '.[$n] += {libraries: $l, arr: $a, standby: true}' | save_settings
  say "$name waits now, and takes over when the media runs low"
}
# The 30-minute check: older drives wait, folders that got files join their libraries, and when
# the media runs low, the first waiting drive with room takes over.
check() {
  exec 8>"$ADMIN_LOCK"
  flock -n 8 || { say "A server tool action is running; the drives are checked next time."; return 0; }
  local name now
  while IFS= read -r name; do
    mountpoint -q -- "$DISKS/$name" 2>/dev/null || continue
    if [[ -z $(settings | jq -r --arg n "$name" '.[$n] | (.standby // .active // empty) | tostring') ]]; then to_standby "$name"; fi
    add_to_libraries "$name" "$DISKS/$name"
  done < <(settings | jq -r 'to_entries[] | select(.value.use == "media") | .key')
  now=$(current)
  low_room "$now" || return 0
  while IFS= read -r name; do
    mountpoint -q -- "$DISKS/$name" 2>/dev/null || continue
    low_room "$DISKS/$name" && continue
    take_over "$name" "$now"
    return 0
  done < <(settings | jq -r 'to_entries[] | select(.value.use == "media" and .value.standby == true) | .key' | sort)
  say "$now is low on room, and no drive is waiting to take over."
}

# ---------- Mounting ----------

mount_drive() {   # name, device, filesystem
  local name=$1 dev=$2 fs=$3 uuid opts pass=2 type=$3
  uuid=$(blkid -s UUID -o value -- "$dev" 2>/dev/null)
  [[ -n $uuid ]] || { say "$dev has no filesystem UUID, so it can't be mounted by it."; return 1; }
  opts=defaults,noatime,nofail,x-systemd.device-timeout=10s
  case $fs in
    btrfs) pass=0 opts=$opts,compress=zstd:1 ;;
    xfs) pass=0 ;;
    ntfs|ntfs3) type=ntfs3 pass=0 ;;
    exfat|vfat) pass=0 ;;
  esac
  if in_list "$fs" "${WINDOWS_FS[@]}"; then
    # No Linux permissions on these: Jellyfin owns everything, the media group writes, others read.
    getent group media >/dev/null || groupadd --system media
    opts=$opts,uid=$(id -u jellyfin 2>/dev/null || echo 0),gid=$(getent group media | cut -d: -f3 | grep . || echo 0),umask=002
  fi
  mkdir -p -- "$DISKS/$name" || return 1
  fstab_add "$name" "UUID=$uuid" "$DISKS/$name" "$type" "$opts" 0 "$pass" || return 1
  if ! mount -- "$DISKS/$name"; then
    say "$dev wouldn't mount at $DISKS/$name."
    fstab_drop "$name" >/dev/null
    return 1
  fi
  set_drive "$name" "$(jq -nc --arg u "$uuid" --arg f "$fs" '{uuid: $u, fstype: $f}')"
}

# ---------- Moving downloads and media ----------

our_services() {
  local s
  for s in "${SERVICES[@]}"; do systemctl is-active --quiet "$s.service" 2>/dev/null && printf '%s\n' "$s"; done
}
bytes_of() { du -sb -- "$@" 2>/dev/null | awk '{ n += $1 } END { print n + 0 }'; }

move_here() {   # name
  local name=$1 top=$DISKS/$1 stamp src dest base need free stopped=() done_src=() s ok=true
  stamp=${WAPA_STAMP:-$(date +%Y%m%d-%H%M%S)}
  for src in "$DOWNLOADS" "$MEDIA"; do
    if mountpoint -q -- "$src" 2>/dev/null; then say "$src is a drive of its own already, so nothing was moved."; return 1; fi
  done
  [[ $(basename -- "$DOWNLOADS") != "$(basename -- "$MEDIA")" ]] ||
    { say "The download and media folders have the same name ($(basename -- "$MEDIA")), so they can't sit side by side on the drive."; return 1; }
  need rsync rsync || return 1
  need=$(bytes_of "$DOWNLOADS" "$MEDIA")
  free=$(df -B1 --output=avail -- "$top" 2>/dev/null | tail -n 1 | tr -d ' ')
  if (( ${free:-0} < need + need / 10 )); then
    say "The drive has $(numfmt --to=iec "${free:-0}")B free, and downloads and media need $(numfmt --to=iec "$need")B (and some room to spare)."
    return 1
  fi
  say "Stopping the services while the files are copied"
  mapfile -t stopped < <(our_services)
  (( ${#stopped[@]} )) && systemctl stop "${stopped[@]/%/.service}"
  say "Copying $(numfmt --to=iec "$need")B: $DOWNLOADS and $MEDIA to $top"
  # One rsync for both, so a file hardlinked from downloads into media stays one file.
  if ! rsync -aHAX --info=progress2 --no-inc-recursive -- "$DOWNLOADS" "$MEDIA" "$top/"; then
    say "The copy stopped, so nothing was moved. What was copied is on the drive; the originals are untouched."
    ok=false
  fi
  if $ok; then
    for src in "$DOWNLOADS" "$MEDIA"; do
      base=$(basename -- "$src")
      dest=$top/$base
      # The original stays, renamed; an empty folder with its owner and permissions takes its place,
      # and the copy on the drive is mounted over it.
      if mv -- "$src" "$src.wapa-old-$stamp" && mkdir -- "$src" && chown --reference="$src.wapa-old-$stamp" -- "$src" &&
         chmod --reference="$src.wapa-old-$stamp" -- "$src" &&
         { getfacl -p -- "$src.wapa-old-$stamp" 2>/dev/null | setfacl --set-file=- -- "$src" 2>/dev/null; true; } &&
         fstab_add "$name" "$dest" "$src" none "bind,nofail,x-systemd.requires-mounts-for=$top" 0 0 && mount -- "$src"; then
        done_src+=("$src")
        say "$src is on the drive now"
      else
        say "Couldn't put $src on the drive, so everything goes back as it was."
        ok=false
        break
      fi
    done
  fi
  if ! $ok; then
    for src in "$DOWNLOADS" "$MEDIA"; do
      mountpoint -q -- "$src" 2>/dev/null && umount -- "$src"
      if [[ -d $src.wapa-old-$stamp ]]; then rmdir -- "$src" 2>/dev/null; mv -- "$src.wapa-old-$stamp" "$src"; fi
    done
    fstab_drop "$name" >/dev/null
    mount_drive_line "$name"
  fi
  (( ${#stopped[@]} )) && systemctl start "${stopped[@]/%/.service}"
  for s in "${stopped[@]}"; do
    systemctl is-active --quiet "$s.service" || say "$s didn't start again: journalctl -u $s"
  done
  $ok || return 1
  set_drive "$name" "$(printf '%s\n' "${done_src[@]}" | jq -R . | jq -sc --arg st "$stamp" '{moved: ., old: map(. + ".wapa-old-" + $st)}')"
  say "The old copies are on the system disk as *.wapa-old-$stamp until you free them on the Drives tab."
}
# After a failed move, the drive's own fstab line goes back (fstab_drop took all of its lines).
mount_drive_line() {   # name
  local uuid fs
  uuid=$(drive_get "$1" uuid) fs=$(drive_get "$1" fstype)
  [[ -n $uuid ]] || return 0
  local type=$fs pass=2 opts=defaults,noatime,nofail,x-systemd.device-timeout=10s
  case $fs in btrfs) pass=0 opts=$opts,compress=zstd:1 ;; xfs) pass=0 ;; esac
  fstab_add "$1" "UUID=$uuid" "$DISKS/$1" "$type" "$opts" 0 "$pass" >/dev/null
}

# ---------- Actions ----------

use_drive() {   # name, use, filesystem
  DRIVE_FS=$3
  case $2 in
    media)
      local f
      for f in movies shows anime; do new_folder "$DISKS/$1/$f" || say "Couldn't make $DISKS/$1/$f."; done
      set_drive "$1" '{"standby": true}'
      # A drive with films or shows on it already: those folders go into the libraries now.
      add_to_libraries "$1" "$DISKS/$1"
      say "$DISKS/$1 waits until $(current) runs low on room (under ${SPILL_GB} GB or ${SPILL_PCT}% free), then new shows and movies go to it by themselves" ;;
    move)
      in_list "$3" "${LINUX_FS[@]}" || { say "Downloads need a drive that keeps Linux permissions (ext4, btrfs, xfs)."; return 1; }
      move_here "$1" || return 1 ;;
  esac
  set_drive "$1" "$(jq -nc --arg u "$2" '{use: $u}')"
}

setup() {   # disk, key, name, filesystem, use
  local disk=$1 key=$2 name=$3 fs=$4 use=$5 part
  check_disk "$disk" "$key"
  check_name "$name"
  in_list "$fs" ext4 btrfs || die "Set up a drive as ext4 or btrfs."
  in_list "$use" media move || die "A drive is for media, or for downloads and media."
  take_lock
  if [[ $fs == btrfs ]]; then need mkfs.btrfs btrfs-progs || die "A btrfs drive needs btrfs-progs."; fi
  say "Erasing $disk ($(lsblk -dno SIZE,MODEL -- "/dev/$disk" | xargs))"
  local p
  for p in $(lsblk -rno PATH -- "/dev/$disk" | tac); do wipefs -a -q -- "$p" || die "Couldn't erase $p."; done
  printf 'label: gpt\n,,L\n' | sfdisk --quiet --wipe always -- "/dev/$disk" || die "Couldn't partition $disk."
  partx -u -- "/dev/$disk" 2>/dev/null
  udevadm settle --timeout=10 2>/dev/null
  part=$(lsblk -rno PATH,TYPE -- "/dev/$disk" | awk '$2 == "part" { print $1; exit }')
  [[ -n $part ]] || die "The new partition on $disk didn't show up."
  say "Making a $fs filesystem on $part"
  case $fs in
    ext4) mkfs.ext4 -q -F -m 1 -L "$name" -- "$part" ;;
    btrfs) mkfs.btrfs -q -f -L "$name" -- "$part" ;;
  esac || die "Couldn't make the filesystem on $part."
  mount_drive "$name" "$part" "$fs" || die "The drive was formatted but couldn't be mounted."
  top_access "$DISKS/$name" || say "Couldn't set the permissions on $DISKS/$name."
  set_drive "$name" "$(jq -nc --arg d "$disk" --arg k "$key" '{disk: $d, key: $k, erased: true}')"
  use_drive "$name" "$use" "$fs" || { services_wait; die "$DISKS/$name is set up, but it isn't in use yet (see above)."; }
  services_wait
  systemctl start wapa-box-diskhealth.service 2>/dev/null
  say "$DISKS/$name is ready"
}

adopt() {   # partition (or a disk with a filesystem on it), key, name, use
  local part=$1 key=$2 name=$3 use=$4 disk fs
  [[ $part =~ $PART_RE ]] || die "That isn't a partition."
  disk=$(disk_of "$part")
  check_disk "$disk" "$key"
  check_name "$name"
  in_list "$use" media move || die "A drive is for media, or for downloads and media."
  fs=$(lsblk -dno FSTYPE -- "/dev/$part" 2>/dev/null)
  if in_list "$fs" "${WINDOWS_FS[@]}"; then
    [[ $use == media ]] || die "$fs drives keep no Linux permissions, so they can hold media but not downloads."
  elif ! in_list "$fs" "${LINUX_FS[@]}"; then
    die "wapa-box doesn't use ${fs:-unformatted} drives as they are. Erase and set it up instead."
  fi
  take_lock
  say "Using $part ($fs) as it is"
  mount_drive "$name" "/dev/$part" "$fs" || die "Couldn't mount $part."
  if in_list "$fs" "${LINUX_FS[@]}"; then top_access "$DISKS/$name" || say "Couldn't set the permissions on $DISKS/$name."; fi
  set_drive "$name" "$(jq -nc --arg d "$disk" --arg k "$key" --arg p "$part" '{disk: $d, key: $k, partition: $p, erased: false}')"
  use_drive "$name" "$use" "$fs" || { services_wait; die "$DISKS/$name is mounted, but it isn't in use yet (see above)."; }
  services_wait
  systemctl start wapa-box-diskhealth.service 2>/dev/null
  say "$DISKS/$name is ready"
}

remove() {   # name
  local name=$1 m
  [[ $name =~ $NAME_RE && -n $(settings | jq -r --arg n "$name" '.[$n] // empty') ]] || die "There's no drive called $name."
  if [[ $(drive_get "$name" active) == true ]]; then
    die "New shows and movies are saved on $name now, and Sonarr moved airing shows to it. It can't simply be taken away: move them off it in Sonarr and Radarr first."
  fi
  if [[ -n $(drive_get "$name" moved) ]]; then
    die "Downloads and media live on $name now. Moving them back isn't offered here: copy them back by hand first (https://github.com/meryl-beep/wapa-box/wiki/Server-tools#adding-a-drive-server-tools says how)."
  fi
  take_lock
  remove_from_libraries "$name"
  remove_arr_roots "$name"
  m=$DISKS/$name
  if mountpoint -q -- "$m" 2>/dev/null && ! umount -- "$m"; then
    die "$m is busy (a program has files open there). Try again in a moment."
  fi
  fstab_drop "$name" || die "Couldn't take $name out of /etc/fstab."
  rmdir -- "$m" 2>/dev/null
  settings | jq -c --arg n "$name" 'del(.[$n])' | save_settings
  services_wait
  systemctl start wapa-box-diskhealth.service 2>/dev/null
  say "Stopped using $name. Its files are still on it, and it can be unplugged now."
}

free_old() {   # name
  local name=$1 p n=0
  [[ $name =~ $NAME_RE ]] || die "There's no drive called $name."
  take_lock
  while IFS= read -r p; do
    # Only what a move renamed, and never a mount point.
    [[ $p =~ \.wapa-old-[0-9]{8}-[0-9]{6}$ && -d $p ]] || continue
    mountpoint -q -- "$p" && continue
    say "Deleting $p ($(numfmt --to=iec "$(bytes_of "$p")")B)"
    rm -rf --one-file-system -- "$p" && n=$((n + 1))
  done < <(drive_get "$name" old)
  set_drive "$name" '{"old": []}'
  say "Freed $n old cop$( (( n == 1 )) && echo y || echo ies)."
}

cmd=${1:-}
shift || true
case $cmd in
  list) list ;;
  scan) scan ;;
  setup) (( $# == 5 )) || die "drives setup <disk> <key> <name> <ext4|btrfs> <media|move>"; setup "$@" ;;
  adopt) (( $# == 4 )) || die "drives adopt <partition> <key> <name> <media|move>"; adopt "$@" ;;
  remove) (( $# == 1 )) || die "drives remove <name>"; remove "$1" ;;
  free-old) (( $# == 1 )) || die "drives free-old <name>"; free_old "$1" ;;
  check) check ;;
  *) die "drives list | scan | setup | adopt | remove | free-old | check" ;;
esac
