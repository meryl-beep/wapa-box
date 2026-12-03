#!/usr/bin/env bash
# Repairs a wapa-box that stopped working right, for the System page's Repair button: no terminal,
# no questions. install.sh installs this as /usr/lib/wapa-box/repair, run as root by
# wapa-box-repair.service, which the page starts through wapa-box-trigger.socket (POST /repair).
#   1. install.sh again with the saved settings (/etc/wapa-box.conf) and no git pull: it puts back
#      file modes, services, the web server's site, the TV screen's lockdown, and the rest.
#   2. setup.sh's steps that are safe to repeat, as the admin who owns the wapa-box folder, with
#      no questions: Jellyfin (signed in with wapa-box's own Jellyfin key), Shoko, Jellyseerr's
#      link to Jellyfin, and Automation. A step that needs a password the box doesn't keep is
#      skipped and listed as "needs you", never failed. The page can send the admin's Jellyfin
#      password once (for Jellyseerr's link): system-trigger.sh leaves it in a root-only file
#      under /run, which this reads and deletes at once; it goes to setup.sh in a private answers
#      file only, never on a command line or into a log.
#   3. Services that should run and don't are started again, then the same checks the automatic
#      update makes (autoupdate.sh health): the web server, the sign-in service, Jellyfin.
# Progress and the result go to /var/lib/wapa-box/repair.json (no secrets), the output to
# repair.log (root only); system-trigger.sh hands both to the page (GET /repair).
# One at a time, and never during an update: it holds /run/wapa-box-update.lock while it runs.
#
#   WAPA_SRC   the wapa-box git clone (install.sh sets it)
#   WAPA_REPAIR_BY  who pressed the button, for the page
# The other WAPA_ variables below point it elsewhere, for the tests.
set -uo pipefail
umask 022   # what it writes for others (settings, the TV's policy) must be readable by them

STATE=${WAPA_STATE:-/var/lib/wapa-box}
OUT=$STATE/repair.json
LOG=${WAPA_REPAIR_LOG:-$STATE/repair.log}
SRC=${WAPA_SRC:-}
CONF=${WAPA_CONF:-/etc/wapa-box.conf}
LOCK=${WAPA_LOCK:-/run/wapa-box-update.lock}
LOGIN=${WAPA_REPAIR_LOGIN:-/run/wapa-box-repair/login}
SUDOERS=${WAPA_REPAIR_SUDOERS:-/etc/sudoers.d/90-wapa-box-repair}
HEALTH=${WAPA_HEALTH:-/usr/lib/wapa-box/autoupdate}
STEP_TIMEOUT=${WAPA_STEP_TIMEOUT:-30m}
BY=${WAPA_REPAIR_BY:-page}
# What should run, in plain words for the page: service|label. Only the ones installed count.
SERVICES=(
  "nginx|Web server" "wapa-box-auth|Sign-in service" "jellyfin|Jellyfin" "seerr|Requests (Jellyseerr)"
  "jellyseerr|Requests (Jellyseerr)" "shoko-server|Shoko (anime)" "transmission|Downloads (Transmission)"
  "transmission-daemon|Downloads (Transmission)" "sonarr|Sonarr" "radarr|Radarr" "prowlarr|Prowlarr"
  "wapa-box-vpn|VPN for downloads" "greetd|TV screen"
)

started=$(date -Is)
steps='[]'      # [{id, name, state: running|done|skipped|failed|needs, detail}]
needs='[]'      # [{id, title, text, password, steps: [names]}]
services='[]'   # [{name, label, state}]
problem=''      # the first thing that still doesn't work, in a few words
failed=false

write_status() {
  local state=$1 finished=''
  if [[ $state != running ]]; then finished=$(date -Is); fi
  mkdir -p "$STATE"
  jq -n --arg state "$state" --arg started "$started" --arg finished "$finished" --arg by "$BY" \
    --argjson steps "$steps" --argjson needs "$needs" --argjson services "$services" --arg problem "$problem" \
    '{state: $state, started: $started, finished: ($finished | select(. != "") // null), by: $by,
      steps: $steps, needs: $needs, services: $services, problem: ($problem | select(. != "") // null)}' \
    > "$OUT.new" && chmod 644 "$OUT.new" && mv -f -- "$OUT.new" "$OUT"
}
step() {   # id, name
  printf '\n== %s ==\n' "$2"
  steps=$(jq --arg i "$1" --arg n "$2" '. + [{id: $i, name: $n, state: "running", detail: ""}]' <<<"$steps")
  write_status running
}
step_end() {   # state, detail
  printf '%s\n' "$2"
  steps=$(jq --arg s "$1" --arg d "$2" '.[-1] += {state: $s, detail: $d}' <<<"$steps")
  if [[ $1 == failed ]]; then failed=true; fi
  write_status running
}
# Something only the owner can do; the same one from several steps shows once, naming them all.
need() {   # id, title, text, password (true|false), step name
  needs=$(jq --arg i "$1" --arg t "$2" --arg x "$3" --argjson p "$4" --arg s "$5" '
    if any(.[]; .id == $i) then map(if .id == $i then .steps += [$s] | .steps |= unique else . end)
    else . + [{id: $i, title: $t, text: $x, password: $p, steps: [$s]}] end' <<<"$needs")
}
saved() { sed -n "s/^$1=//p" "$CONF" 2>/dev/null | tail -n 1; }
installed() { systemctl cat "$1.service" >/dev/null 2>&1; }

# ---------- 1. install.sh ----------

reinstall() {
  local flags=()
  step install "Settings and services"
  if [[ -z $SRC || ! -f $SRC/install.sh ]]; then
    step_end failed "The wapa-box folder isn't known here, so it can't be set up again. On the server, in the wapa-box folder: sudo ./install.sh"
    return 1
  fi
  # As system-update.sh runs it: install.sh remembers every choice in wapa-box.conf. Transmission
  # is named again so its settings are put back; Shoko isn't, which would move it to a newer release.
  if [[ $(saved TR_URL) == http://127.0.0.1:9091 ]] && pacman -Q transmission-cli >/dev/null 2>&1; then
    flags+=(--with-transmission)
  fi
  if WAPA_NO_PULL=1 WAPA_WIZARD=1 WAPA_UNATTENDED=1 bash "$SRC/install.sh" "${flags[@]}"; then
    step_end 'done' "Set up again: settings, file permissions, services, the web server, and the TV screen"
  else
    step_end failed "The installer stopped (its own log is /var/log/wapa-box/install.log)."
  fi
}

# ---------- 2. setup.sh's steps ----------

owner='' home='' priv=''
# shellcheck disable=SC2317  # run by the EXIT trap
cleanup() {
  rm -f -- "$SUDOERS"
  if [[ -n $priv ]]; then
    shred -u -- "$priv/answers" 2>/dev/null
    rm -rf -- "$priv"
  fi
  rm -f -- "$LOGIN"
}
trap cleanup EXIT

as_owner() {
  if [[ $owner == "$(id -un)" ]]; then env -C "$home" HOME="$home" TERM=dumb "$@"
  else runuser -u "$owner" -- env -C "$home" HOME="$home" TERM=dumb "$@"; fi
}

# The answers setup.sh takes instead of asking (see preset in setup.sh). Only what's safe to
# repeat: nothing new is installed, nothing is moved, and the TV isn't restarted.
write_answers() {
  local user='' pw=''
  if [[ -s $LOGIN ]]; then
    { IFS= read -r user; IFS= read -r pw; } < "$LOGIN"
    rm -f -- "$LOGIN"
  fi
  {
    printf '%s\t%s\n' "Jellyfin needs its first-run setup" 1 "Set up Shoko now?" y \
      "Set up Sonarr, Radarr, and Prowlarr?" n "Add Recyclarr" n "Also Recyclarr" n \
      "Let Shoko rename and move files" n "Install NVIDIA's driver now?" n "Restart now?" n \
      "Your email, for your Jellyseerr account" ""
    if [[ -n $user && -n $pw ]]; then printf '%s\t%s\n' "Jellyfin admin username" "$user" "Password for $user" "$pw"; fi
  } | as_owner tee "$priv/answers" >/dev/null
  if [[ -n $user && -n $pw ]]; then echo "Signs in to Jellyfin as $user (the password from the page; it isn't kept)"; fi
}

# A setup.sh step that stopped for a password says "No answer was given for: <question>".
needs_from() {   # question, step name, step id
  local q=$1 name=$2
  case $q in
    "Admin password"*|"Same password again"*|"Server name"*)
      need jellyfin-setup "Finish Jellyfin's first-run setup" \
        "Jellyfin hasn't been given its admin account yet. Open Jellyfin's own page (port 8096 on this server) on a computer at home, follow its setup, then press Repair again." false "$name" ;;
    "Password for"*|"Jellyfin admin username"*)
      need jellyfin-password "Your Jellyfin password, once" \
        "wapa-box doesn't keep your Jellyfin password, and this part needs it once to connect things to Jellyfin. Type it below and press Repair again. It's used for this repair only." true "$name" ;;
    "Shoko"*|"AniDB"*)
      need shoko-setup "Set up Shoko" \
        "Shoko (for anime) hasn't been set up yet. It needs a user of its own and your AniDB account. Open Shoko's page (port 8111 on this server) on a computer at home and follow its setup, then press Repair again." false "$name" ;;
    *)
      need "ask:$3" "$name needs an answer" \
        "It stopped at a question it can't answer by itself: \"$q\". Ask whoever set up this server to run ./setup.sh $3 on it." false "$name" ;;
  esac
}

uncolor() { sed 's/\x1b\[[0-9;]*m//g'; }

setup_step() {   # id, name; the step's output goes in the log
  local id=$1 name=$2 out rc=0 q
  step "$id" "$name"
  out=$(as_owner timeout "$STEP_TIMEOUT" env WAPA_ANSWERS="$priv/answers" WAPA_REPAIR=1 bash "$SRC/setup.sh" "$id" 2>&1 </dev/null) || rc=$?
  out=$(uncolor <<<"$out")
  printf '%s\n' "$out"
  q=$(sed -n 's/.*No answer was given for: //p' <<<"$out" | tail -n 1)
  if [[ -n $q ]]; then
    needs_from "$q" "$name" "$id"
    step_end needs "Needs you: see below"
  elif (( rc == 124 )); then
    step_end failed "It took too long and was stopped."
  elif (( rc )); then
    # setup.sh says why on its "error:" line; otherwise its last words.
    q=$(sed -n 's/^error: //p' <<<"$out" | tail -n 1)
    [[ -n $q ]] || q=$(grep -v '^[[:space:]]*$' <<<"$out" | tail -n 1 | sed 's/^[[:space:]:x!+]*//')
    step_end failed "${q:-It stopped.}"
  else
    local warns
    warns=$(grep -cE '^ +! ' <<<"$out" || true)
    if (( warns )); then step_end 'done' "Done, with $warns thing$( (( warns == 1 )) || echo s) worth a look in the details"
    else step_end 'done' "Works"; fi
  fi
}

resetup() {
  if [[ -z $SRC || ! -f $SRC/setup.sh ]]; then return 0; fi
  owner=$(stat -c %U -- "$SRC")
  if [[ -z $owner || $owner == root || $owner == UNKNOWN ]]; then
    step jellyfin "Jellyfin and the apps"
    step_end skipped "The wapa-box folder belongs to root, so the apps' setup can't run for anyone. Nothing else changed."
    return 0
  fi
  home=$(getent passwd "$owner" | cut -d: -f6)
  [[ -n $home && -d $home ]] || home=$SRC
  # sudo without a password for this run only, as first boot does (removed however this ends).
  if [[ $owner != "$(id -un)" ]]; then
    printf '%s ALL=(ALL:ALL) NOPASSWD: ALL\n' "$owner" > "$SUDOERS.tmp" && chmod 440 "$SUDOERS.tmp" && mv -f -- "$SUDOERS.tmp" "$SUDOERS"
  fi
  priv=$(as_owner mktemp -d)
  chmod 700 -- "$priv"
  write_answers

  setup_step jellyfin "Jellyfin"
  if installed shoko-server; then setup_step shoko "Shoko (anime)"
  else step shoko "Shoko (anime)"; step_end skipped "Not installed"; fi
  if [[ -n $(saved SEERR_URL) ]]; then setup_step seerr "Requests (Jellyseerr)"
  else step seerr "Requests (Jellyseerr)"; step_end skipped "Not installed"; fi
  if installed sonarr && installed radarr && installed prowlarr; then setup_step arr "Automation (Sonarr, Radarr, Prowlarr)"
  else step arr "Automation (Sonarr, Radarr, Prowlarr)"; step_end skipped "Not installed"; fi

  rm -f -- "$SUDOERS"
  shred -u -- "$priv/answers" 2>/dev/null
  rm -rf -- "$priv"
  priv=''
}

# ---------- 3. Services, and the checks ----------

service_list() {   # name<TAB>label<TAB>state, for the installed ones
  local s name label seen=' '
  for s in "${SERVICES[@]}"; do
    name=${s%%|*} label=${s#*|}
    installed "$name" || continue
    [[ $seen != *" $label "* ]] || continue
    if [[ $name == greetd && ! -e /usr/lib/wapa-box/kiosk ]]; then continue; fi
    seen+="$label "
    printf '%s\t%s\t%s\n' "$name" "$label" "$(systemctl is-active "$name.service" 2>/dev/null || true)"
  done
}

check() {
  local name label st restarted=() still=() why
  step health "Check that everything answers"
  # What should run and doesn't (enabled, or wanted by something enabled) gets one more start.
  while IFS=$'\t' read -r name label st; do
    [[ -n $name && $st != active ]] || continue
    if systemctl is-enabled --quiet "$name.service" 2>/dev/null; then
      echo "Starting $name again ($st)"
      if systemctl restart "$name.service" && sleep 3 && systemctl is-active --quiet "$name.service"; then restarted+=("$label")
      else still+=("$label"); fi
    fi
  done < <(service_list)
  services=$(service_list | jq -R -s '[split("\n")[] | select(length > 0) | split("\t") | {name: .[0], label: .[1], state: .[2]}]')
  if why=$("$HEALTH" health 2>&1); then
    if (( ${#still[@]} )); then
      problem="$(printf '%s, ' "${still[@]}" | sed 's/, $//') didn't start"
      step_end failed "wapa-box answers, but $problem. The details below say why."
    elif (( ${#restarted[@]} )); then
      step_end 'done' "Everything answers. Started again: $(printf '%s, ' "${restarted[@]}" | sed 's/, $//')"
    else
      step_end 'done' "Everything answers"
    fi
  else
    problem=$(tail -n 1 <<<"$why")
    problem=${problem:-"something doesn't answer"}
    step_end failed "Still not working: $problem."
  fi
}

main() {
  mkdir -p "$STATE"
  exec 9>"$LOCK"
  if ! flock -n 9; then echo "An update or a repair is running; try again when it's done." >&2; exit 1; fi
  # The previous repair's output stays one run longer, as repair.log.1.
  if [[ -s $LOG ]]; then mv -f -- "$LOG" "$LOG.1"; fi
  : > "$LOG"
  chmod 600 "$LOG"
  exec >>"$LOG" 2>&1
  printf '==== %s  repair (by %s)\n' "$started" "$BY"
  write_status running
  reinstall
  resetup
  check
  if $failed; then
    printf '\n==== Finished with problems at %s\n' "$(date -Is)"
    write_status failed
    return 1
  fi
  printf '\n==== Finished at %s\n' "$(date -Is)"
  write_status 'done'
}

# The whole script is read before it runs, so install.sh replacing it mid-run changes nothing.
main "$@"
exit
