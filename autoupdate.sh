#!/usr/bin/env bash
# Updates wapa-box by itself, when the System page's automatic updates setting says so. Only
# wapa-box: Arch packages, Shoko Server, and Jellyseerr wait for "Run all updates". install.sh
# installs this as /usr/lib/wapa-box/autoupdate, run as root every 15 minutes by
# wapa-box-autoupdate.timer; the setting decides whether a run does anything. A run:
#   1. fetches the followed branch as the clone's owner (like check-updates.sh), and stops when
#      there is nothing new;
#   2. only moves forward: if the clone has changes of its own, or went its own way, it stops and
#      says so (it never merges, and never throws work away);
#   3. waits until GitHub's tests of the new version have passed, and skips a version whose
#      tests failed;
#   4. stops if the new version needs Arch packages that aren't installed (a system update first);
#   5. waits while someone is watching (it asks Jellyfin, with the key ./setup.sh jellyfin made);
#   6. updates (git merge --ff-only, then system-update wapa), checks that everything answers,
#      and if something doesn't, goes back to the version before and installs that again.
# What happened goes to /var/lib/wapa-box/autoupdate.json, which the System page shows and the
# bell announces (nginx serves it to Jellyfin admins only), and to /var/log/wapa-box/autoupdate.log.
#
# The setting is /var/lib/wapa-box/auto-update.json, written by the System page through
# system-trigger.sh: {"mode": "off" | "nightly" | "asap", "hour": 0-23, "requireChecks": true|false}.
# No file means off.
#   autoupdate health   only the checks of step 6 (for repair.sh): nothing printed when all is
#                       well, else the first problem, and a failing status
#   WAPA_SRC   the wapa-box git clone (install.sh sets it)
# The other WAPA_ variables below point it elsewhere, for the tests.
set -uo pipefail

STATE=${WAPA_STATE:-/var/lib/wapa-box}
SETTING=$STATE/auto-update.json
OUT=$STATE/autoupdate.json
LOG=${WAPA_AUTOUPDATE_LOG:-/var/log/wapa-box/autoupdate.log}
SRC=${WAPA_SRC:-}
CONF=${WAPA_CONF:-/etc/wapa-box.conf}
JF=${WAPA_JF:-http://127.0.0.1:8096}
JF_KEY=${WAPA_JF_KEY:-/etc/wapa-box-jellyfin.key}
GITHUB=${WAPA_GITHUB_API:-https://api.github.com}
UPDATE=${WAPA_SYSTEM_UPDATE:-/usr/lib/wapa-box/system-update}
LOCK=${WAPA_LOCK:-/run/wapa-box-update.lock}
TRIES=${WAPA_HEALTH_TRIES:-6}   # health checks after an update, WAIT seconds apart
WAIT=${WAPA_HEALTH_WAIT:-10}
# A new commit with no test results yet may just be too new: GitHub starts its tests within
# minutes. After an hour with none, there are none.
YOUNG=3600

# ---------- Helpers ----------

log() { printf '%s  %s\n' "$(date -Is)" "$*"; }

# Commands as the clone's owner, so git's files stay theirs and their GitHub sign-in is used.
owner=
run_as_owner() {
  if [[ $owner == "$(id -un)" ]]; then "$@"; else runuser -u "$owner" -- "$@"; fi
}
as_owner() { run_as_owner env GIT_TERMINAL_PROMPT=0 git -C "$SRC" "$@"; }

# The report for the System page: this run's result, on top of what earlier runs left that still
# matters (the last update, a version that was undone, the latest notice). notice is for the
# bell: it shows once per id, so a problem that stays is told about once.
notice=null
extra='{}'
tell() {
  notice=$(jq -n --arg id "$1" --arg t "$2" --arg x "$3" --arg at "$(date -Is)" '{id: $id, title: $t, text: $x, at: $at}')
}
report() {
  local prev
  prev=$(jq -c 'if type == "object" then . else {} end' "$OUT" 2>/dev/null) || prev=
  [[ -n $prev ]] || prev='{}'
  jq -n --argjson prev "$prev" --argjson extra "$extra" --argjson notice "$notice" \
    --arg checked "$(date -Is)" --arg result "$1" --arg message "$2" \
    --arg branch "${branch:-}" --arg from "${head:-}" --arg to "${target:-}" \
    '$prev + $extra + {checked: $checked, result: $result, message: $message, branch: $branch, from: $from, to: $to}
     + (if $notice != null and $prev.notice.id != $notice.id then {notice: $notice} else {} end)' \
    > "$OUT.new" && chmod 644 "$OUT.new" && mv -f -- "$OUT.new" "$OUT"
  log "$1: $2"
}

# owner/name on GitHub, from the clone's origin.
github_repo() {
  local url
  url=$(as_owner config --get remote.origin.url) || return 1
  url=${url%/}
  url=${url%.git}
  [[ $url =~ github\.com[:/]([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)$ ]] || return 1
  printf '%s/%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
}

# GitHub's verdict on a commit: passed, failed, pending, or unknown (no access, or no tests). It
# reads both kinds GitHub has: check runs (GitHub Actions) and commit statuses (other CI). A
# private repository needs the owner's GitHub sign-in: the GitHub CLI's (gh auth login), if any.
checks() {
  local sha=$1 repo token runs statuses young=false
  repo=$(github_repo) || { echo unknown; return; }
  token=$(run_as_owner gh auth token 2>/dev/null) || token=
  # The token goes through a private file rather than the command line.
  {
    echo 'X-GitHub-Api-Version: 2022-11-28'
    if [[ -n $token ]]; then echo "Authorization: Bearer $token"; fi
  } > "$TMP/github"
  gh_api() { curl -fsS --max-time 20 -H 'Accept: application/vnd.github+json' -H "@$TMP/github" "$GITHUB/repos/$repo$1" 2>/dev/null; }
  runs=$(gh_api "/commits/$sha/check-runs?per_page=100") || runs=
  statuses=$(gh_api "/commits/$sha/status") || statuses=
  if [[ -z $runs && -z $statuses ]]; then echo unknown; return; fi
  if (( $(date +%s) - $(as_owner log -1 --format=%ct "$sha") < YOUNG )); then young=true; fi
  jq -rn --argjson runs "${runs:-null}" --argjson st "${statuses:-null}" --argjson young "$young" '
    [$runs.check_runs[]?] as $r | [$st.statuses[]?] as $s |
    if ($r | length) + ($s | length) == 0 then (if $young then "pending" else "unknown" end)
    elif any($r[]; .status == "completed" and (.conclusion | IN("failure", "cancelled", "timed_out", "action_required", "startup_failure", "stale")))
      or any($s[]; .state == "failure" or .state == "error") then "failed"
    elif any($r[]; .status != "completed") or any($s[]; .state == "pending") then "pending"
    else "passed" end' 2>/dev/null || echo unknown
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

# How many are watching something right now, by Jellyfin's sessions. Fails when Jellyfin can't say.
watching() {
  printf 'Authorization: MediaBrowser Client="wapa-box", Device="autoupdate", DeviceId="wapa-box-autoupdate", Version="1", Token="%s"\n' \
    "$(tr -d '[:space:]' < "$JF_KEY")" > "$TMP/jellyfin"
  curl -fsS --max-time 15 -H "@$TMP/jellyfin" "$JF/Sessions?activeWithinSeconds=900" 2>/dev/null |
    jq -e '[.[] | select(.NowPlayingItem != null)] | length'
}

# curl prints 000 and fails when nothing answers; that is an answer here.
http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@" || true; }

# The first thing that doesn't work after an update, or nothing.
health_problem() {
  local svc port base code
  if ! nginx -t -q >/dev/null 2>&1; then echo "nginx rejects its configuration"; return 1; fi
  for svc in nginx.service wapa-box-auth.service wapa-box-trigger.socket wapa-box-access.socket; do
    if ! systemctl is-active --quiet "$svc"; then echo "$svc isn't running"; return 1; fi
  done
  port=$(sed -n 's/^PORT=//p' "$CONF" 2>/dev/null | tail -n 1)
  base=${WAPA_LOCAL:-http://127.0.0.1:${port:-8080}}
  code=$(http_code "$base/")
  if [[ $code != 200 ]]; then echo "wapa-box doesn't answer on its port (got $code)"; return 1; fi
  code=$(http_code "$base/auth/2fa")
  if [[ $code != 401 ]]; then echo "the sign-in service doesn't answer (got $code)"; return 1; fi
  code=$(http_code "$JF/System/Info/Public")
  if [[ $code != 200 ]]; then echo "Jellyfin doesn't answer (got $code)"; return 1; fi
}
# A few tries, since services take a moment to start again. Sets why.
why=
healthy() {
  local i
  for (( i = 1; ; i++ )); do
    if why=$(health_problem); then return 0; fi
    if (( i >= TRIES )); then return 1; fi
    sleep "$WAIT"
  done
}

# Installs what the clone has now, with the System page's own updater (wapa-box only, no pull),
# and adds its output to this log.
install_now() {
  local rc
  WAPA_NO_PULL=1 WAPA_UPDATE_LOCKED=1 WAPA_UPDATE_BY=auto "$UPDATE" wapa
  rc=$?
  sed 's/^/   | /' "$STATE/system-update.log" 2>/dev/null
  return "$rc"
}

# ---------- A run ----------

main() {
  local mode hour require state n need short subject old_short back problem
  mode=$(jq -r '.mode // "off"' "$SETTING" 2>/dev/null)
  hour=$(jq -r '.hour // 4' "$SETTING" 2>/dev/null)
  require=$(jq -r '.requireChecks != false' "$SETTING" 2>/dev/null)
  [[ $mode =~ ^(off|nightly|asap)$ ]] || mode=off
  [[ $hour =~ ^([0-9]|1[0-9]|2[0-3])$ ]] || hour=4
  [[ $require == false ]] || require=true
  if [[ $mode == off ]]; then return 0; fi
  if [[ $mode == nightly ]] && (( 10#${WAPA_HOUR_NOW:-$(date +%H)} != hour )); then return 0; fi
  # An update from the System page is running; the next run looks again.
  if ! flock -n "$LOCK" true 2>/dev/null; then log "Another update is running"; return 0; fi

  if [[ -z $SRC || ! -d $SRC/.git ]]; then
    report failed "The wapa-box folder isn't known. Run sudo ./install.sh in your clone once."
    return 1
  fi
  owner=$(stat -c %U "$SRC")
  branch=$(as_owner rev-parse --abbrev-ref HEAD 2>/dev/null)
  if [[ -z $branch || $branch == HEAD ]]; then
    tell "auto:no-branch" "Automatic updates stopped" "The wapa-box clone isn't on a branch, so there is nothing to follow. Check it out on main again: git -C $SRC switch main"
    report stopped "The clone in $SRC isn't on a branch."
    return 0
  fi
  if ! as_owner fetch -q origin "$branch"; then
    report failed "Couldn't fetch $branch from GitHub (as $owner). It tries again later."
    return 1
  fi
  head=$(as_owner rev-parse HEAD)
  target=$(as_owner rev-parse "origin/$branch")
  if [[ $head == "$target" ]] || as_owner merge-base --is-ancestor "$target" HEAD; then
    report up-to-date "wapa-box is up to date."
    return 0
  fi
  short=${target:0:7}
  subject=$(as_owner log -1 --format=%s "$target")

  # Only forward, and only over a clean clone: nothing of the owner's is merged or thrown away.
  if ! as_owner merge-base --is-ancestor HEAD "$target"; then
    tell "auto:diverged:$head:$target" "Automatic updates stopped" \
      "The wapa-box clone in $SRC has commits GitHub's $branch doesn't, so it can't just move forward. Sort it out there (git status), then it carries on."
    report stopped "The clone and GitHub's $branch went separate ways."
    return 0
  fi
  if [[ -n $(as_owner status --porcelain --untracked-files=no) ]]; then
    tell "auto:changed:$head:$target" "Automatic updates stopped" \
      "Files in the wapa-box clone in $SRC were changed by hand, and an update would mix them in. Commit or undo them (git status), then it carries on."
    report stopped "The clone in $SRC has changes of its own."
    return 0
  fi
  if [[ $target == "$(jq -r '.bad // empty' "$OUT" 2>/dev/null)" ]]; then
    report skipped "$short was tried and undone. It waits for a newer version."
    return 0
  fi

  state=$(checks "$target")
  case $state in
    pending)
      report waiting "GitHub's tests for $short are still running. It tries again later."
      return 0 ;;
    failed)
      tell "auto:checks-failed:$target" "wapa-box update skipped" "GitHub's tests failed for $short ($subject), so it isn't installed. It waits for a newer version."
      report skipped "GitHub's tests failed for $short."
      return 0 ;;
    unknown)
      if $require; then
        tell "auto:checks-unknown" "Automatic updates are waiting" \
          "GitHub's test results for wapa-box can't be read (no access to the repository, or no tests), and the setting asks for passing tests. Update from the System page, or untick that setting."
        report waiting "GitHub's test results for $short can't be read, and passing tests are required."
        return 0
      fi
      log "GitHub's test results for $short can't be read; the setting doesn't require them" ;;
  esac

  need=$(missing_packages "$target")
  if [[ -n $need ]]; then
    tell "auto:packages:$target" "wapa-box needs a system update first" "The new version ($short) needs packages that aren't installed: $need. Run all updates on the System page."
    report stopped "$short needs packages that aren't installed: $need."
    return 0
  fi

  if [[ -r $JF_KEY ]]; then
    if ! n=$(watching); then
      tell "auto:watch-unknown" "Automatic updates are waiting" \
        "Jellyfin doesn't say who is watching, so wapa-box waits rather than interrupt anyone. If its key was removed, ./setup.sh jellyfin makes a new one."
      report waiting "Couldn't ask Jellyfin who is watching. It tries again later."
      return 0
    fi
    if (( n > 0 )); then
      report waiting "Someone is watching ($n playing). It tries again later."
      return 0
    fi
  else
    log "No Jellyfin key ($JF_KEY), so it can't tell whether anyone is watching"
  fi

  # From here on this is the update that runs: the System page shows it, and waits for it.
  exec 9>"$LOCK"
  if ! flock -n 9; then report waiting "Another update started. It tries again later."; return 0; fi
  log "Updating $branch from ${head:0:7} to $short ($subject)"
  if ! as_owner merge -q --ff-only "$target"; then
    tell "auto:merge:$target" "wapa-box update failed" "git couldn't move the clone in $SRC forward to $short. Nothing was changed; see /var/log/wapa-box/autoupdate.log."
    report failed "git couldn't move the clone forward to $short."
    return 1
  fi
  if install_now && healthy; then
    extra=$(jq -n --arg at "$(date -Is)" --arg from "$head" --arg to "$target" --arg s "$subject" \
      '{updated: {at: $at, from: $from, to: $to, subject: $s}, bad: null}')
    tell "auto:updated:$target" "wapa-box updated" "Now at $short: $subject"
    report updated "Updated to $short ($subject)."
    return 0
  fi
  problem=${why:-the installer stopped}
  log "After the update, $problem. Going back to ${head:0:7}"

  # Back to the version before: the clone first (only here does anything reset it), then that
  # version installed again, without pulling.
  old_short=${head:0:7}
  back="and it works again"
  if ! as_owner reset -q --hard "$head"; then
    back="but git couldn't go back. Sort it out in $SRC, then run sudo ./install.sh"
  elif ! install_now || ! healthy; then
    back="but ${why:-the installer stopped} there too. ./setup.sh check can help"
  fi
  extra=$(jq -n --arg to "$target" '{bad: $to}')
  tell "auto:rollback:$target" "wapa-box update undone" "$short ($subject) was installed, but then $problem. It went back to $old_short, $back."
  report rolled-back "$short didn't work, so it went back to $old_short, $back."
  return 1
}

# autoupdate health: only the checks above (a few tries), for the System page's Repair (repair.sh).
# Prints nothing when everything answers, or the first thing that doesn't; changes nothing.
if [[ ${1:-} == health ]]; then
  if healthy; then exit 0; fi
  printf '%s\n' "$why"
  exit 1
fi

mkdir -p "$STATE" "$(dirname "$LOG")"
exec >>"$LOG" 2>&1
TMP=$(mktemp -d)
trap 'rm -rf -- "$TMP"' EXIT
# The whole script is read before it runs, so an update that replaces it mid-run changes nothing.
main "$@"
exit
