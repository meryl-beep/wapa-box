#!/usr/bin/env bash
# Runs every update wapa-box knows about, for the System updates page: Arch packages
# (pacman -Syu), wapa-box itself and Shoko Server (git pull, then install.sh), and Jellyseerr from
# the AUR. Then it restarts the services that were updated and checks again for updates.
# install.sh installs this as /usr/lib/wapa-box/system-update, run as root by
# wapa-box-system-update.service, which the page starts through wapa-box-trigger.socket.
# Progress goes to /var/lib/wapa-box/system-update.json and the output to system-update.log,
# which nginx serves to Jellyfin admins only.
#
#   system-update        everything above
#   system-update wapa   wapa-box only (the page's Update wapa-box button, through
#                        wapa-box-wapa-update.service, and the automatic update): git pull, then
#                        install.sh, then the update check. No Arch packages and no Shoko: if the
#                        new wapa-box needs a package that isn't installed, it stops before pulling
#                        and says to run every update instead.
#
#   WAPA_SRC             the wapa-box git clone (install.sh sets it)
#   WAPA_NO_PULL=1       don't pull; install what the clone has now (the automatic update moves
#                        the clone itself, forward or back)
#   WAPA_UPDATE_BY=auto  this run is the automatic update's, so the page can say so
# One update at a time: each holds /run/wapa-box-update.lock while it runs.
set -uo pipefail

DIR=${WAPA_STATE:-/var/lib/wapa-box}
STATUS=$DIR/system-update.json
LOG=$DIR/system-update.log
SRC=${WAPA_SRC:-}
CONF=/etc/wapa-box.conf
MODULES=${WAPA_MODULES:-/usr/lib/modules}
CHECK=${WAPA_CHECK:-/usr/lib/wapa-box/check-updates}
GPU=${WAPA_GPU_TOOL:-/usr/lib/wapa-box/gpu}
LOCK=${WAPA_LOCK:-/run/wapa-box-update.lock}
BY=${WAPA_UPDATE_BY:-page}
case ${1:-all} in
  all|wapa) MODE=${1:-all} ;;
  *) echo "Unknown option: $1 (nothing, or wapa)" >&2; exit 2 ;;
esac

# Another update that is running keeps its log and progress. The automatic update holds the
# lock itself while it runs this, and says so with WAPA_UPDATE_LOCKED.
if [[ -z ${WAPA_UPDATE_LOCKED:-} ]]; then
  exec 9>"$LOCK"
  if ! flock -n 9; then echo "Another update is running; try again when it's done." >&2; exit 1; fi
fi

mkdir -p "$DIR"
# The previous run's output stays one run longer, as system-update.log.1.
if [[ -s $LOG ]]; then mv -f -- "$LOG" "$LOG.1"; fi
: > "$LOG"
chmod 644 "$LOG"
exec >>"$LOG" 2>&1

started=$(date -Is)
steps='[]'        # [{name, state: running|done|skipped|failed, detail}]
failed=false
changed=()        # packages this run installed or updated

# The progress file the page reads. state: running, done, or failed.
write_status() {
  local state=$1 restart=false finished=''
  if [[ $state != running ]]; then
    finished=$(date -Is)
    if [[ ! -d $MODULES/$(uname -r) ]]; then restart=true; fi
  fi
  jq -n --arg state "$state" --arg started "$started" --arg finished "$finished" \
    --argjson steps "$steps" --argjson restart "$restart" --arg mode "$MODE" --arg by "$BY" \
    '{state: $state, started: $started, finished: ($finished | select(. != "") // null), steps: $steps, restartNeeded: $restart,
      mode: $mode, by: $by}' \
    > "$STATUS.new" && chmod 644 "$STATUS.new" && mv -f -- "$STATUS.new" "$STATUS"
}
# A step starts: a heading in the log, and a line on the page.
step() {
  printf '\n== %s ==\n' "$1"
  steps=$(jq --arg n "$1" '. + [{name: $n, state: "running", detail: ""}]' <<<"$steps")
  write_status running
}
# The current step ends: done, skipped, or failed, with a few words for the page.
step_end() {
  printf '%s\n' "$2"
  steps=$(jq --arg s "$1" --arg d "$2" '.[-1] += {state: $s, detail: $d}' <<<"$steps")
  if [[ $1 == failed ]]; then failed=true; fi
  write_status running
}
saved() { sed -n "s/^$1=//p" "$CONF" 2>/dev/null | tail -n 1; }
plural() { if (( $1 == 1 )); then printf '%s %s' "$1" "$2"; else printf '%s %ss' "$1" "$2"; fi; }

# git in the clone, as its owner, so git's files stay theirs and their GitHub sign-in is used.
as_owner() {
  if [[ $owner == "$(id -un)" ]]; then env GIT_TERMINAL_PROMPT=0 git -C "$SRC" "$@"
  else runuser -u "$owner" -- env GIT_TERMINAL_PROMPT=0 git -C "$SRC" "$@"; fi
}
# Packages that install.sh at a git revision lists in PACKAGES and this machine doesn't have.
# Read from git, so nothing is checked out to find out.
missing_packages() {
  local list
  list=$(as_owner show "$1:install.sh" 2>/dev/null | sed -n 's/^PACKAGES=(\([^)]*\)).*/\1/p' | head -n 1)
  if [[ -z $list ]]; then return 0; fi
  # shellcheck disable=SC2086   # one package per word
  pacman -T $list 2>/dev/null | tr '\n' ' ' | sed 's/ $//'
}

if [[ $MODE == wapa ]]; then printf '==== %s  wapa-box update\n' "$started"; else printf '==== %s  system update\n' "$started"; fi
write_status running

# ---------- Arch packages ----------

arch_ok=false
if [[ $MODE == all ]]; then
  step "Arch packages"
  if [[ -e /var/lib/pacman/db.lck ]]; then
    step_end failed "Another program is installing packages (pacman's lock file /var/lib/pacman/db.lck is there). If nothing is, delete that file and try again."
  else
    before=$(pacman -Q)
    # The keyring first, so packages signed with new keys install, as Arch advises for this.
    if pacman -Sy --needed --noconfirm --noprogressbar --color never archlinux-keyring &&
       pacman -Su --noconfirm --noprogressbar --color never; then
      arch_ok=true
      mapfile -t changed < <(comm -13 <(sort <<<"$before") <(pacman -Q | sort) | cut -d' ' -f1)
      if (( ${#changed[@]} )); then step_end 'done' "$(plural ${#changed[@]} package) updated"; else step_end 'done' "Already up to date"; fi
    else
      step_end failed "pacman stopped (see above). An update that needs a decision, which Arch's news usually explains, has to be done in a terminal: sudo pacman -Syu"
    fi
  fi
fi

# ---------- wapa-box and Shoko Server ----------

if [[ $MODE == wapa ]]; then step "wapa-box"; else step "wapa-box and Shoko Server"; fi
owner=
if [[ -n $SRC && -d $SRC/.git ]]; then owner=$(stat -c %U "$SRC"); fi
if [[ -z $SRC || ! -f $SRC/install.sh ]]; then
  step_end skipped "The wapa-box folder isn't known, so run ./setup.sh there to update it."
else
  pulled=true need=''
  if [[ -n $owner && -z ${WAPA_NO_PULL:-} ]]; then
    # wapa-box alone installs no Arch packages, since Arch doesn't support installing one without
    # updating the rest. So first look at what the new install.sh needs, then move forward to
    # exactly what was looked at.
    if [[ $MODE == wapa ]]; then
      branch=$(as_owner rev-parse --abbrev-ref HEAD)
      if as_owner fetch -q origin "$branch"; then need=$(missing_packages "origin/$branch"); else pulled=false; fi
      if $pulled && [[ -z $need ]]; then as_owner merge --ff-only "origin/$branch" || pulled=false; fi
    else
      as_owner pull --ff-only || pulled=false
    fi
  fi
  if [[ -n $need ]]; then
    step_end failed "This wapa-box needs packages that aren't installed yet ($need), which come with a system update. Run all updates instead."
  elif ! $pulled; then
    step_end failed "git pull failed in $SRC (as $owner). Sort it out there, then try again."
  else
    # install.sh again with what's installed: the new front end, scripts, and nginx site, and
    # Shoko's newest release (not for wapa-box alone). It asks nothing with WAPA_WIZARD and
    # WAPA_UNATTENDED set.
    # install.sh remembers the rest (WITH_SHOKO, WITH_ARR, WITH_RECYCLARR); --with-shoko here only
    # moves Shoko to its newest release, so not for one switched off with --without-shoko.
    flags=()
    if [[ $MODE == all && -e /etc/systemd/system/shoko-server.service && $(saved WITH_SHOKO) != no ]]; then flags+=(--with-shoko); fi
    if [[ $(saved TR_URL) == http://127.0.0.1:9091 ]] && pacman -Q transmission-cli >/dev/null 2>&1; then
      flags+=(--with-transmission)
    fi
    if WAPA_WIZARD=1 WAPA_UNATTENDED=1 bash "$SRC/install.sh" "${flags[@]}"; then
      at=''
      if [[ -n $owner ]]; then at=" at \"$(as_owner log -1 --format=%s)\""; fi
      step_end 'done' "Up to date$at"
    else
      step_end failed "install.sh stopped (see above; its own log is /var/log/wapa-box/install.log)."
    fi
  fi
fi

# ---------- Jellyseerr from the AUR ----------

# pacman can't update AUR packages. makepkg builds as the clone's owner (it refuses root), with
# the build's dependencies installed from the repos here, and pacman installs the result.
# Its package is seerr; jellyseerr was its name before, and is gone from the AUR.
pkg=
for p in seerr jellyseerr; do if pacman -Q "$p" >/dev/null 2>&1; then pkg=$p; break; fi; done
if [[ $MODE == all && -n $pkg ]]; then
  step "Jellyseerr"
  installed=$(pacman -Q "$pkg" | cut -d' ' -f2)
  latest=$(curl -fsS --max-time 30 "https://aur.archlinux.org/rpc/v5/info?arg%5B%5D=$pkg" | jq -r '.results[0].Version // empty')
  builder=$( [[ -n $SRC ]] && stat -c %U "$SRC" 2>/dev/null)
  if ! $arch_ok; then
    # Its build dependencies come from the repos, and installing them without the system update
    # that just failed would mix old and new packages, which Arch doesn't support.
    step_end skipped "Waits for the Arch packages to update first."
  elif [[ -z $latest && $pkg == jellyseerr ]]; then
    step_end skipped "Jellyseerr's AUR package is now called seerr, so jellyseerr gets no more updates. https://github.com/meryl-beep/wapa-box/wiki/Requests says how to move to it."
  elif [[ -z $latest ]]; then
    step_end failed "Couldn't ask the AUR for $pkg's newest version."
  elif (( $(vercmp "$installed" "$latest") >= 0 )); then
    step_end 'done' "$pkg $installed is the newest"
  elif [[ -z $builder || $builder == root ]]; then
    step_end skipped "$pkg $latest is out, but building it needs a normal user. Update it with your AUR helper (paru -S $pkg)."
  else
    home=$(getent passwd "$builder" | cut -d: -f6)
    build=$home/.cache/wapa-box/aur/$pkg
    as_builder() { runuser -u "$builder" -- env HOME="$home" GIT_TERMINAL_PROMPT=0 "$@"; }
    ok=false
    rm -rf -- "$build"
    if as_builder mkdir -p "$build" && as_builder git clone -q --depth 1 "https://aur.archlinux.org/$pkg.git" "$build"; then
      mapfile -t deps < <(cd "$build" && as_builder makepkg --printsrcinfo | sed -nE 's/^[[:space:]]*(make|check)?depends = //p')
      if (( ${#deps[@]} == 0 )) || pacman -S --needed --noconfirm --asdeps --noprogressbar --color never "${deps[@]}"; then
        if (cd "$build" && as_builder makepkg --noconfirm --nocolor); then
          file=$(find "$build" -maxdepth 1 -name "$pkg-[0-9]*.pkg.tar.*" ! -name '*.sig' | sort | tail -n 1)
          if [[ -n $file ]] && pacman -U --noconfirm --noprogressbar --color never "$file"; then ok=true; fi
        fi
      else
        echo "A build dependency isn't in the repos; it may be in the AUR."
      fi
    fi
    rm -rf -- "$build"
    if $ok; then
      changed+=("$pkg")
      step_end 'done' "Updated $pkg to $latest"
    else
      step_end failed "Building $pkg $latest failed (see above). Your AUR helper can try: paru -S $pkg"
    fi
  fi
fi

# ---------- Restarts ----------

# Running programs keep the old files until they restart. nginx goes last: it serves this page.
# (install.sh restarts what of wapa-box's own needs it.)
if [[ $MODE == all ]]; then
  step "Restart services"
  declare -A restart=()
  for p in "${changed[@]}"; do
    case $p in
      jellyfin-*) restart[jellyfin.service]=1 ;;
      aspnet-runtime*|dotnet-runtime*) restart[jellyfin.service]=1; restart[shoko-server.service]=1 ;;
      transmission-cli) restart[transmission.service]=1; restart[transmission-daemon.service]=1 ;;
      nodejs*) restart[jellyseerr.service]=1; restart[seerr.service]=1 ;;
      jellyseerr|seerr) restart[$p.service]=1 ;;
      nginx|nginx-mainline) restart[nginx.service]=1 ;;
    esac
  done
  done_list=()
  for svc in jellyfin.service shoko-server.service transmission.service transmission-daemon.service jellyseerr.service seerr.service nginx.service; do
    if [[ -z ${restart[$svc]:-} ]] || ! systemctl is-active --quiet "$svc"; then continue; fi
    echo "Restarting $svc"
    if systemctl restart "$svc"; then done_list+=("${svc%.service}"); else failed=true; echo "$svc didn't restart"; fi
  done
  if (( ${#done_list[@]} )); then step_end 'done' "Restarted ${done_list[*]}"; else step_end 'done' "Nothing needed a restart"; fi
fi

# ---------- Check again ----------

step "Check for updates"
if "$CHECK"; then step_end 'done' "The list of updates is current"; else step_end failed "The update check failed (see above)."; fi
# Graphics drivers may have changed too. (After a kernel update, the restart settles it.)
if [[ $MODE == all ]]; then "$GPU" probe >/dev/null 2>&1 || true; fi

if [[ ! -d $MODULES/$(uname -r) ]]; then
  printf '\nA new kernel was installed. Restart the server to start using it.\n'
fi
if $failed; then
  printf '\n==== Finished with problems at %s\n' "$(date -Is)"
  write_status failed
  exit 1
fi
printf '\n==== Finished at %s\n' "$(date -Is)"
write_status 'done'
