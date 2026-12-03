#!/usr/bin/env bash
# Disk health and free space, for the System page's Disks box (admins only, at home only: nginx
# serves the report like the importer's). It only looks: it never writes to a disk, never starts
# a SMART self-test, and never changes a setting. A run writes /var/lib/wapa-box/disks.json with
#   filesystems  each real mounted filesystem (no tmpfs, overlay, squashfs and so on), once per
#                device: mount, device, type, size, used, free, percent used, and whether it's low
#   disks        each physical disk (lsblk): model, serial (all but the last 4 characters hidden),
#                size, and what SMART says: overall health, temperature, power-on hours,
#                reallocated, pending and uncorrectable sectors, and for NVMe how worn it is
#                (percentage used) and its media errors. A disk without SMART (a virtual disk in
#                a VM, a USB enclosure that hides it) says why it isn't available. Each disk also
#                has its partitions (filesystem, label, where mounted) and a state, for the server
#                tools' Drives tab (drives.sh): system (holds / or /boot), drive (one of
#                wapa-box's drives, under /srv/disks), in-use (mounted elsewhere), files (has a
#                filesystem, not mounted), or blank.
#   warnings     what needs someone to look: low space, SMART failing, sectors waiting to be
#                reallocated, a worn-out NVMe drive, and bad sectors going up since the last run.
#                Each has an id and "since" (the run that first saw it), so the app tells admins
#                about each problem once, like a lockdown problem. A new drive that isn't in use
#                (blank, or with files and not mounted) is one too, so admins hear of it once, and
#                so, for a week, is a drive that took over when the media ran low (drives.sh check).
# A disk that's asleep (spun down) isn't woken: smartctl is told to leave it alone, and its last
# reading is kept.
#
# Low space means less than DISK_WARN_PCT percent free (default 10), or less than DISK_WARN_GB
# gigabytes free (default 20) on a filesystem bigger than four times that, so a small /boot or a
# small VM disk only goes by the percentage. Both can be set in /etc/wapa-box.conf.
#
# It runs as root (smartctl needs to open the disks) every 30 minutes and soon after boot, from
# wapa-box-diskhealth.timer, which install.sh writes. Without root, or without smartmontools, the
# free space is still there and SMART says why it isn't.
#
# The WAPA_ variables point it elsewhere, for the tests:
#   WAPA_STATE (folder for disks.json)  WAPA_CONF  WAPA_DF  WAPA_LSBLK  WAPA_SMARTCTL (commands)
#   WAPA_NOW (the time, as date -Is prints it)  WAPA_ROOT (1 or 0: whether it counts as root)
set -uo pipefail

STATE=${WAPA_STATE:-/var/lib/wapa-box}
OUT=$STATE/disks.json
CONF=${WAPA_CONF:-/etc/wapa-box.conf}
DF=${WAPA_DF:-df}
LSBLK=${WAPA_LSBLK:-lsblk}
SMARTCTL=${WAPA_SMARTCTL:-smartctl}
NOW=${WAPA_NOW:-$(date -Is)}
if [[ -n ${WAPA_ROOT:-} ]]; then ROOT=$WAPA_ROOT; elif (( EUID == 0 )); then ROOT=1; else ROOT=0; fi
KEEP_DAYS=7   # a rise in bad sectors stays a warning this long

conf_get() { [[ -r $CONF ]] && sed -n "s/^$1=//p" "$CONF" | tail -n 1; }
num_or() { [[ $1 =~ ^[0-9]+$ ]] && echo "$1" || echo "$2"; }
PCT=$(num_or "$(conf_get DISK_WARN_PCT)" 10)
GB=$(num_or "$(conf_get DISK_WARN_GB)" 20)

# Without a temporary folder every reading would fail and the report would come out empty, as if
# the server had no disks; better to keep the last report and say why in the journal.
TMP=$(mktemp -d) || { echo "Couldn't make a temporary folder, so the last disk report is kept" >&2; exit 1; }
trap 'rm -rf -- "$TMP"' EXIT
errors=()

prev=$(jq -c 'if type == "object" then . else {} end' "$OUT" 2>/dev/null) || prev='{}'
[[ -n $prev ]] || prev='{}'
# The drives (drives.sh): one that took over when the media ran low is news for a week.
drives=$(jq -c 'if type == "object" then . else {} end' "$STATE/drives.json" 2>/dev/null) || drives='{}'
[[ -n $drives ]] || drives='{}'

# ---------- Filesystems ----------

# df's columns are lined up with spaces; the mount point is last, so it may have spaces in it.
# timeout: a network share that stopped answering would otherwise hang the run.
filesystems='[]'
if timeout 60 "$DF" -B1 --output=source,fstype,size,used,avail,target \
    -x tmpfs -x devtmpfs -x efivarfs -x overlay -x squashfs -x ramfs -x fuse.portal -x fuse.gvfsd-fuse \
    > "$TMP/df" 2>"$TMP/df.err" || [[ -s $TMP/df ]]; then
  tail -n +2 "$TMP/df" | while read -r src fstype size used avail target; do
    [[ $size =~ ^[0-9]+$ && $used =~ ^[0-9]+$ && $avail =~ ^[0-9]+$ ]] || continue
    (( size > 0 )) || continue
    printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$src" "$fstype" "$size" "$used" "$avail" "$target"
  done > "$TMP/fs.tsv"
  # Once per device: btrfs subvolumes and bind mounts show the same space under several mounts,
  # and df lists the first one mounted (/ before /home) first.
  filesystems=$(jq -R -s --argjson pct "$PCT" --argjson gb "$GB" '
    [split("\n")[] | select(length > 0) | split("\t")
      | {mount: .[5], device: .[0], fstype: .[1], size: (.[2] | tonumber), used: (.[3] | tonumber), free: (.[4] | tonumber)}]
    | reduce .[] as $f ([]; if any(.[]; .device == $f.device) then . else . + [$f] end)
    | map(. as $f
      | (if ($f.used + $f.free) > 0 then ($f.used * 100 / ($f.used + $f.free)) else 0 end) as $p
      | $f + {percent: (($p * 10 | round) / 10),
              low: ((100 - $p) < $pct or ($f.free < $gb * 1e9 and $f.size > 4 * $gb * 1e9))})' "$TMP/fs.tsv")
else
  errors+=("df: $(head -c 200 "$TMP/df.err")")
fi

# ---------- Disks ----------

have_smart=false
if command -v "$SMARTCTL" >/dev/null 2>&1; then have_smart=true; fi

disks='[]'
# Partitions come as each disk's children, with their filesystems and where they're mounted.
if "$LSBLK" -b -J -o NAME,PATH,TYPE,SIZE,MODEL,SERIAL,ROTA,TRAN,FSTYPE,LABEL,MOUNTPOINTS > "$TMP/lsblk" 2>"$TMP/lsblk.err"; then
  jq -c '.blockdevices[]? | select(.type == "disk" and (.name | test("^(zram|loop|ram|sr|fd|nbd)") | not))' "$TMP/lsblk" > "$TMP/devs" 2>/dev/null
  while IFS= read -r dev; do
    path=$(jq -r '.path // ("/dev/" + .name)' <<<"$dev")
    serial=$(jq -r '.serial // "" | gsub("^\\s+|\\s+$"; "")' <<<"$dev")
    # A key that follows the disk to another port, without putting its serial in the report.
    key=$(printf '%s' "${serial:-$path}" | sha256sum | cut -c1-12)
    smart='{}' rc=0
    if $have_smart; then
      # -n standby: a disk that has spun down is left asleep (the run says so instead).
      "$SMARTCTL" -j -n standby -H -i -A "$path" > "$TMP/smart.json" 2>/dev/null
      rc=$?
      smart=$(jq -c 'if type == "object" then . else {} end' "$TMP/smart.json" 2>/dev/null) || smart='{}'
      [[ -n $smart ]] || smart='{}'
    fi
    jq -c -n --argjson d "$dev" --argjson s "$smart" --argjson rc "$rc" --arg key "$key" --arg serial "$serial" \
      --argjson have "$have_smart" --argjson root "$ROOT" --arg now "$NOW" --argjson prev "$prev" '
      def attr($id): [$s.ata_smart_attributes.table[]? | select(.id == $id) | .raw.value][0];
      ([$prev.disks[]? | select(.key == $key)][0]) as $was
      | ([$s.smartctl.messages[]?.string] | join(" ")) as $msgs
      | ($msgs | test("STANDBY|SLEEP|IDLE"; "i") and ($s.smart_status == null)) as $asleep
      | $s.nvme_smart_health_information_log as $nv
      | (if $s.smart_status.passed == true then "passed"
         elif $s.smart_status.passed == false or ($rc % 16 >= 8) then "failed" else null end) as $health
      | {
          available: ($health != null),
          health: $health,
          temperature: ($s.temperature.current // null),
          powerOnHours: ($s.power_on_time.hours // null),
          reallocated: (attr(5) // null),
          pending: (attr(197) // null),
          uncorrectable: (attr(198) // null),
          nvmeUsed: ($nv.percentage_used // null),
          mediaErrors: ($nv.media_errors // null),
          at: $now
        } as $r
      | (if $r.available then $r
         elif $asleep and ($was.smart.available // false) then $was.smart + {asleep: true}
         else {available: false, asleep: $asleep,
               reason: (if ($have | not) then "smartmontools isn'"'"'t installed"
                 elif $asleep then "The disk is asleep, so it wasn'"'"'t woken to check"
                 elif ($rc % 4 >= 2) then (if $root == 1 then "Couldn'"'"'t open the disk" else "Needs root to read" end)
                 elif $s.smart_support.available == false then "The disk doesn'"'"'t report SMART (virtual disks don'"'"'t)"
                 elif $s.smart_support.enabled == false then "SMART is switched off on the disk"
                 elif $msgs != "" then ($msgs | .[0:200])
                 else "The disk doesn'"'"'t report SMART" end)} end) as $smart
      # Bad sectors: reallocated (SATA) or media errors (NVMe), and the most ever seen.
      | ($smart.reallocated // $smart.mediaErrors) as $bad
      # Where the disk and its partitions are mounted, and what filesystems they hold.
      | def mounts($n): [$n.mountpoints[]?, $n.mountpoint? | select(type == "string" and . != "")];
        ([$d, ($d.children[]?)] | map(mounts(.)) | add // []) as $mounts
      | ([$d.children[]? | select(.fstype != null and .fstype != "")
          | {name, path: (.path // ("/dev/" + .name)), size: (.size | tonumber? // null), fstype, label: (.label // null), mounts: mounts(.)}]) as $parts
      | {
          key: $key,
          name: $d.name,
          path: ($d.path // ("/dev/" + $d.name)),
          model: (($s.model_name // $d.model // "") | gsub("^\\s+|\\s+$"; "") | if . == "" then null else . end),
          serial: (if $serial == "" then null elif ($serial | length) <= 4 then "****"
                   else "****" + $serial[-4:] end),
          size: ($d.size | tonumber? // null),
          rotational: ($d.rota == true or $d.rota == "1" or $d.rota == 1),
          transport: ($d.tran // null),
          smart: $smart,
          partitions: $parts,
          fstype: ($d.fstype // null),
          state: (if any($mounts[]; IN("/", "/boot", "/efi", "/boot/efi", "/usr", "/var", "/home", "[SWAP]")) then "system"
                  elif any($mounts[]; startswith("/srv/disks/")) then "drive"
                  elif ($mounts | length) > 0 then "in-use"
                  elif ($parts | length) > 0 or (($d.fstype // "") != "") then "files"
                  else "blank" end),
          badMax: ([$was.badMax, $bad] | map(select(. != null)) | max),
          badBefore: ($was.badMax // null)
        }' >> "$TMP/disks.jsonl" || errors+=("smartctl on $path: unreadable answer")
  done < "$TMP/devs"
  if [[ -s $TMP/disks.jsonl ]]; then disks=$(jq -s -c . "$TMP/disks.jsonl"); fi
else
  errors+=("lsblk: $(head -c 200 "$TMP/lsblk.err")")
fi

# ---------- Warnings ----------

# Each warning keeps the "since" of the run that first saw it. A rise in bad sectors is news once:
# it stays a warning for KEEP_DAYS days, and a further rise makes it new again.
mkdir -p "$STATE"
jq -n --arg now "$NOW" --argjson pct "$PCT" --argjson gb "$GB" --argjson fs "$filesystems" --argjson disks "$disks" --argjson drives "$drives" \
  --argjson prev "$prev" --argjson keep "$KEEP_DAYS" --argjson have "$have_smart" --argjson root "$ROOT" --args '
  def gb: . / 1e9 | if . >= 100 then round else (. * 10 | round) / 10 end;
  def dlabel: (.model // .name) + " (" + .path + ")";
  ($prev.warnings // []) as $pw
  | def since($id): ([$pw[] | select(.id == $id)][0].since // $now);
  def recent($w): $w != null and (($now | sub("[+-]\\d\\d:\\d\\d$|Z$"; "Z") | fromdateiso8601? // 0)
      - ($w.since | sub("[+-]\\d\\d:\\d\\d$|Z$"; "Z") | fromdateiso8601? // 0)) < $keep * 86400;
  [
    ($fs[] | select(.low) | {id: ("space:" + .mount), kind: "space", target: .mount,
      text: ("Only \(.free | gb) GB free on \(.mount) (\(100 - .percent | . * 10 | round / 10)% of \(.size | gb) GB)")}),
    ($disks[] | select(.state == "blank" or .state == "files") | {id: ("drive:" + .key), kind: "drive", target: dlabel,
      text: "\(dlabel) isn'"'"'t in use\(if .state == "blank" then " (it'"'"'s empty)" else "" end). Set it up in Server tools, Drives."}),
    ($drives | to_entries[] | select(.value.active == true and (.value.since | type) == "string") | {since: .value.since} as $w
      | select(recent($w)) | {id: ("takeover:" + .key), kind: "takeover", target: .key, since: .value.since,
        text: "\(.value.from // "The media") ran low on room, so the drive \(.key) took over: new shows and movies are saved on it, and Sonarr moved the airing shows to it."}),
    ($disks[] | select(.smart.health == "failed") | {id: ("smart:" + .key), kind: "smart", target: dlabel,
      text: "SMART says \(dlabel) is failing. Copy off anything that matters and replace it."}),
    ($disks[] | select((.smart.pending // 0) > 0) | {id: ("pending:" + .key), kind: "pending", target: dlabel,
      text: "\(dlabel) has \(.smart.pending) sector\(if .smart.pending == 1 then "" else "s" end) it couldn'"'"'t read, waiting to be reallocated."}),
    ($disks[] | select((.smart.nvmeUsed // 0) >= 90) | {id: ("wear:" + .key), kind: "wear", target: dlabel,
      text: "\(dlabel) is \(.smart.nvmeUsed)% worn out. Plan to replace it."}),
    ($disks[] | . as $d | ("sectors:" + .key) as $id | ([$pw[] | select(.id == $id)][0]) as $was
      | ($d.smart.reallocated // $d.smart.mediaErrors) as $bad
      | if $d.badBefore != null and $bad != null and $bad > $d.badBefore then
          {id: $id, kind: "sectors", target: ($d | dlabel), since: $now,
           text: "\($d | dlabel): bad sectors went up from \($d.badBefore) to \($bad)."}
        elif recent($was) then $was else empty end)
  ] | map(. + {since: (.since // since(.id))}) as $warnings
  | {checked: $now, thresholds: {percent: $pct, gb: $gb}, smart: $have, root: ($root == 1),
     filesystems: $fs, disks: ($disks | map(del(.badBefore))), warnings: $warnings, errors: $ARGS.positional}' \
  "${errors[@]}" > "$OUT.new" && chmod 644 "$OUT.new" && mv -f "$OUT.new" "$OUT" || { echo "Couldn't write $OUT" >&2; exit 1; }

echo "Disk report written to $OUT: $(jq -r '"\(.filesystems | length) filesystems, \(.disks | length) disks, \(.warnings | length) warnings"' "$OUT")"
