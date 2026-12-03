#!/usr/bin/env bash
# Makes sure what Jellyseerr approved actually gets downloaded. Jellyseerr hands an approved request
# to Sonarr or Radarr and stops there; on the owner's server that went wrong three ways
# (2026-12-02), and each needed help by hand:
#   - a show autoimport.sh had already added (monitor "none", after importing one episode) was
#     requested: Jellyseerr marked the season monitored, but no search ever ran;
#   - a show was added with the 4K-only "Ultra-HD" profile for a request that wasn't 4K, and with no
#     season monitored, so Sonarr had nothing to look for;
#   - a monitored show was simply never searched.
# A run:
#   1. asks Jellyseerr for its requests and keeps the approved ones (status 2) whose media isn't
#      available yet (media status 5), oldest first, and reads its Sonarr and Radarr settings for the
#      quality profiles it uses (activeProfileId, activeAnimeProfileId);
#   2. a show: finds it in Sonarr by its TVDB id and makes sure the show, the requested seasons (all
#      of them when the request lists none) and their episodes are monitored, and that its quality
#      profile fits: an anime show gets Jellyseerr's anime profile (or one with "anime" in its name),
#      and a request that isn't 4K doesn't sit on a profile that allows only 2160p. Then, when an
#      aired episode in those seasons has no file, nothing of the show is in Sonarr's queue, and this
#      job hasn't searched for that season in the last 6 hours, it starts a search: SeasonSearch
#      per season, or SeriesSearch when the whole show is wanted;
#   3. a movie: the same in Radarr by its TMDB id (monitored, not on a 4K-only profile for a request
#      that isn't 4K), and MoviesSearch when it has no file, is released, isn't queued, and wasn't
#      searched in the last 6 hours;
#   4. starts at most 5 searches a run, so a backlog doesn't hammer Nyaa and the indexers; the rest
#      wait for the next run.
# It never deletes anything, never unmonitors anything, and never touches a show or movie that has
# no open request. What it did goes to /var/lib/wapa-box/reqwatch.json, for the System page.
#
# It runs as root, every 30 minutes, from a timer it doesn't install itself. The units it expects:
#
#   /etc/systemd/system/wapa-box-reqwatch.service
#     [Unit]
#     Description=Make sure requests Jellyseerr approved get downloaded
#     Wants=network-online.target
#     After=network-online.target sonarr.service radarr.service seerr.service jellyseerr.service
#     [Service]
#     Type=oneshot
#     Nice=10
#     IOSchedulingClass=idle
#     TimeoutStartSec=30min
#     ExecStart=/usr/lib/wapa-box/reqwatch
#
#   /etc/systemd/system/wapa-box-reqwatch.timer
#     [Unit]
#     Description=Make sure approved requests get downloaded, every 30 minutes
#     [Timer]
#     OnBootSec=10min
#     OnUnitInactiveSec=30min
#     RandomizedDelaySec=2min
#     [Install]
#     WantedBy=timers.target
#
# It needs no Environment= lines on a normal install. It reads:
#   /var/lib/seerr/settings.json (or /var/lib/jellyseerr/...)   Jellyseerr's API key (.main.apiKey)
#   /etc/wapa-box.conf                       SEERR_URL, as install.sh saved it
#   /var/lib/sonarr/config.xml, /var/lib/radarr/config.xml   API keys, ports, URL bases
# and writes /var/lib/wapa-box/reqwatch.json (the report, 0644) and
# /var/lib/wapa-box/reqwatch-state.json (when it last searched for what, 0600):
#   {"sonarr:<series id>:<season>": <unix time>, "radarr:<movie id>": <unix time>}
# Its output goes to the journal: journalctl -u wapa-box-reqwatch.
#
# Without Jellyseerr, or without both Sonarr and Radarr, a run does nothing and says so ("off"). It
# exits non-zero only when it can't run at all (Jellyseerr, or a Sonarr or Radarr that is set up,
# doesn't answer); a request it can't help is written down and the run carries on.
#
# The WAPA_ variables point it elsewhere, for the tests:
#   WAPA_STATE  WAPA_CONF  WAPA_LOCK  WAPA_SEERR_SETTINGS  WAPA_SEERR_URL  WAPA_SONARR_XML
#   WAPA_RADARR_XML  WAPA_SONARR_URL  WAPA_RADARR_URL  WAPA_MAX_SEARCHES  WAPA_SEARCH_AGAIN (seconds)
set -euo pipefail

STATE=${WAPA_STATE:-/var/lib/wapa-box}
OUT=$STATE/reqwatch.json
MEMORY=$STATE/reqwatch-state.json
CONF=${WAPA_CONF:-/etc/wapa-box.conf}
LOCK=${WAPA_LOCK:-/run/wapa-box-reqwatch.lock}
SONARR_XML=${WAPA_SONARR_XML:-/var/lib/sonarr/config.xml}
RADARR_XML=${WAPA_RADARR_XML:-/var/lib/radarr/config.xml}
MAX_SEARCHES=${WAPA_MAX_SEARCHES:-5}      # searches started per run
AGAIN=${WAPA_SEARCH_AGAIN:-21600}         # seconds before this job searches for the same thing again
KEEP=50          # requests kept in the report
FORGET=$((30 * 86400))  # search times older than this are forgotten
PAGE=100         # requests asked for at a time
MAX_PAGES=50     # 5000 requests is plenty

# A quality profile that allows nothing below 2160p (Sonarr's and Radarr's "Ultra-HD"). Groups of
# qualities count with everything in them.
JQ_4K='def only4k: [.items[]? | select(.allowed == true)
  | if ((.items // []) | length) > 0 then .items[] else . end | .quality.resolution // 0]
  | length > 0 and all(.[]; . >= 2160);'

# ---------- Helpers ----------

say() { printf '%s\n' "$*"; }

# A setting from /etc/wapa-box.conf, or nothing.
conf_get() {
  [[ -r $CONF ]] || return 0
  sed -n "s/^$1=//p" "$CONF" | tail -n 1
}
# Whether /etc/wapa-box.conf has the setting at all (SEERR_URL= means requests are off).
conf_has() { [[ -r $CONF ]] && grep -q "^$1=" "$CONF"; }
# A setting from one of the apps' config.xml, or nothing.
xml_get() {
  [[ -r $1 ]] || return 0
  sed -n "s:.*<$2>\(.*\)</$2>.*:\1:p;T;q" "$1"
}
why() { cat "$TMP/why" 2>/dev/null || true; }

declare -A ARR_URL=()
declare -A ARR_NAME=([seerr]=Jellyseerr [sonarr]=Sonarr [radarr]=Radarr)
# Reads Sonarr's or Radarr's key and address from its config.xml. The key goes in a private header
# file, so it stays out of the process list. Fails when the app isn't set up.
arr_setup() {
  local app=$1 xml=$2 url=$3 port=$4 key base
  key=$(xml_get "$xml" ApiKey)
  [[ -n $key ]] || return 1
  port=$(xml_get "$xml" Port | tr -dc '0-9')
  base=$(xml_get "$xml" UrlBase)
  base=${base%/}
  if [[ -n $base && $base != /* ]]; then base=/$base; fi
  ARR_URL[$app]=${url:-http://127.0.0.1:${port:-$4}$base}/api/v3
  printf 'X-Api-Key: %s\n' "$key" > "$TMP/$app.key"
}

# Jellyseerr's key from its settings.json, and its address. Fails when it isn't set up here.
seerr_setup() {
  local url file='' f key
  if [[ -n ${WAPA_SEERR_URL:-} ]]; then
    url=$WAPA_SEERR_URL
  elif conf_has SEERR_URL; then
    url=$(conf_get SEERR_URL)
    [[ -n $url ]] || return 1     # requests turned off
  else
    url=http://127.0.0.1:5055
  fi
  for f in ${WAPA_SEERR_SETTINGS:+"$WAPA_SEERR_SETTINGS"} /var/lib/seerr/settings.json /var/lib/jellyseerr/settings.json; do
    if [[ -r $f ]]; then file=$f; break; fi
    # With the override set, only that file counts.
    if [[ -n ${WAPA_SEERR_SETTINGS:-} ]]; then return 1; fi
  done
  [[ -n $file ]] || return 1
  key=$(jq -r '.main.apiKey // empty' "$file" 2>/dev/null) || key=''
  [[ -n $key ]] || return 1
  ARR_URL[seerr]=${url%/}/api/v1
  printf 'X-Api-Key: %s\n' "$key" > "$TMP/seerr.key"
}

# An app's API: Jellyseerr's (v1), Sonarr's or Radarr's (v3). Prints the answer; when it fails,
# $TMP/why says why. A body goes through a file, so a big one isn't an argument.
#   arr sonarr GET /series        arr sonarr POST /command '{"name": ...}'
arr() {
  local app=$1 method=$2 path=$3 body=${4-} code name=${ARR_NAME[$1]}
  local args=(-sS --max-time 60 -o "$TMP/answer" -w '%{http_code}' -X "$method"
    -H "@$TMP/$app.key" -H 'Content-Type: application/json')
  if [[ -n $body ]]; then
    printf '%s' "$body" > "$TMP/body"
    args+=(--data-binary "@$TMP/body")
  fi
  if ! code=$(curl "${args[@]}" "${ARR_URL[$app]}$path" 2>"$TMP/curl.err"); then
    say "$name doesn't answer at ${ARR_URL[$app]%/api/v*} ($(tr '\n' ' ' < "$TMP/curl.err" | cut -c1-200))" > "$TMP/why"
    return 1
  fi
  if [[ $code != 2?? ]]; then
    say "$name answered $code: $(jq -r 'if type == "array" then map(.errorMessage // .message // empty) | join("; ")
      else .message // .errorMessage // empty end' "$TMP/answer" 2>/dev/null | cut -c1-300)" > "$TMP/why"
    return 1
  fi
  cat "$TMP/answer"
}

# ---------- Quality profiles ----------

has_profile() { jq -e --argjson p "$2" 'any(.[]; .id == $p)' "$TMP/$1.profiles" >/dev/null; }
only4k() { jq -e --argjson p "$2" "$JQ_4K"' any(.[]; .id == $p and only4k)' "$TMP/$1.profiles" >/dev/null; }
profile_name() { jq -r --argjson p "$2" 'map(select(.id == $p))[0].name // "profile \($p)"' "$TMP/$1.profiles"; }

# The profile a request's show or movie should have. Sets WANT_PROFILE, or leaves it empty when the
# one it has is fine (or there's nothing better to give it).
#   pick_profile APP CURRENT ANIME(true/false) IS4K(true/false)
pick_profile() {
  local app=$1 cur=$2 anime=$3 is4k=$4 want=''
  WANT_PROFILE=''
  if [[ $anime == true ]]; then
    want=$(jq -r '.activeAnimeProfileId // empty' "$TMP/seerr.$app")
    if [[ ! $want =~ ^[0-9]+$ ]] || ! has_profile "$app" "$want"; then
      want=''
      if jq -e --argjson p "$cur" 'any(.[]; .id == $p and (.name | test("anime"; "i")))' "$TMP/$app.profiles" >/dev/null; then
        want=$cur
      else
        want=$(jq -r 'map(select(.name | test("anime"; "i")))[0].id // empty' "$TMP/$app.profiles")
      fi
    fi
  fi
  if [[ -z $want && $is4k != true ]] && only4k "$app" "$cur"; then
    want=$(jq -r '.activeProfileId // empty' "$TMP/seerr.$app")
    if [[ ! $want =~ ^[0-9]+$ ]] || ! has_profile "$app" "$want" || only4k "$app" "$want"; then
      NOTES+=("its quality profile ($(profile_name "$app" "$cur")) allows only 4K, but Jellyseerr names no other profile to use; change it in ${ARR_NAME[$app]}")
      want=''
    fi
  fi
  if [[ -n $want && $want != "$cur" ]]; then WANT_PROFILE=$want; fi
}

# ---------- When this job searched ----------

# Seconds since this job searched for KEY, or a big number.
since() {
  local t
  t=$(jq -r --arg k "$1" '.[$k] // 0' "$TMP/memory")
  echo $(( NOW - ${t%.*} ))
}
searched_now() {
  local k
  for k in "$@"; do
    jq --arg k "$k" --argjson t "$NOW" '.[$k] = $t' "$TMP/memory" > "$TMP/memory.new" && mv -f -- "$TMP/memory.new" "$TMP/memory"
  done
  save_memory
}
save_memory() {
  (umask 077; cp -- "$TMP/memory" "$MEMORY.new") && mv -f -- "$MEMORY.new" "$MEMORY"
}
# "3h", "40 min"
ago() {
  if (( $1 >= 3600 )); then echo "$(( $1 / 3600 ))h"; else echo "$(( $1 / 60 )) min"; fi
}

# ---------- The report ----------

# One request's result: ACTIONS (what was changed or started), SEARCHED, and REASON with NOTES (why
# it stands where it does, and what needs a person).
record() {
  local rid=$1 kind=$2 why=$REASON n
  for n in ${NOTES[@]+"${NOTES[@]}"}; do why+="${why:+; }$n"; done
  jq --argjson r "$rid" --arg t "$TITLE" --arg k "$kind" --argjson s "$SEARCHED" --arg why "$why" \
    '. + [{request: $r, title: $t, kind: $k, actions: $ARGS.positional, searched: $s,
           reason: (if $why == "" then null else $why end)}]' \
    --args ${ACTIONS[@]+"${ACTIONS[@]}"} < "$TMP/results" > "$TMP/results.new" && mv -f -- "$TMP/results.new" "$TMP/results"
  say "Request $rid, $TITLE: $(if (( ${#ACTIONS[@]} > 0 )); then printf '%s; ' "${ACTIONS[@]}"; fi)${why:-nothing to do}"
}

# This run's requests, newest first.
#   write_report RESULT MESSAGE      RESULT: ok, off, or failed
write_report() {
  jq --arg checked "$(date -Is)" --arg result "$1" --arg message "$2" --argjson keep "$KEEP" \
    '{checked: $checked, result: $result, message: $message, items: (sort_by(-.request) | .[:$keep])}' \
    "$TMP/results" > "$OUT.new" && chmod 644 "$OUT.new" && mv -f -- "$OUT.new" "$OUT"
}

die() {
  say "reqwatch: $*" >&2
  write_report failed "$*"
  exit 1
}

# ---------- Shows (Sonarr) ----------

do_tv() {
  local req=$1 tvdb is4k series sid cur anime asked wanted want_all new list ids missing k a
  local min_ago=-1 searched_keys=() due=()
  is4k=$(jq -r '.is4k == true' <<<"$req")
  tvdb=$(jq -r '.media.tvdbId // empty' <<<"$req")
  TITLE="TMDB $(jq -r '.media.tmdbId // "?"' <<<"$req")"
  if [[ ! $tvdb =~ ^[0-9]+$ ]]; then REASON="Jellyseerr has no TVDB id for it yet (it's still adding the show); next run"; return 0; fi
  if [[ -z ${ARR_URL[sonarr]:-} ]]; then REASON="Sonarr isn't set up"; return 0; fi
  series=$(jq -c --argjson t "$tvdb" 'map(select(.tvdbId == $t))[0] // empty' "$TMP/sonarr.items")
  if [[ -z $series ]]; then REASON="Sonarr doesn't have it yet (Jellyseerr is still adding it); next run"; return 0; fi
  sid=$(jq -r .id <<<"$series")
  TITLE=$(jq -r '.title // "?"' <<<"$series")
  cur=$(jq -r '.qualityProfileId // 0' <<<"$series")
  anime=$(jq -r '.seriesType == "anime"' <<<"$series")

  # The seasons asked for; none listed means all of them (not the specials).
  asked=$(jq -c '[.seasons[]?.seasonNumber | numbers]' <<<"$req")
  wanted=$(jq -c --argjson r "$asked" '[.seasons[]?.seasonNumber | select(. > 0)] as $have
    | if $r == [] then $have else $r end' <<<"$series")
  want_all=$(jq -r --argjson r "$asked" '[.seasons[]?.seasonNumber | select(. > 0)] as $have
    | $r == [] or ($have - $r) == []' <<<"$series")
  list=$(jq -r --argjson w "$wanted" '[.seasons[]?.seasonNumber] as $s
    | [$w[] | select(IN($s[]) | not) | tostring] | join(", ")' <<<"$series")
  if [[ -n $list ]]; then NOTES+=("Sonarr doesn't list season(s) $list yet"); fi

  # Monitored, with the right profile. Only ever switched on, never off.
  pick_profile sonarr "$cur" "$anime" "$is4k"
  if jq -e '.monitored != true' <<<"$series" >/dev/null; then ACTIONS+=("monitored the show"); fi
  list=$(jq -r --argjson w "$wanted" '[.seasons[]? | select((.seasonNumber | IN($w[])) and .monitored != true)
    | .seasonNumber | tostring] | join(", ")' <<<"$series")
  if [[ -n $list ]]; then ACTIONS+=("monitored season(s) $list"); fi
  if [[ -n $WANT_PROFILE ]]; then
    ACTIONS+=("quality profile: $(profile_name sonarr "$cur") -> $(profile_name sonarr "$WANT_PROFILE")")
  fi
  if jq -e --argjson w "$wanted" --arg q "$WANT_PROFILE" '.monitored != true or $q != ""
      or any(.seasons[]?; (.seasonNumber | IN($w[])) and .monitored != true)' <<<"$series" >/dev/null; then
    new=$(jq -c --argjson w "$wanted" --arg q "$WANT_PROFILE" '.monitored = true
      | .seasons |= map(if (.seasonNumber | IN($w[])) then .monitored = true else . end)
      | if $q != "" then .qualityProfileId = ($q | tonumber) else . end' <<<"$series")
    if ! arr sonarr PUT "/series/$sid" "$new" >/dev/null; then REASON="Sonarr wouldn't save the changes: $(why)"; return 0; fi
  fi

  # The episodes of those seasons, monitored.
  if ! arr sonarr GET "/episode?seriesId=$sid" > "$TMP/episodes"; then REASON="Couldn't read the show's episodes: $(why)"; return 0; fi
  ids=$(jq -c --argjson w "$wanted" '[.[]? | select((.seasonNumber | IN($w[])) and .monitored != true) | .id]' "$TMP/episodes")
  if [[ $ids != '[]' ]]; then
    if ! arr sonarr PUT /episode/monitor "{\"episodeIds\": $ids, \"monitored\": true}" >/dev/null; then
      REASON="Sonarr wouldn't monitor the episodes: $(why)"; return 0
    fi
    ACTIONS+=("monitored $(jq length <<<"$ids") episode(s)")
  fi

  # Whether to search: aired episodes with no file, nothing queued, not searched lately.
  missing=$(jq -c --argjson w "$wanted" --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '[.[]?
    | select((.seasonNumber | IN($w[])) and .hasFile != true and (.airDateUtc // "") != "" and .airDateUtc <= $now)
    | .seasonNumber] | unique' "$TMP/episodes")
  if [[ $missing == '[]' ]]; then REASON="Every aired episode asked for has a file (or none has aired yet)"; return 0; fi
  if jq -e --argjson s "$sid" 'any(.records[]?; .seriesId == $s)' "$TMP/sonarr.queue" >/dev/null; then
    REASON="Downloading (it's in Sonarr's queue)"; return 0
  fi
  while read -r k; do
    a=$(since "sonarr:$sid:$k")
    if (( a >= AGAIN )); then due+=("$k"); elif (( min_ago < 0 || a < min_ago )); then min_ago=$a; fi
  done < <(jq -r '.[]' <<<"$missing")
  if (( ${#due[@]} == 0 )); then
    REASON="Searched $(ago "$min_ago") ago; searches again after $(ago "$AGAIN")"; return 0
  fi
  if (( SEARCHES_LEFT <= 0 )); then REASON="Waiting: $MAX_SEARCHES searches a run, the rest next run"; return 0; fi

  # The whole show at once when all of it is wanted and due; else season by season.
  if [[ $want_all == true ]] && (( ${#due[@]} == $(jq length <<<"$missing") )); then
    if ! arr sonarr POST /command "{\"name\": \"SeriesSearch\", \"seriesId\": $sid}" >/dev/null; then
      REASON="Sonarr wouldn't start the search: $(why)"; return 0
    fi
    for k in "${due[@]}"; do searched_keys+=("sonarr:$sid:$k"); done
    ACTIONS+=("searched the whole show")
  else
    local done_s=()
    for k in "${due[@]}"; do
      if ! arr sonarr POST /command "{\"name\": \"SeasonSearch\", \"seriesId\": $sid, \"seasonNumber\": $k}" >/dev/null; then
        REASON="Sonarr wouldn't start the search: $(why)"
        break
      fi
      searched_keys+=("sonarr:$sid:$k")
      done_s+=("$k")
    done
    (( ${#done_s[@]} > 0 )) || return 0
    ACTIONS+=("searched season(s) $(printf '%s, ' "${done_s[@]}" | sed 's/, $//')")
  fi
  searched_now "${searched_keys[@]}"
  SEARCHED=true
  SEARCHES_LEFT=$(( SEARCHES_LEFT - 1 ))
  if [[ -z $REASON ]]; then REASON="Aired episode(s) had no file"; fi
}

# ---------- Movies (Radarr) ----------

do_movie() {
  local req=$1 tmdb is4k movie mid cur new a
  is4k=$(jq -r '.is4k == true' <<<"$req")
  tmdb=$(jq -r '.media.tmdbId // empty' <<<"$req")
  TITLE="TMDB ${tmdb:-?}"
  if [[ ! $tmdb =~ ^[0-9]+$ ]]; then REASON="Jellyseerr has no TMDB id for it"; return 0; fi
  if [[ -z ${ARR_URL[radarr]:-} ]]; then REASON="Radarr isn't set up"; return 0; fi
  movie=$(jq -c --argjson t "$tmdb" 'map(select(.tmdbId == $t))[0] // empty' "$TMP/radarr.items")
  if [[ -z $movie ]]; then REASON="Radarr doesn't have it yet (Jellyseerr is still adding it); next run"; return 0; fi
  mid=$(jq -r .id <<<"$movie")
  TITLE=$(jq -r '.title // "?"' <<<"$movie")
  cur=$(jq -r '.qualityProfileId // 0' <<<"$movie")

  pick_profile radarr "$cur" false "$is4k"
  if jq -e '.monitored != true' <<<"$movie" >/dev/null; then ACTIONS+=("monitored the movie"); fi
  if [[ -n $WANT_PROFILE ]]; then
    ACTIONS+=("quality profile: $(profile_name radarr "$cur") -> $(profile_name radarr "$WANT_PROFILE")")
  fi
  if jq -e --arg q "$WANT_PROFILE" '.monitored != true or $q != ""' <<<"$movie" >/dev/null; then
    new=$(jq -c --arg q "$WANT_PROFILE" '.monitored = true | if $q != "" then .qualityProfileId = ($q | tonumber) else . end' <<<"$movie")
    if ! arr radarr PUT "/movie/$mid" "$new" >/dev/null; then REASON="Radarr wouldn't save the changes: $(why)"; return 0; fi
  fi

  if jq -e '.hasFile == true' <<<"$movie" >/dev/null; then REASON="Radarr has the file; Jellyseerr marks it available after its next scan"; return 0; fi
  if jq -e '.isAvailable != true' <<<"$movie" >/dev/null; then REASON="Not released yet"; return 0; fi
  if jq -e --argjson m "$mid" 'any(.records[]?; .movieId == $m)' "$TMP/radarr.queue" >/dev/null; then
    REASON="Downloading (it's in Radarr's queue)"; return 0
  fi
  a=$(since "radarr:$mid")
  if (( a < AGAIN )); then REASON="Searched $(ago "$a") ago; searches again after $(ago "$AGAIN")"; return 0; fi
  if (( SEARCHES_LEFT <= 0 )); then REASON="Waiting: $MAX_SEARCHES searches a run, the rest next run"; return 0; fi
  if ! arr radarr POST /command "{\"name\": \"MoviesSearch\", \"movieIds\": [$mid]}" >/dev/null; then
    REASON="Radarr wouldn't start the search: $(why)"; return 0
  fi
  searched_now "radarr:$mid"
  ACTIONS+=("searched for the movie")
  SEARCHED=true
  SEARCHES_LEFT=$(( SEARCHES_LEFT - 1 ))
  REASON="It had no file"
}

# ---------- A run ----------

main() {
  local sonarr=false radarr=false app skip=0 pages=0 total n req rid kind searched fixed
  mkdir -p "$STATE"
  exec 9>"$LOCK"
  if ! flock -n 9; then say "Another reqwatch run is going; this one stops."; return 0; fi

  echo '[]' > "$TMP/results"
  if ! jq -e 'type == "object"' "$MEMORY" >/dev/null 2>&1; then (umask 077; echo '{}' > "$MEMORY.tmp") && mv -f -- "$MEMORY.tmp" "$MEMORY"; fi
  cp -- "$MEMORY" "$TMP/memory"
  NOW=$(date +%s)
  SEARCHES_LEFT=$MAX_SEARCHES

  if ! seerr_setup; then
    write_report off "Jellyseerr isn't set up on this machine (./setup.sh seerr), so there are no requests to look after."
    say "Jellyseerr isn't set up here; nothing to do."
    return 0
  fi
  if arr_setup sonarr "$SONARR_XML" "${WAPA_SONARR_URL:-}" 8989; then sonarr=true; fi
  if arr_setup radarr "$RADARR_XML" "${WAPA_RADARR_URL:-}" 7878; then radarr=true; fi
  if ! $sonarr && ! $radarr; then
    write_report off "Sonarr and Radarr aren't set up (./setup.sh arr), so requests aren't downloaded automatically."
    say "Sonarr and Radarr aren't set up; nothing to do."
    return 0
  fi

  # The requests, a page at a time.
  echo '[]' > "$TMP/requests"
  while :; do
    arr seerr GET "/request?take=$PAGE&skip=$skip&filter=all" > "$TMP/page" ||
      die "Couldn't get the requests: $(why). Is Jellyseerr running? systemctl status seerr"
    jq -e '.results | type == "array"' "$TMP/page" >/dev/null 2>&1 || die "Jellyseerr's request list didn't look as expected"
    jq -s '.[0] + .[1].results' "$TMP/requests" "$TMP/page" > "$TMP/requests.new" && mv -f -- "$TMP/requests.new" "$TMP/requests"
    total=$(jq '.pageInfo.results // 0' "$TMP/page")
    n=$(jq '.results | length' "$TMP/page")
    skip=$(( skip + PAGE )); pages=$(( pages + 1 ))
    if (( n < PAGE || skip >= total || pages >= MAX_PAGES )); then break; fi
  done
  # Approved (2), and not available yet (5): the 4K copy for a 4K request.
  jq -c '[ .[] | select(.status == 2)
    | select(((if .is4k == true then .media.status4k else .media.status end) // 0) != 5) ]
    | unique_by(.id) | sort_by(.createdAt // "", .id)' "$TMP/requests" > "$TMP/open"

  # Sonarr and Radarr: either one that's set up not answering stops the run.
  for app in sonarr radarr; do
    [[ -n ${ARR_URL[$app]:-} ]] || continue
    arr "$app" GET /system/status >/dev/null || die "$(why). Is it running? systemctl status $app"
    if [[ $app == sonarr ]]; then
      arr sonarr GET /series > "$TMP/sonarr.items" || die "Couldn't read Sonarr's shows: $(why)"
      arr sonarr GET "/queue?pageSize=1000&includeSeries=true" > "$TMP/sonarr.queue" || die "Couldn't read Sonarr's queue: $(why)"
    else
      arr radarr GET /movie > "$TMP/radarr.items" || die "Couldn't read Radarr's movies: $(why)"
      arr radarr GET "/queue?pageSize=1000&includeMovie=true" > "$TMP/radarr.queue" || die "Couldn't read Radarr's queue: $(why)"
    fi
    arr "$app" GET /qualityprofile > "$TMP/$app.profiles" || die "Couldn't read ${ARR_NAME[$app]}'s quality profiles: $(why)"
    # Jellyseerr's server for it (the default one that isn't for 4K), for its profiles. Without
    # it, anime falls back to a profile named "anime", and a 4K-only profile can't be fixed.
    if arr seerr GET "/settings/$app" > "$TMP/seerr.$app.all"; then
      jq -c 'if type == "array" then (map(select(.is4k != true)) | (map(select(.isDefault == true)) + .)[0]) // {} else {} end' \
        "$TMP/seerr.$app.all" > "$TMP/seerr.$app" 2>/dev/null || echo '{}' > "$TMP/seerr.$app"
    else
      say "Couldn't read Jellyseerr's ${ARR_NAME[$app]} settings ($(why)); carrying on without its profiles."
      echo '{}' > "$TMP/seerr.$app"
    fi
  done

  while IFS= read -r -u 3 req; do
    rid=$(jq -r .id <<<"$req")
    kind=$(jq -r '.type // .media.mediaType // empty' <<<"$req")
    ACTIONS=() NOTES=() REASON='' SEARCHED=false TITLE="request $rid"
    case $kind in
      tv) do_tv "$req"; record "$rid" tv ;;
      movie) do_movie "$req"; record "$rid" movie ;;
      *) REASON="Jellyseerr didn't say whether it's a show or a movie"; record "$rid" "${kind:-unknown}" ;;
    esac
  done 3< <(jq -c '.[]' "$TMP/open")

  # Forget searches long ago.
  jq --argjson cutoff "$(( NOW - FORGET ))" 'with_entries(select((.value | numbers) > $cutoff))' \
    "$TMP/memory" > "$TMP/memory.new" && mv -f -- "$TMP/memory.new" "$TMP/memory"
  save_memory

  n=$(jq length "$TMP/results")
  searched=$(jq '[.[] | select(.searched)] | length' "$TMP/results")
  fixed=$(jq '[.[] | select(any(.actions[]; test("^(monitored|quality profile)")))] | length' "$TMP/results")
  if (( n == 0 )); then
    write_report ok "No approved requests are waiting."
  else
    write_report ok "$n approved request(s) waiting: $searched searched, $fixed fixed in Sonarr or Radarr."
  fi
  say "Done: $n waiting request(s), $searched searched, report in $OUT"
}

TMP=$(mktemp -d)
trap 'rm -rf -- "$TMP"' EXIT
main "$@"
