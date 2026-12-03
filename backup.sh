#!/usr/bin/env bash
# wapa-box's settings backups and btrfs snapshots, for the server tools' Backups tab (admins with
# two-factor on, at home only: nginx and system-trigger.sh check that before anything here runs)
# and the daily backup timer (wapa-box-backup.timer, off until an admin turns it on there).
#
#   backup run                   one settings backup now, then only the newest BACKUP_KEEP stay
#   backup list                  the backups, the folder, how many are kept, and the timer, as JSON
#   backup delete <name>         deletes one backup
#   backup restore <name>        puts its accounts and data back on this box (see Restore below)
#   backup path <name>           the backup's full path, when the name is one of ours and it's there
#   backup btrfs                 the filesystems of / and the media folder: btrfs or not, their
#                                subvolumes, snapshots, and scrub status, as JSON
#   backup snapshot <root|media>             a read-only snapshot of that filesystem's subvolume
#   backup snapshot-delete <root|media> <name>   deletes one of the snapshots this made
#   backup scrub <root|media>                starts a scrub (btrfs runs it in the background)
#
# A backup is one tar.zst in BACKUP_DIR (default /srv/backups/wapa-box), holding wapa-box's
# settings (/etc/wapa-box*, /var/lib/wapa-box), the sign-in service's data (/var/lib/wapa-box-auth:
# two-factor secrets), Jellyfin's databases and settings, Jellyseerr's, Sonarr's, Radarr's and
# Prowlarr's settings and databases, Shoko's settings and database, and the Samba settings. Nothing
# is stopped: each SQLite database is copied with sqlite3's .backup, which gives a consistent copy
# while the program keeps running. Media, metadata and caches stay out.
# The archive has secrets in it, so it is root's alone (0600, in a 0700 folder). Restoring is by
# hand (the wiki: Server tools, "Restoring a settings backup").
#
# Snapshots go in .wapa-snapshots at the top of the filesystem, read-only, named wapa-<time>;
# only those can be deleted from here. snapper isn't needed. On anything but btrfs this says so.
#
# Every run is written to the server tools' log. WAPA_LOCKED=1: the caller holds the server tools'
# lock already (system-trigger.sh's background job); otherwise a run takes it first.
# The WAPA_ variables point it elsewhere, for the tests:
#   WAPA_CONF WAPA_ROOTFS (prefix for every file backed up) WAPA_BACKUP_DIR WAPA_NOW
#   WAPA_TOOLS_LOG WAPA_ADMIN_LOCK WAPA_FINDMNT WAPA_BTRFS (commands) WAPA_MEDIA
set -uo pipefail

CONF=${WAPA_CONF:-/etc/wapa-box.conf}
ROOTFS=${WAPA_ROOTFS:-}
TOOLS_LOG=${WAPA_TOOLS_LOG:-/var/log/wapa-box/admin-tools.log}
ADMIN_LOCK=${WAPA_ADMIN_LOCK:-/run/wapa-box-admin.lock}
FINDMNT=${WAPA_FINDMNT:-findmnt}
BTRFS=${WAPA_BTRFS:-btrfs}
MEDIA=${WAPA_MEDIA:-/srv/media}
TIMER=wapa-box-backup.timer
NAME_RE='^wapa-box-settings-[0-9]{8}-[0-9]{6}\.tar\.zst$'
SNAP_RE='^wapa-[0-9]{8}-[0-9]{6}$'
SNAP_DIR=.wapa-snapshots

conf_get() { [[ -r $CONF ]] && sed -n "s/^$1=//p" "$CONF" | tail -n 1; }
die() { printf '%s\n' "$*" >&2; exit 1; }
DIR=${WAPA_BACKUP_DIR:-$(conf_get BACKUP_DIR)}
DIR=${DIR:-/srv/backups/wapa-box}
DIR=${DIR%/}
KEEP=$(conf_get BACKUP_KEEP)
[[ $KEEP =~ ^[1-9][0-9]{0,2}$ ]] || KEEP=7

# One line in the server tools' log, as system-trigger.sh writes them: time, admin, account id,
# action, target, result.
tools_log() {
  mkdir -p -- "$(dirname -- "$TOOLS_LOG")" 2>/dev/null
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$(date -Is)" "$1" "${2:--}" "$3" "${4:--}" "$5" | tr -d '\r' >> "$TOOLS_LOG" 2>/dev/null
  chmod 640 "$TOOLS_LOG" 2>/dev/null
  return 0
}

# ---------- Settings backups ----------

# Copies one file or folder into the staging folder, at the same path. SQLite databases in it are
# copied again with sqlite3's .backup (consistent while the program runs), and their -wal and
# -shm files left out; logs, caches, and metadata never go in.
STAGE=
added=()
warned=()
grab() {
  local src=$ROOTFS$1 dst f
  [[ -e $src ]] || return 0
  dst=$STAGE$1
  mkdir -p -- "$(dirname -- "$dst")"
  if [[ -d $src ]]; then
    cp -a --no-preserve=links -- "$src" "$dst" 2>/dev/null || cp -a -- "$src" "$dst" || { warned+=("$1 couldn't be copied"); return 0; }
    find "$dst" \( -name '*-wal' -o -name '*-shm' -o -name '*.db-journal' -o -name '*.log' -o -name '*.log.*' \) -type f -delete 2>/dev/null
    while IFS= read -r -d '' f; do sqlite_copy "$src${f#"$dst"}" "$f"; done < <(find "$dst" -type f \( -name '*.db' -o -name '*.db3' -o -name '*.sqlite' -o -name '*.sqlite3' \) -print0)
  elif [[ $src == *.db || $src == *.db3 || $src == *.sqlite || $src == *.sqlite3 ]]; then
    sqlite_copy "$src" "$dst"
  else
    cp -a -- "$src" "$dst" || { warned+=("$1 couldn't be copied"); return 0; }
  fi
  added+=("$1")
}
sqlite_copy() {
  local src=$1 dst=$2
  rm -f -- "$dst"
  if sqlite3 -bail -cmd '.timeout 20000' "file:$src?mode=ro" ".backup '$dst'" >/dev/null 2>&1 && [[ -s $dst ]]; then return 0; fi
  # Not a database after all, or locked for 20 seconds: a plain copy, and a note.
  cp -a -- "$src" "$dst" 2>/dev/null
  warned+=("${src#"$ROOTFS"}: sqlite3 couldn't copy it consistently, so it was copied as it was")
}

run_backup() {
  local now name tmp out list size p
  command -v sqlite3 >/dev/null || die "sqlite3 isn't installed (pacman -S sqlite); install.sh adds it."
  command -v zstd >/dev/null || die "zstd isn't installed (pacman -S zstd)."
  now=${WAPA_NOW:-$(date +%Y%m%d-%H%M%S)}
  name=wapa-box-settings-$now.tar.zst
  install -d -m 700 -- "$DIR" || die "Couldn't make the backup folder $DIR."
  chmod 700 -- "$DIR"
  tmp=$(mktemp -d -- "$DIR/.making-XXXXXX") || die "Couldn't make a folder to work in, in $DIR."
  # shellcheck disable=SC2064
  trap "rm -rf -- '$tmp'" EXIT
  STAGE=$tmp/files
  mkdir -p -- "$STAGE"
  # wapa-box itself, and two-factor sign-in's secrets.
  for p in "$ROOTFS"/etc/wapa-box*; do [[ -e $p ]] && grab "${p#"$ROOTFS"}"; done
  grab /var/lib/wapa-box
  grab /var/lib/wapa-box-auth
  # Jellyfin: its databases, its settings, its libraries' definitions, and its plugins' settings.
  for p in "$ROOTFS"/var/lib/jellyfin/data/*.db; do [[ -e $p ]] && grab "${p#"$ROOTFS"}"; done
  grab /var/lib/jellyfin/config
  grab /var/lib/jellyfin/root
  grab /var/lib/jellyfin/plugins/configurations
  grab /etc/jellyfin
  # Jellyseerr (seerr or jellyseerr): its settings and database.
  for p in seerr jellyseerr; do grab "/var/lib/$p/settings.json"; grab "/var/lib/$p/db"; done
  # Sonarr, Radarr, Prowlarr: config.xml (with their API keys) and their main database.
  for p in sonarr radarr prowlarr; do grab "/var/lib/$p/config.xml"; grab "/var/lib/$p/$p.db"; done
  # Shoko: its settings and its SQLite database, wherever under its home they are.
  while IFS= read -r p; do grab "${p#"$ROOTFS"}"; done < <(find "$ROOTFS/var/lib/shoko" -maxdepth 4 \( -name 'settings-server.json' -o -name '*.db3' \) -type f 2>/dev/null)
  # Samba's settings (the share users' passwords stay in Samba's own database, which isn't copied).
  for p in "$ROOTFS"/etc/samba/*.conf; do [[ -e $p ]] && grab "${p#"$ROOTFS"}"; done
  (( ${#added[@]} )) || die "Nothing to back up was found."
  {
    echo "wapa-box settings backup, made $(date -Is) on $(hostname 2>/dev/null || echo this server)."
    echo "Restore by hand: see https://github.com/meryl-beep/wapa-box/wiki/Server-tools#restoring-a-settings-backup. It holds secrets: keep it private."
    echo
    echo "In it:"
    printf '  %s\n' "${added[@]}"
    if (( ${#warned[@]} )); then echo; echo "Notes:"; printf '  %s\n' "${warned[@]}"; fi
  } > "$STAGE/BACKUP-INFO.txt"
  out=$DIR/$name
  (umask 077; tar --zstd -cf "$tmp/$name" -C "$STAGE" .) || die "tar couldn't make the archive (is the disk full?)."
  chmod 600 -- "$tmp/$name"
  mv -f -- "$tmp/$name" "$out" || die "Couldn't move the archive into $DIR."
  # Only the newest KEEP stay.
  mapfile -t list < <(backups_sorted)
  local gone=0
  if (( ${#list[@]} > KEEP )); then
    for p in "${list[@]:KEEP}"; do rm -f -- "$DIR/$p" && gone=$((gone + 1)); done
  fi
  size=$(numfmt --to=iec --suffix=B "$(stat -c %s -- "$out")")
  printf 'Backed up %d item%s to %s (%s)%s%s\n' "${#added[@]}" "$( (( ${#added[@]} == 1 )) || echo s)" "$name" "$size" \
    "$( (( gone )) && printf '; removed %d older' "$gone")" "$( (( ${#warned[@]} )) && printf '; %d note%s in BACKUP-INFO.txt' "${#warned[@]}" "$( (( ${#warned[@]} == 1 )) || echo s)")"
}
# Our backups, newest first (the time is in the name).
backups_sorted() { find "$DIR" -maxdepth 1 -type f -name 'wapa-box-settings-*.tar.zst' -printf '%f\n' 2>/dev/null | grep -E "$NAME_RE" | sort -r; }

list_json() {
  local timer
  timer=$(systemctl is-enabled "$TIMER" 2>/dev/null)
  backups_sorted | while IFS= read -r n; do
    printf '%s\t%s\t%s\n' "$n" "$(stat -c %s -- "$DIR/$n")" "$(date -Is -r "$DIR/$n")"
  done | jq -R -s -c --arg dir "$DIR" --argjson keep "$KEEP" --arg timer "$timer" '
    {dir: $dir, keep: $keep, timer: ($timer == "enabled"),
     backups: [split("\n")[] | select(length > 0) | split("\t") | {name: .[0], size: (.[1] | tonumber), date: .[2]}]}'
}
backup_path() {
  [[ $1 =~ $NAME_RE && -f $DIR/$1 ]] || die "There's no backup by that name."
  printf '%s\n' "$DIR/$1"
}
delete_backup() {
  [[ $1 =~ $NAME_RE && -f $DIR/$1 ]] || die "There's no backup by that name."
  rm -f -- "$DIR/$1" || die "Couldn't delete it."
}

# ---------- Restore ----------

# Puts a backup's accounts and data back on this box (also a new one: the USB installer copies a
# backup into the backup folder, and first boot restores it after install.sh). What comes back:
# Jellyfin's databases and settings (accounts, watch history, libraries), Jellyseerr's, Sonarr's,
# Radarr's, Prowlarr's and Shoko's, the sign-in service's data (two-factor) with its keys, and
# wapa-box's own data (access levels, game saves, AniList and auto-download lists). What stays this
# box's own: /etc/wapa-box.conf and /etc/wapa-box/ (its hardware, network, firewall and VPN), Samba,
# and the state files that only describe the old machine. A program that isn't installed here is
# skipped. Each restored file takes the owner and mode of what it replaces (or its folder's), the
# programs are stopped for it and started again, and install.sh afterwards puts the rest in line.
SYSTEMCTL=${WAPA_SYSTEMCTL:-systemctl}
RESTORE_SERVICES=(jellyfin wapa-box-auth seerr jellyseerr sonarr radarr prowlarr shoko-server)
# wapa-box's own state files that belong to the old machine (paths under /var/lib/wapa-box).
RESTORE_SKIP='^(firstboot(/.*)?|gpu\.json|disks\.json|system-update\.json|updates\.json|autoupdate\.json|admin-job\.json|ddns\.json|reqwatch-state\.json|autoimport-state\.json|airing/week-[0-9]+\.json|airing/media\.json|.*\.lock)$'

put_back() {   # put_back SRC DST: one file, owner and mode from DST if it's there, else from its folder
  local src=$1 dst=$2 ref
  ref=$dst; [[ -e $ref ]] || ref=$(dirname -- "$dst")
  mkdir -p -- "$(dirname -- "$dst")"
  cp -P --no-preserve=all -- "$src" "$dst.wapa-new" || return 1
  chown --reference="$ref" -- "$dst.wapa-new" 2>/dev/null
  if [[ -e $dst && ! -d $dst ]]; then chmod --reference="$dst" -- "$dst.wapa-new"; else chmod u+rw,go-w -- "$dst.wapa-new"; fi
  mv -f -- "$dst.wapa-new" "$dst" || return 1
  case $dst in *.db | *.db3 | *.sqlite | *.sqlite3) rm -f -- "$dst-wal" "$dst-shm" "$dst-journal" ;; esac
}
put_tree() {   # put_tree FROM TO [SKIP_RE]: every file under FROM to the same place under TO
  local from=$1 to=$2 skip=${3:-} f rel n=0 d
  [[ -d $from ]] || { printf 0; return 0; }
  while IFS= read -r -d '' f; do
    rel=${f#"$from"/}
    [[ -n $skip && $rel =~ $skip ]] && continue
    # Folders on the way take their owner from the top folder they're restored into.
    d=$(dirname -- "$to/$rel")
    if [[ ! -d $d ]]; then mkdir -p -- "$d"; chown --reference="$to" -- "$d" 2>/dev/null; fi
    put_back "$f" "$to/$rel" && n=$((n + 1))
  done < <(find "$from" -type f -print0)
  printf '%d' "$n"
}

restore_backup() {
  local name=$1 tmp x s n
  local -a stopped=() restored=() skipped=()
  [[ $name =~ $NAME_RE && -f $DIR/$name ]] || die "There's no backup by that name."
  command -v zstd >/dev/null || die "zstd isn't installed (pacman -S zstd)."
  tmp=$(mktemp -d -- "$DIR/.restoring-XXXXXX") || die "Couldn't make a folder to work in, in $DIR."
  chmod 700 -- "$tmp"
  # shellcheck disable=SC2064
  trap "rm -rf -- '$tmp'" EXIT
  # Only plain paths inside the archive: nothing absolute, no .., no links to elsewhere.
  if tar --zstd -tvf "$DIR/$name" 2>/dev/null | awk '{print substr($1,1,1)}' | grep -q '[lh]'; then
    die "This backup has links in it, which a wapa-box backup never has. Nothing was restored."
  fi
  if tar --zstd -tf "$DIR/$name" 2>/dev/null | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
    die "This backup has paths outside its own folder. Nothing was restored."
  fi
  tar --zstd -xf "$DIR/$name" -C "$tmp" --no-same-owner --no-same-permissions 2>/dev/null ||
    die "The backup couldn't be unpacked (is it damaged, or the disk full?). Nothing was restored."
  [[ -f $tmp/BACKUP-INFO.txt ]] || die "That isn't a wapa-box settings backup. Nothing was restored."

  for s in "${RESTORE_SERVICES[@]}"; do
    if "$SYSTEMCTL" is-active --quiet "$s" 2>/dev/null; then "$SYSTEMCTL" stop "$s" && stopped+=("$s"); fi
  done

  # Jellyfin: accounts, watch history, libraries, plugin settings.
  if [[ -d $ROOTFS/var/lib/jellyfin ]]; then
    n=0
    for x in data config root plugins/configurations; do
      n=$((n + $(put_tree "$tmp/var/lib/jellyfin/$x" "$ROOTFS/var/lib/jellyfin/$x")))
    done
    n=$((n + $(put_tree "$tmp/etc/jellyfin" "$ROOTFS/etc/jellyfin")))
    (( n )) && restored+=("Jellyfin (accounts, watch history, libraries)")
  elif [[ -d $tmp/var/lib/jellyfin ]]; then skipped+=("Jellyfin"); fi
  # Jellyseerr, under whichever name is installed here (seerr, or the older jellyseerr).
  for x in seerr jellyseerr; do
    [[ -d $tmp/var/lib/$x ]] || continue
    for s in seerr jellyseerr; do
      if [[ -d $ROOTFS/var/lib/$s ]]; then
        n=$(put_tree "$tmp/var/lib/$x" "$ROOTFS/var/lib/$s")
        (( n )) && restored+=("Requests (Jellyseerr)")
        continue 2
      fi
    done
    skipped+=("Requests (Jellyseerr isn't installed here)")
  done
  for x in sonarr radarr prowlarr shoko; do
    [[ -d $tmp/var/lib/$x ]] || continue
    if [[ -d $ROOTFS/var/lib/$x ]]; then
      n=$(put_tree "$tmp/var/lib/$x" "$ROOTFS/var/lib/$x")
      (( n )) && restored+=("${x^}")
    else
      skipped+=("${x^} (not installed here)")
    fi
  done
  # Sign-in: two-factor secrets and the keys that go with them and with Jellyfin's database.
  if [[ -d $tmp/var/lib/wapa-box-auth ]]; then
    install -d -m 700 -- "$ROOTFS/var/lib/wapa-box-auth"
    n=$(put_tree "$tmp/var/lib/wapa-box-auth" "$ROOTFS/var/lib/wapa-box-auth")
    for x in wapa-box-auth.key wapa-box-jellyfin.key; do
      [[ -f $tmp/etc/$x ]] && put_back "$tmp/etc/$x" "$ROOTFS/etc/$x" && n=$((n + 1))
    done
    (( n )) && restored+=("Sign-in and two-factor")
  fi
  # wapa-box's own data, without the old machine's state.
  if [[ -d $tmp/var/lib/wapa-box ]]; then
    install -d -m 755 -- "$ROOTFS/var/lib/wapa-box"
    n=$(put_tree "$tmp/var/lib/wapa-box" "$ROOTFS/var/lib/wapa-box" "$RESTORE_SKIP")
    (( n )) && restored+=("wapa-box's own data (access levels, game saves, AniList and auto-download)")
  fi

  for s in "${stopped[@]}"; do "$SYSTEMCTL" start "$s" 2>/dev/null; done
  (( ${#restored[@]} )) || die "Nothing in that backup belongs to anything installed here. Nothing was restored."
  printf 'Restored from %s: %s.' "$name" "$(IFS=';'; printf '%s' "${restored[*]}" | sed 's/;/, /g')"
  (( ${#skipped[@]} )) && printf ' Skipped: %s.' "$(IFS=';'; printf '%s' "${skipped[*]}" | sed 's/;/, /g')"
  printf ' Settings for this machine (network, firewall, screen, VPN) stay its own.\n'
}

# ---------- btrfs ----------

# The filesystem holding a path: fstype, mount point, device (findmnt). root is /, media the media
# folder, which is left out when it's on the same filesystem as /.
fs_of() { "$FINDMNT" -n -o FSTYPE,TARGET,SOURCE -T "$1" 2>/dev/null | head -n 1; }
fs_lines() {
  local r m
  r=$(fs_of /)
  printf 'root\t%s\n' "$r" | awk '{print $1 "\t" $2 "\t" $3 "\t" $4}'
  if [[ -d $ROOTFS$MEDIA ]]; then
    m=$(fs_of "$MEDIA")
    if [[ -n $m && $(awk '{print $2}' <<<"$m") != $(awk '{print $2}' <<<"$r") ]]; then
      printf 'media\t%s\n' "$m" | awk '{print $1 "\t" $2 "\t" $3 "\t" $4}'
    fi
  fi
}
mount_of() {   # the mount point of root or media, when it's btrfs
  fs_lines | awk -F'\t' -v id="$1" '$1 == id && $2 == "btrfs" {print $3; exit}'
}
# btrfs subvolume list's lines (ID 256 gen 10 [cgen 10] top level 5 [otime D T] path P) as
# id, top level, created, path.
subvols() {
  awk '{ id = $2; top = ""; ot = ""; p = ""
         for (i = 1; i <= NF; i++) {
           if ($i == "level") top = $(i + 1)
           if ($i == "otime") ot = $(i + 1) " " $(i + 2)
           if ($i == "path") { p = $(i + 1); for (j = i + 2; j <= NF; j++) p = p " " $j; break }
         }
         print id "\t" top "\t" ot "\t" p }'
}
btrfs_json() {
  local id type mount dev subs snaps scrub
  {
    while IFS=$'\t' read -r id type mount dev; do
      [[ -n $id ]] || continue
      if [[ $type != btrfs ]]; then
        jq -nc --arg id "$id" --arg type "$type" --arg mount "$mount" '{id: $id, type: $type, mount: $mount, btrfs: false}'
        continue
      fi
      subs=$("$BTRFS" subvolume list "$mount" 2>/dev/null | subvols)
      snaps=$("$BTRFS" subvolume list -s "$mount" 2>/dev/null | subvols)
      scrub=$("$BTRFS" scrub status "$mount" 2>/dev/null)
      jq -nc --arg id "$id" --arg mount "$mount" --arg dev "$dev" --arg subs "$subs" --arg snaps "$snaps" --arg scrub "$scrub" --arg re "$SNAP_RE" '
        def rows: split("\n") | map(select(length > 0) | split("\t") | {id: (.[0] | tonumber? // .[0]), top: .[1], created: (if .[2] == "" then null else .[2] end), path: .[3]});
        ($snaps | rows) as $sn
        | {id: $id, type: "btrfs", mount: $mount, device: $dev, btrfs: true,
           subvolumes: [($subs | rows)[] | select(.id as $i | any($sn[]; .id == $i) | not)],
           snapshots: [$sn[] | . + {name: (.path | split("/") | last), ours: (.path | test("(^|/)\\.wapa-snapshots/") and (split("/") | last | test($re)))}],
           scrub: ($scrub | split("\n") | map(select(test("^\\s*[A-Za-z][A-Za-z ]*:")) | capture("^\\s*(?<k>[A-Za-z][A-Za-z ]*?):\\s*(?<v>.*)$")) | map({(.k): .v}) | add // {})}'
    done < <(fs_lines)
  } | jq -s -c '{btrfs: (map(.btrfs) | any), filesystems: .}'
}
snapshot() {
  local mount name
  mount=$(mount_of "$1")
  [[ -n $mount ]] || die "That filesystem isn't btrfs."
  name=wapa-${WAPA_NOW:-$(date +%Y%m%d-%H%M%S)}
  mkdir -p -- "$ROOTFS${mount%/}/$SNAP_DIR" || die "Couldn't make ${mount%/}/$SNAP_DIR."
  "$BTRFS" subvolume snapshot -r -- "$mount" "${mount%/}/$SNAP_DIR/$name" >/dev/null || die "btrfs couldn't take the snapshot."
  printf 'Took the read-only snapshot %s/%s/%s\n' "${mount%/}" "$SNAP_DIR" "$name"
}
snapshot_delete() {
  local mount
  mount=$(mount_of "$1")
  [[ -n $mount ]] || die "That filesystem isn't btrfs."
  [[ $2 =~ $SNAP_RE && -d $ROOTFS${mount%/}/$SNAP_DIR/$2 ]] || die "There's no snapshot by that name (only wapa-box's own can be deleted here)."
  "$BTRFS" subvolume delete -- "${mount%/}/$SNAP_DIR/$2" >/dev/null || die "btrfs couldn't delete it."
  printf 'Deleted the snapshot %s\n' "$2"
}
scrub_start() {
  local mount
  mount=$(mount_of "$1")
  [[ -n $mount ]] || die "That filesystem isn't btrfs."
  "$BTRFS" scrub start -- "$mount" >/dev/null || die "btrfs couldn't start the scrub (one may be running already)."
  printf 'Started a scrub of %s; it runs in the background\n' "$mount"
}

case ${1:-} in
  run)
    if [[ ${WAPA_LOCKED:-} != 1 ]]; then
      exec 8>"$ADMIN_LOCK"
      if ! flock -w 600 8; then tools_log timer '' backup '' "failed: another server tool action kept running"; die "Another server tool action is running."; fi
    fi
    if out=$(run_backup 2>&1); then
      [[ ${WAPA_LOCKED:-} == 1 ]] || tools_log timer '' backup '' "ok: $out"
      printf '%s\n' "$out"
    else
      [[ ${WAPA_LOCKED:-} == 1 ]] || tools_log timer '' backup '' "failed: $out"
      printf '%s\n' "$out" >&2
      exit 1
    fi ;;
  list) list_json ;;
  path) backup_path "${2:-}" ;;
  delete) delete_backup "${2:-}" ;;
  restore) restore_backup "${2:-}" ;;
  btrfs) btrfs_json ;;
  snapshot) snapshot "${2:-}" ;;
  snapshot-delete) snapshot_delete "${2:-}" "${3:-}" ;;
  scrub) scrub_start "${2:-}" ;;
  *) die "Usage: backup run|list|path NAME|delete NAME|restore NAME|btrfs|snapshot ID|snapshot-delete ID NAME|scrub ID" ;;
esac
