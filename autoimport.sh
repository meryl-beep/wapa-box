#!/usr/bin/env bash
# Imports finished downloads that Sonarr and Radarr don't know about into the right library,
# renamed by Sonarr or Radarr. Requests go through Sonarr and Radarr, which import by themselves;
# wapa-box's own Nyaa search and "add link" hand magnets straight to Transmission, so those files
# would otherwise stay in /srv/downloads forever and never show in Anime, Shows, or Movies
# (TEST-NOTES.md, note 18). A run:
#   1. asks Transmission for finished torrents in the downloads folder (not .incomplete), and leaves
#      out the ones Sonarr or Radarr sent there themselves (their queue and history know the
#      torrent's hash) and the ones an earlier run already dealt with (autoimport-state.json);
#   2. asks Sonarr what each one is (/parse). A show Sonarr has is imported. A show it doesn't have
#      is looked up and added only when the name matches exactly one show (its title or one of its
#      other titles, ignoring case and punctuation), unmonitored and with no search, so Sonarr never
#      starts downloading the rest of it. Anime-looking releases ([Group] names, absolute episode
#      numbers, Nyaa) go to the Anime library as Sonarr's anime type; others to Shows;
#   3. otherwise asks Radarr whether it's a movie, the same way (added unmonitored, no search);
#   4. imports with Sonarr's or Radarr's ManualImport in "copy" mode, so the original stays where it
#      is and keeps seeding (they hardlink instead when they can), then checks the files arrived.
# It never deletes or moves a download, never starts, stops, or removes a torrent, and never starts
# a search. What happened goes to /var/lib/wapa-box/autoimport.json, for the System page.
#
# It runs as root, every 10 minutes, from a timer it doesn't install itself. The units it expects:
#
#   /etc/systemd/system/wapa-box-autoimport.service
#     [Unit]
#     Description=Import finished downloads that Sonarr and Radarr don't know about
#     Wants=network-online.target
#     After=network-online.target sonarr.service radarr.service transmission-daemon.service
#     [Service]
#     Type=oneshot
#     Nice=10
#     IOSchedulingClass=idle
#     ExecStart=/usr/lib/wapa-box/autoimport
#     TimeoutStartSec=1h
#
#   /etc/systemd/system/wapa-box-autoimport.timer
#     [Unit]
#     Description=Import finished downloads into the libraries, every 10 minutes
#     [Timer]
#     OnBootSec=5min
#     OnUnitInactiveSec=10min
#     RandomizedDelaySec=1min
#     [Install]
#     WantedBy=timers.target
#
# It needs no Environment= lines on a normal install. It reads:
#   /var/lib/sonarr/config.xml, /var/lib/radarr/config.xml   API keys, ports, URL bases
#   /etc/wapa-box.conf                       TR_URL and DOWNLOAD_DIR, as install.sh saved them
#   /etc/wapa-box-transmission.auth          Transmission's sign-in, when it has one: the
#                                            "Basic ..." line install.sh writes, or user:password
# and writes /var/lib/wapa-box/autoimport.json (the report, 0644) and
# /var/lib/wapa-box/autoimport-state.json (which torrents are dealt with, 0600). Its output goes
# to the journal: journalctl -u wapa-box-autoimport.
#
# Without Sonarr and Radarr (Automation off) a run does nothing and says so. It exits non-zero
# only when it can't run at all (Transmission, or a Sonarr or Radarr that is set up, doesn't
# answer); a download that can't be imported is written down and the run carries on.
#
# The WAPA_ variables point it elsewhere, for the tests:
#   WAPA_STATE  WAPA_CONF  WAPA_LOCK  WAPA_SONARR_XML  WAPA_RADARR_XML  WAPA_SONARR_URL
#   WAPA_RADARR_URL  WAPA_TR_RPC  WAPA_TR_SECRET  WAPA_DOWNLOADS  WAPA_ANIME_DIR  WAPA_SHOWS_DIR
#   WAPA_MOVIES_DIR  WAPA_IMPORT_WAIT (seconds between looks at an import)  WAPA_IMPORT_TRIES
set -euo pipefail

STATE=${WAPA_STATE:-/var/lib/wapa-box}
OUT=$STATE/autoimport.json
MEMORY=$STATE/autoimport-state.json
CONF=${WAPA_CONF:-/etc/wapa-box.conf}
LOCK=${WAPA_LOCK:-/run/wapa-box-autoimport.lock}
SONARR_XML=${WAPA_SONARR_XML:-/var/lib/sonarr/config.xml}
RADARR_XML=${WAPA_RADARR_XML:-/var/lib/radarr/config.xml}
TR_SECRET=${WAPA_TR_SECRET:-/etc/wapa-box-transmission.auth}
ANIME_DIR=${WAPA_ANIME_DIR:-/srv/media/anime}
SHOWS_DIR=${WAPA_SHOWS_DIR:-/srv/media/shows}
MOVIES_DIR=${WAPA_MOVIES_DIR:-/srv/media/movies}
WAIT=${WAPA_IMPORT_WAIT:-5}      # seconds between looks at an import Sonarr or Radarr is running
TRIES=${WAPA_IMPORT_TRIES:-120}  # looks before giving up on it (10 minutes)
KEEP=50          # results kept in the report
MAX_TRIES=3      # runs that may fail on one download before it's left alone
FORGET=$((30 * 86400))  # a dealt-with torrent that's gone from Transmission is forgotten after this

# Titles compared the way people read them: no case, no punctuation, "&" as "and", and a show
# Sonarr calls "Title (2019)" (to tell it from another "Title") still counts as "Title".
JQ_NORM='def norm: ascii_downcase | gsub("&"; "and") | gsub("[^\\p{L}\\p{N}]"; "");
def bare: sub(" *\\(\\d{4}\\)$"; "");'

# ---------- Helpers ----------

say() { printf '%s\n' "$*"; }

# A setting from /etc/wapa-box.conf, or nothing.
conf_get() {
  [[ -r $CONF ]] || return 0
  sed -n "s/^$1=//p" "$CONF" | tail -n 1
}
# A setting from one of the apps' config.xml, or nothing.
xml_get() {
  [[ -r $1 ]] || return 0
  sed -n "s:.*<$2>\(.*\)</$2>.*:\1:p;T;q" "$1"
}
uri() { jq -rn --arg s "$1" '$s | @uri'; }
why() { cat "$TMP/why" 2>/dev/null || true; }

declare -A ARR_URL=()
# Reads an app's key and address from its config.xml. The key goes in a private header file, so
# it stays out of the process list. Fails when the app isn't set up.
arr_setup() {
  local app=$1 xml=$2 url=$3 port=$4 key base
  key=$(xml_get "$xml" ApiKey)
  [[ -n $key ]] || return 1
  port=$(xml_get "$xml" Port | tr -dc '0-9')
  base=$(xml_get "$xml" UrlBase)
  base=${base%/}
  if [[ -n $base && $base != /* ]]; then base=/$base; fi
  ARR_URL[$app]=${url:-http://127.0.0.1:${port:-$4}$base}
  printf 'X-Api-Key: %s\n' "$key" > "$TMP/$app.key"
}

# An app's API (v3, both apps). Prints the answer; when it fails, $TMP/why says why.
#   arr sonarr GET /series        arr sonarr POST /command '{"name": ...}'
arr() {
  local app=$1 method=$2 path=$3 body=${4-} code name=${1^}
  local args=(-sS --max-time 60 -o "$TMP/answer" -w '%{http_code}' -X "$method"
    -H "@$TMP/$app.key" -H 'Content-Type: application/json')
  if [[ -n $body ]]; then args+=(--data-binary "$body"); fi
  if ! code=$(curl "${args[@]}" "${ARR_URL[$app]}/api/v3$path" 2>"$TMP/curl.err"); then
    say "$name doesn't answer at ${ARR_URL[$app]} ($(tr '\n' ' ' < "$TMP/curl.err" | cut -c1-200))" > "$TMP/why"
    return 1
  fi
  if [[ $code != 2?? ]]; then
    say "$name answered $code: $(jq -r 'if type == "array" then map(.errorMessage // .message // empty) | join("; ")
      else .message // .errorMessage // empty end' "$TMP/answer" 2>/dev/null | cut -c1-300)" > "$TMP/why"
    return 1
  fi
  cat "$TMP/answer"
}

# Tidy file names, once per app. Sonarr and Radarr start with renaming off, so what they bring in
# keeps its release name ("Show.S01E03.1080p.WEB-DL-GROUP.mkv"). The first time this sees an app
# with renaming still off, it switches it on, with plain names where the format is still the
# app's own default:
#   Show Title/Season 01/Show Title - S01E03 - Episode Title.mkv       Movie Title (2024).mkv
# and renames what's already in the library. A marker file means it's done once: someone who
# switches renaming off again afterwards keeps it off. Nothing here stops a run if it fails.
tidy_names() {
  local app=$1 mark=$STATE/autoimport-naming.$1 cur new ids
  [[ -e $mark ]] && return 0
  cur=$(arr "$app" GET /config/naming) || return 0
  jq -e 'type == "object" and has("id")' <<<"$cur" >/dev/null 2>&1 || return 0
  if [[ $app == sonarr ]]; then
    if [[ $(jq -r '.renameEpisodes' <<<"$cur") == false ]]; then
      new=$(jq '.renameEpisodes = true
        | (if (.standardEpisodeFormat // "" | test("\\{Quality Full\\}$")) then .standardEpisodeFormat = "{Series Title} - S{season:00}E{episode:00} - {Episode Title}" else . end)
        | (if (.animeEpisodeFormat // "" | test("\\{Quality Full\\}$")) then .animeEpisodeFormat = "{Series Title} - S{season:00}E{episode:00} - {Episode Title}" else . end)
        | (if .seasonFolderFormat == "Season {season}" then .seasonFolderFormat = "Season {season:00}" else . end)' <<<"$cur")
      arr sonarr PUT "/config/naming/$(jq -r .id <<<"$cur")" "$new" >/dev/null || return 0
      ids=$(arr sonarr GET /series | jq -c '[.[].id]') || ids='[]'
      if [[ $ids != '[]' ]]; then arr sonarr POST /command "{\"name\": \"RenameSeries\", \"seriesIds\": $ids}" >/dev/null || true; fi
      say "Sonarr now renames what it brings in (Show Title - S01E03 - Episode Title)."
    fi
  else
    if [[ $(jq -r '.renameMovies' <<<"$cur") == false ]]; then
      new=$(jq '.renameMovies = true
        | (if (.standardMovieFormat // "" | test("\\{Quality Full\\}$")) then .standardMovieFormat = "{Movie Title} ({Release Year})" else . end)' <<<"$cur")
      arr radarr PUT "/config/naming/$(jq -r .id <<<"$cur")" "$new" >/dev/null || return 0
      ids=$(arr radarr GET /movie | jq -c '[.[].id]') || ids='[]'
      if [[ $ids != '[]' ]]; then arr radarr POST /command "{\"name\": \"RenameMovie\", \"movieIds\": $ids}" >/dev/null || true; fi
      say "Radarr now renames what it brings in (Movie Title (2024))."
    fi
  fi
  : > "$mark"
}

# Transmission's RPC. It hands out a session id with a 409 on the first call, to be sent back.
# The answer lands in $TMP/torrents.json.
TR_SID=
tr_rpc() {
  local code _
  for _ in 1 2 3; do
    if ! code=$(curl -sS --max-time 30 -o "$TMP/torrents.json" -D "$TMP/tr.head" -w '%{http_code}' \
        "${TR_AUTH[@]}" -H "X-Transmission-Session-Id: $TR_SID" -H 'Content-Type: application/json' \
        --data-binary "$1" "$TR_RPC" 2>"$TMP/curl.err"); then
      say "Transmission doesn't answer at $TR_RPC" > "$TMP/why"
      return 1
    fi
    case $code in
      409) TR_SID=$(tr -d '\r' < "$TMP/tr.head" | sed -n 's/^[Xx]-[Tt]ransmission-[Ss]ession-[Ii]d: *//p' | tail -n 1) ;;
      401) say "Transmission wants a username and password; put them in $TR_SECRET (as user:password)" > "$TMP/why"; return 1 ;;
      200) jq -e '.result == "success"' "$TMP/torrents.json" >/dev/null 2>&1 && return 0
           say "Transmission said: $(jq -r '.result // empty' "$TMP/torrents.json" 2>/dev/null)" > "$TMP/why"; return 1 ;;
      *) say "Transmission answered $code at $TR_RPC" > "$TMP/why"; return 1 ;;
    esac
  done
  say "Transmission kept asking for a new session id" > "$TMP/why"
  return 1
}

# ---------- What's been done ----------

# The memory: {"HASH": {"outcome", "name", "at", "ts", "tries"}}. Failures are tried again on later
# runs, up to MAX_TRIES; everything else is done for good.
known() {
  jq -e --arg h "$1" --argjson max "$MAX_TRIES" '.[$h] // null | . != null and (.outcome != "failed" or .tries >= $max)' \
    "$TMP/memory" >/dev/null
}

# Writes down one result, in the memory (straight away, so a run that dies half-way doesn't redo
# work) and for the report.
#   record HASH NAME OUTCOME TARGET REASON
record() {
  local hash=$1 name=$2 outcome=$3 target=$4 reason=$5 tries
  tries=$(jq --arg h "$hash" '(.[$h].tries // 0) + 1' "$TMP/memory")
  if [[ $outcome == failed ]] && (( tries >= MAX_TRIES )); then reason="$reason (gave up after $tries tries)"; fi
  jq --arg h "$hash" --arg n "$name" --arg o "$outcome" --arg at "$(date -Is)" --argjson ts "$(date +%s)" \
    --argjson tries "$tries" '.[$h] = {outcome: $o, name: $n, at: $at, ts: $ts, tries: $tries}' \
    "$TMP/memory" > "$TMP/memory.new" && mv -f -- "$TMP/memory.new" "$TMP/memory"
  save_memory
  jq --arg h "$hash" --arg n "$name" --arg o "$outcome" --arg t "$target" --arg r "$reason" --arg at "$(date -Is)" \
    '. + [{hash: $h, name: $n, outcome: $o, target: (if $t == "" then null else $t end),
           reason: (if $r == "" then null else $r end), at: $at}]' \
    "$TMP/results" > "$TMP/results.new" && mv -f -- "$TMP/results.new" "$TMP/results"
  say "$outcome: $name${target:+ -> $target}${reason:+ ($reason)}"
}

save_memory() {
  (umask 077; cp -- "$TMP/memory" "$MEMORY.new") && mv -f -- "$MEMORY.new" "$MEMORY"
}

# The report: this run, on top of earlier runs' results, newest first.
#   write_report RESULT MESSAGE      RESULT: ok, off, or failed
write_report() {
  local prev
  prev=$(jq -c '.items // [] | if type == "array" then . else [] end' "$OUT" 2>/dev/null) || prev='[]'
  [[ -n $prev ]] || prev='[]'
  jq -n --arg checked "$(date -Is)" --arg result "$1" --arg message "$2" --argjson prev "$prev" \
    --slurpfile new "$TMP/results" --argjson keep "$KEEP" \
    '{checked: $checked, result: $result, message: $message, items: (($new[0] | reverse) + $prev)[:$keep]}' \
    > "$OUT.new" && chmod 644 "$OUT.new" && mv -f -- "$OUT.new" "$OUT"
}

die() {
  say "autoimport: $*" >&2
  write_report failed "$*"
  exit 1
}

# ---------- Sonarr or Radarr already has it ----------

declare -A QUEUE=()
# Whether Sonarr or Radarr sent this torrent to Transmission: 0 yes, 1 no, 2 couldn't tell.
tracked() {
  local app=$1 hash=$2 hist
  [[ -n ${ARR_URL[$app]:-} ]] || return 1
  if grep -qxF -- "$hash" <<<"${QUEUE[$app]}"; then return 0; fi
  hist=$(arr "$app" GET "/history?page=1&pageSize=50&downloadId=$hash") || return 2
  # Whether or not this version filters by downloadId itself, only a matching record counts.
  if jq -e --arg h "$hash" 'any(.records[]?; (.downloadId // "" | ascii_upcase) == $h)' <<<"$hist" >/dev/null; then
    return 0
  fi
  return 1
}

# ---------- Shows (Sonarr) ----------

# A quality profile: one with "anime" in its name for anime, one without for the rest; else the
# first.
pick_profile() {
  arr "$1" GET /qualityprofile | jq --argjson a "$2" '
    (if $a then map(select(.name | test("anime"; "i"))) else map(select(.name | test("anime"; "i") | not)) end)[0]
    // .[0] | .id // empty'
}
# Whether the app has this root folder.
has_root() {
  local roots
  roots=$(arr "$1" GET /rootfolder) || return 1
  jq -e --arg r "${2%/}" 'any(.[]; (.path | rtrimstr("/")) == $r)' <<<"$roots" >/dev/null
}

# Finds, or adds, the show a parse names. Sets SID, SERIES_PATH, ADDED; or REASON, and returns
# 1 (not recognised) or 2 (failed).
find_or_add_series() {
  local parse=$1 t=$2 name title plain year found match n anime=false root type profile body added
  name=$(jq -r '.name' <<<"$t")
  title=$(jq -r '.parsedEpisodeInfo.seriesTitle' <<<"$parse")
  plain=$(jq -r '.parsedEpisodeInfo.seriesTitleInfo.titleWithoutYear // empty' <<<"$parse")
  year=$(jq '.parsedEpisodeInfo.seriesTitleInfo.year // 0' <<<"$parse")
  if ! found=$(arr sonarr GET "/series/lookup?term=$(uri "${plain:-$title}")"); then REASON="Sonarr's lookup failed: $(why)"; return 2; fi
  # Only an exact match counts: a show whose title, or one of its other titles, is the name in
  # the release. Two or more different shows matching is a guess, so none is taken.
  match=$(jq -c --arg t "$title" --arg p "$plain" --argjson y "$year" "$JQ_NORM"'
    [ .[]? | select(([.title, (.title // "" | bare)] + [.alternateTitles[]?.title]) | map(select(. != null) | norm)
                    | any(. != "" and (. == ($t | norm) or . == ($p | norm))))
           | select($y == 0 or .year == $y) ] | unique_by(.tvdbId)' <<<"$found")
  n=$(jq length <<<"$match")
  if (( n == 0 )); then REASON="Sonarr knows no show called \"$title\""; return 1; fi
  if (( n > 1 )); then
    REASON="More than one show is called \"$title\" ($(jq -r 'map("\(.title) (\(.year))") | join(", ")' <<<"$match")), so none was picked"
    return 1
  fi
  match=$(jq -c '.[0]' <<<"$match")
  # Sonarr has it already, under another name than the release's.
  if jq -e '(.id // 0) > 0' <<<"$match" >/dev/null; then
    SID=$(jq -r .id <<<"$match"); SERIES_PATH=$(jq -r '.path // empty' <<<"$match"); ADDED=false
    return 0
  fi

  # Anime by the look of the release: a [Group] in front, absolute episode numbers, or from Nyaa;
  # or by what the show is.
  if [[ $name =~ ^\[[^]]+\] ]] || jq -e '(.parsedEpisodeInfo.absoluteEpisodeNumbers // []) | length > 0' <<<"$parse" >/dev/null ||
     jq -e '.nyaa' <<<"$t" >/dev/null || jq -e 'any(.genres[]?; test("^anime$"; "i"))' <<<"$match" >/dev/null; then
    anime=true
  fi
  if $anime; then root=$ANIME_DIR type=anime; else root=$SHOWS_DIR type=standard; fi
  if ! has_root sonarr "$root"; then
    REASON="Sonarr has no library folder $root (Settings, Media Management, Root Folders)"
    return 2
  fi
  if ! profile=$(pick_profile sonarr "$anime") || [[ -z $profile ]]; then REASON="Sonarr has no quality profile: $(why)"; return 2; fi
  # monitor "none" and no searches: Sonarr keeps the show, but never goes looking for the rest of
  # it. The show itself is monitored so later imports of it are kept.
  body=$(jq -c --argjson q "$profile" --arg r "$root" --arg ty "$type" '
    del(.id, .path) + {qualityProfileId: $q, rootFolderPath: $r, seriesType: $ty, seasonFolder: true, monitored: true,
      addOptions: {monitor: "none", searchForMissingEpisodes: false, searchForCutoffUnmetEpisodes: false}}' <<<"$match")
  if ! added=$(arr sonarr POST /series "$body"); then REASON="Sonarr wouldn't add $(jq -r .title <<<"$match"): $(why)"; return 2; fi
  SID=$(jq -r .id <<<"$added"); SERIES_PATH=$(jq -r '.path // empty' <<<"$added"); ADDED=true
  say "Added $(jq -r .title <<<"$added") to Sonarr ($type, $root), not monitored for new episodes"
  # Sonarr fills in the episode list in the background; the import needs it.
  local i
  for (( i = 0; i < TRIES; i++ )); do
    if arr sonarr GET "/episode?seriesId=$SID" | jq -e 'length > 0' >/dev/null 2>&1; then return 0; fi
    sleep "$WAIT"
  done
  REASON="Sonarr added the show but hasn't listed its episodes yet; it tries again next run"
  return 2
}

# Starts an import and waits for it. Sets REASON when it doesn't complete.
run_command() {
  local app=$1 body=$2 cmd id state i
  if ! cmd=$(arr "$app" POST /command "$body"); then REASON="${app^} wouldn't start the import: $(why)"; return 1; fi
  id=$(jq -r '.id // empty' <<<"$cmd")
  [[ -n $id ]] || { REASON="${app^} didn't say which import it started"; return 1; }
  for (( i = 0; i < TRIES; i++ )); do
    if cmd=$(arr "$app" GET "/command/$id"); then
      state=$(jq -r '.status // empty' <<<"$cmd")
      case $state in
        completed) return 0 ;;
        failed|aborted|cancelled|orphaned)
          REASON="${app^}'s import $state: $(jq -r '.message // .exception // "see its log (System, Logs)"' <<<"$cmd" | cut -c1-300)"
          return 1 ;;
      esac
    fi
    sleep "$WAIT"
  done
  REASON="${app^} was still importing after $((TRIES * WAIT)) seconds; it tries again next run"
  return 1
}

# Rejections that mean "don't import this file": samples, and episodes or movies the library has
# in as good a version. Other rejections (Sonarr's guesses about the release) are overruled, since
# the show is known.
SKIP_REJECTION='sample|upgrade|existing|already'

# Imports a download into a show Sonarr has (SID). Sets TARGET, or REASON and returns 1 (already
# in the library) or 2 (failed).
import_series() {
  local path=$1 cands files body eps missing
  # Without seriesId: with it, Sonarr scans the show's folder, which a just-added show doesn't
  # have yet, and fails. Each file comes back with the show and episodes Sonarr matched it to.
  if ! cands=$(arr sonarr GET "/manualimport?folder=$(uri "$path")&filterExistingFiles=false"); then
    REASON="Sonarr couldn't look at $path: $(why)"; return 2
  fi
  files=$(jq -c --argjson s "$SID" --arg skip "$SKIP_REJECTION" '
    [ .[]? | select(.series.id == $s and ((.episodes // []) | length) > 0)
           | select(any(.rejections[]?; .reason // "" | test($skip; "i")) | not)
           | {path, seriesId: $s, episodeIds: [.episodes[].id], quality, languages, releaseGroup, indexerFlags, releaseType} ]' <<<"$cands")
  if [[ $(jq length <<<"$files") == 0 ]]; then
    if jq -e --argjson s "$SID" 'any(.[]?; .series.id == $s and any(.rejections[]?; .reason // "" | test("upgrade|existing|already"; "i")))' \
        <<<"$cands" >/dev/null; then
      REASON="Sonarr already has these episodes"; return 1
    fi
    REASON="Sonarr couldn't match any file to an episode ($(jq -r '[.[]?.rejections[]?.reason] | unique | join("; ") | if . == "" then "no video files" else . end' <<<"$cands" | cut -c1-300))"
    return 2
  fi
  # copy: the download stays and keeps seeding; Sonarr hardlinks instead when it can.
  body=$(jq -c '{name: "ManualImport", importMode: "copy", files: .}' <<<"$files")
  run_command sonarr "$body" || return 2
  # A finished import can still have skipped files (it logs why); check they arrived.
  if ! eps=$(arr sonarr GET "/episode?seriesId=$SID"); then REASON="Sonarr imported, but couldn't be asked whether the files arrived: $(why)"; return 2; fi
  missing=$(jq --argjson f "$files" '[$f[].episodeIds[]] as $want | [.[] | select(.id as $i | $want | index($i)) | select(.hasFile != true)] | length' <<<"$eps")
  if (( missing > 0 )); then REASON="Sonarr's import finished, but $missing episode(s) have no file; see Sonarr's log (System, Logs)"; return 2; fi
  TARGET=$SERIES_PATH
}

# A show, or not: 0 dealt with (recorded), 1 not a show Sonarr can be sure of (REASON says why).
try_series() {
  local t=$1 hash name path parse rc=0
  hash=$(jq -r .hash <<<"$t"); name=$(jq -r .name <<<"$t"); path=$(jq -r .path <<<"$t")
  [[ -n ${ARR_URL[sonarr]:-} ]] || { REASON="Sonarr isn't set up"; return 1; }
  if ! parse=$(arr sonarr GET "/parse?title=$(uri "$name")"); then record "$hash" "$name" failed "" "$(why)"; return 0; fi
  if ! jq -e '.parsedEpisodeInfo.seriesTitle // "" | length > 0' <<<"$parse" >/dev/null; then
    REASON="Sonarr doesn't read it as an episode or season"; return 1
  fi
  SID=$(jq -r '.series.id // empty' <<<"$parse"); SERIES_PATH=$(jq -r '.series.path // empty' <<<"$parse"); ADDED=false
  if [[ -z $SID ]]; then
    find_or_add_series "$parse" "$t" || rc=$?
    case $rc in
      1) return 1 ;;
      2) record "$hash" "$name" failed "" "$REASON"; return 0 ;;
    esac
  fi
  rc=0
  import_series "$path" || rc=$?
  case $rc in
    0) if $ADDED; then record "$hash" "$name" "added+imported" "$TARGET" ""; else record "$hash" "$name" imported "$TARGET" ""; fi ;;
    1) record "$hash" "$name" skipped "$SERIES_PATH" "$REASON" ;;
    *) record "$hash" "$name" failed "" "$REASON" ;;
  esac
}

# ---------- Movies (Radarr) ----------

# Finds, or adds, the movie a parse names. Sets MID, MOVIE_PATH, ADDED; or REASON, and returns 1
# (not recognised) or 2 (failed).
find_or_add_movie() {
  local parse=$1 title year term found match n root profile body added
  title=$(jq -r '.parsedMovieInfo.movieTitle // .parsedMovieInfo.movieTitles[0]? // empty' <<<"$parse")
  year=$(jq '.parsedMovieInfo.year // 0' <<<"$parse")
  term=$title
  if (( year > 0 )); then term="$title $year"; fi
  if ! found=$(arr radarr GET "/movie/lookup?term=$(uri "$term")"); then REASON="Radarr's lookup failed: $(why)"; return 2; fi
  # The same rule as for shows, and the year has to agree when the release has one.
  match=$(jq -c --arg t "$title" --argjson y "$year" "$JQ_NORM"'
    [ .[]? | select(([.title, .originalTitle] + [.alternateTitles[]?.title]) | map(select(. != null) | norm)
                    | any(. != "" and . == ($t | norm)))
           | select($y == 0 or .year == $y) ] | unique_by(.tmdbId)' <<<"$found")
  n=$(jq length <<<"$match")
  if (( n == 0 )); then
    REASON="Radarr knows no movie called \"$title\""
    if (( year > 0 )); then REASON+=" from $year"; fi
    return 1
  fi
  if (( n > 1 )); then
    REASON="More than one movie is called \"$title\" ($(jq -r 'map("\(.title) (\(.year))") | join(", ")' <<<"$match")), so none was picked"
    return 1
  fi
  match=$(jq -c '.[0]' <<<"$match")
  if jq -e '(.id // 0) > 0' <<<"$match" >/dev/null; then
    MID=$(jq -r .id <<<"$match"); MOVIE_PATH=$(jq -r '.path // empty' <<<"$match"); ADDED=false
    return 0
  fi
  root=$MOVIES_DIR
  if ! has_root radarr "$root"; then REASON="Radarr has no library folder $root (Settings, Media Management, Root Folders)"; return 2; fi
  if ! profile=$(pick_profile radarr false) || [[ -z $profile ]]; then REASON="Radarr has no quality profile: $(why)"; return 2; fi
  # Not monitored and no search: Radarr keeps the movie but never goes looking for another copy.
  body=$(jq -c --argjson q "$profile" --arg r "$root" '
    del(.id, .path) + {qualityProfileId: $q, rootFolderPath: $r, monitored: false, minimumAvailability: "released",
      addOptions: {searchForMovie: false, monitor: "none"}}' <<<"$match")
  if ! added=$(arr radarr POST /movie "$body"); then REASON="Radarr wouldn't add $(jq -r .title <<<"$match"): $(why)"; return 2; fi
  MID=$(jq -r .id <<<"$added"); MOVIE_PATH=$(jq -r '.path // empty' <<<"$added"); ADDED=true
  say "Added $(jq -r .title <<<"$added") to Radarr ($root), not monitored"
}

# Imports a download into a movie Radarr has (MID): the biggest video file it matched, so a
# sample or an extra doesn't take the movie's place.
import_movie() {
  local path=$1 cands files body
  if ! cands=$(arr radarr GET "/manualimport?folder=$(uri "$path")&filterExistingFiles=false"); then
    REASON="Radarr couldn't look at $path: $(why)"; return 2
  fi
  files=$(jq -c --argjson m "$MID" --arg skip "$SKIP_REJECTION" '
    [ .[]? | select(.movie.id == $m) | select(any(.rejections[]?; .reason // "" | test($skip; "i")) | not) ]
    | sort_by(-(.size // 0)) | .[:1]
    | map({path, movieId: $m, quality, languages, releaseGroup, indexerFlags})' <<<"$cands")
  if [[ $(jq length <<<"$files") == 0 ]]; then
    if jq -e --argjson m "$MID" 'any(.[]?; .movie.id == $m and any(.rejections[]?; .reason // "" | test("upgrade|existing|already"; "i")))' \
        <<<"$cands" >/dev/null; then
      REASON="Radarr already has this movie"; return 1
    fi
    REASON="Radarr couldn't match a file to the movie ($(jq -r '[.[]?.rejections[]?.reason] | unique | join("; ") | if . == "" then "no video files" else . end' <<<"$cands" | cut -c1-300))"
    return 2
  fi
  body=$(jq -c '{name: "ManualImport", importMode: "copy", files: .}' <<<"$files")
  run_command radarr "$body" || return 2
  if ! arr radarr GET "/movie/$MID" | jq -e '.hasFile == true' >/dev/null 2>&1; then
    REASON="Radarr's import finished, but the movie has no file; see Radarr's log (System, Logs)"; return 2
  fi
  TARGET=$MOVIE_PATH
}

# A movie, or not: 0 dealt with (recorded), 1 not a movie Radarr can be sure of (REASON).
try_movie() {
  local t=$1 hash name path parse rc=0
  hash=$(jq -r .hash <<<"$t"); name=$(jq -r .name <<<"$t"); path=$(jq -r .path <<<"$t")
  [[ -n ${ARR_URL[radarr]:-} ]] || { REASON="Radarr isn't set up"; return 1; }
  if ! parse=$(arr radarr GET "/parse?title=$(uri "$name")"); then record "$hash" "$name" failed "" "$(why)"; return 0; fi
  if ! jq -e '(.parsedMovieInfo.movieTitle // .parsedMovieInfo.movieTitles[0]? // "") | length > 0' <<<"$parse" >/dev/null; then
    REASON="Radarr doesn't read it as a movie"; return 1
  fi
  MID=$(jq -r '.movie.id // empty' <<<"$parse"); MOVIE_PATH=$(jq -r '.movie.path // empty' <<<"$parse"); ADDED=false
  if [[ -z $MID ]]; then
    find_or_add_movie "$parse" || rc=$?
    case $rc in
      1) return 1 ;;
      2) record "$hash" "$name" failed "" "$REASON"; return 0 ;;
    esac
  fi
  rc=0
  import_movie "$path" || rc=$?
  case $rc in
    0) if $ADDED; then record "$hash" "$name" "added+imported" "$TARGET" ""; else record "$hash" "$name" imported "$TARGET" ""; fi ;;
    1) record "$hash" "$name" skipped "$MOVIE_PATH" "$REASON" ;;
    *) record "$hash" "$name" failed "" "$REASON" ;;
  esac
}

# ---------- One download ----------

handle() {
  local t=$1 hash name path rc show_reason
  hash=$(jq -r .hash <<<"$t"); name=$(jq -r .name <<<"$t"); path=$(jq -r .path <<<"$t")
  if known "$hash"; then return 0; fi
  # Moved or deleted by hand: nothing to import, and nothing to remember.
  [[ -e $path ]] || return 0
  for app in sonarr radarr; do
    rc=0
    tracked "$app" "$hash" || rc=$?
    case $rc in
      0) return 0 ;;   # Sonarr or Radarr imports it themselves
      2) say "Skipped $name for now: couldn't ask ${app^} about it ($(why))"; return 0 ;;
    esac
  done
  say "Looking at $name"
  try_series "$t" && return 0
  show_reason=$REASON
  try_movie "$t" && return 0
  record "$hash" "$name" "not recognised" "" "$show_reason; $REASON"
}

# ---------- A run ----------

main() {
  local sonarr=false radarr=false app n_new=0 total torrents
  mkdir -p "$STATE"
  exec 9>"$LOCK"
  if ! flock -n 9; then say "Another autoimport run is going; this one stops."; return 0; fi

  echo '[]' > "$TMP/results"
  if ! jq -e 'type == "object"' "$MEMORY" >/dev/null 2>&1; then (umask 077; echo '{}' > "$MEMORY.tmp") && mv -f -- "$MEMORY.tmp" "$MEMORY"; fi
  cp -- "$MEMORY" "$TMP/memory"

  if arr_setup sonarr "$SONARR_XML" "${WAPA_SONARR_URL:-}" 8989; then sonarr=true; fi
  if arr_setup radarr "$RADARR_XML" "${WAPA_RADARR_URL:-}" 7878; then radarr=true; fi
  if ! $sonarr && ! $radarr; then
    write_report off "Sonarr and Radarr aren't set up (./setup.sh arr), so there's nowhere to import to."
    say "Sonarr and Radarr aren't set up; nothing to do."
    return 0
  fi
  # Either one not answering stops the run: without it, its own downloads can't be told apart.
  for app in sonarr radarr; do
    [[ -n ${ARR_URL[$app]:-} ]] || continue
    arr "$app" GET /system/status >/dev/null || die "${app^} doesn't answer ($(why)). Is it running? systemctl status $app"
    QUEUE[$app]=$(arr "$app" GET "/queue?page=1&pageSize=1000" | jq -r '.records[]?.downloadId // empty | ascii_upcase') ||
      die "Couldn't read ${app^}'s queue: $(why)"
    tidy_names "$app"
  done

  TR_AUTH=()
  if [[ -r $TR_SECRET ]]; then
    local secret
    secret=$(head -n 1 "$TR_SECRET" | tr -d '\r\n')
    if [[ -n $secret ]]; then
      # install.sh's file holds the header value ("Basic ..."); a plain user:password works too.
      if [[ $secret != 'Basic '* ]]; then secret="Basic $(printf '%s' "$secret" | base64 -w0)"; fi
      (umask 077; printf 'Authorization: %s\n' "$secret" > "$TMP/tr.auth")
      TR_AUTH=(-H "@$TMP/tr.auth")
    fi
  fi
  tr_rpc '{"method": "torrent-get", "arguments": {"fields": ["hashString", "name", "downloadDir", "percentDone",
    "leftUntilDone", "status", "error", "trackers", "comment"]}}' || die "$(why)"

  # Finished means every wanted byte is there, and Transmission isn't checking it (status 1, 2)
  # or still downloading (3, 4). A finished torrent that has stopped (0, as after its seed ratio)
  # counts: the files are complete. Error 3 is "files missing".
  torrents=$(jq -c --arg dl "${DOWNLOADS%/}" '[ .arguments.torrents[]?
    | select(.percentDone == 1 and (.leftUntilDone // 0) == 0 and (.status | IN(0, 5, 6)) and (.error // 0) != 3)
    | (.downloadDir // "" | rtrimstr("/")) as $d
    | select(($d == $dl or ($d | startswith($dl + "/"))) and ($d | startswith($dl + "/.incomplete") | not))
    | {hash: (.hashString | ascii_upcase), name, path: ($d + "/" + .name),
       nyaa: ([.trackers[]?.announce, .comment // ""] | any(test("nyaa"; "i")))} ]' "$TMP/torrents.json")
  total=$(jq length <<<"$torrents")
  while IFS= read -r -u 3 t; do
    handle "$t"
  done 3< <(jq -c '.[]' <<<"$torrents")

  # Forget torrents dealt with long ago that Transmission no longer has.
  jq --argjson have "$(jq -c '[.arguments.torrents[]?.hashString | ascii_upcase]' "$TMP/torrents.json")" \
    --argjson cutoff "$(( $(date +%s) - FORGET ))" \
    'with_entries(select(.key as $k | ($have | index($k)) or (.value.ts // 0) > $cutoff))' \
    "$TMP/memory" > "$TMP/memory.new" && mv -f -- "$TMP/memory.new" "$TMP/memory"
  save_memory

  n_new=$(jq length "$TMP/results")
  if (( n_new == 0 )); then
    write_report ok "Nothing new to import ($total finished download(s) looked at)."
  else
    write_report ok "$(jq -r 'group_by(.outcome) | map("\(length) \(.[0].outcome)") | join(", ")' "$TMP/results")."
  fi
  say "Done: $n_new new result(s), report in $OUT"
}

DOWNLOADS=${WAPA_DOWNLOADS:-$(conf_get DOWNLOAD_DIR)}
DOWNLOADS=${DOWNLOADS:-/srv/downloads}
if [[ -n ${WAPA_TR_RPC:-} ]]; then
  TR_RPC=$WAPA_TR_RPC
else
  # As install.sh works it out: TR_URL, with /transmission/rpc unless it names the path itself.
  tr_url=$(conf_get TR_URL)
  tr_url=${tr_url:-http://127.0.0.1:9091}
  tr_url=${tr_url%/}
  if [[ $tr_url == */rpc ]]; then TR_RPC=$tr_url; else TR_RPC=$tr_url/transmission/rpc; fi
fi
TMP=$(mktemp -d)
trap 'rm -rf -- "$TMP"' EXIT
main "$@"
