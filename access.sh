#!/usr/bin/env bash
# Says what the account behind a request may do, for nginx (which can't look inside Jellyfin's
# answers itself). It asks Jellyfin whose sign-in the request carries, then looks that account up
# in /var/lib/wapa-box/permissions.json, which the Accounts page edits through system-trigger.sh.
#   GET /check/downloads/view     204 if the account may watch downloads, else 401 or 403
#   GET /check/downloads/manage   204 if it may add, pause, remove, and change limits, with
#                                 X-Wapa-Downloads: admin (a Jellyfin admin) or manage, which
#                                 nginx passes to tr-filter.py (what it may send to Transmission)
#   GET /check/seerr/jobs         204 if it may run, cancel, and reschedule Jellyseerr's jobs, with
#                                 X-Wapa-User: its name (for nginx's log of who did what). nginx
#                                 sends X-Wapa-Home: 1 from the home network; otherwise the
#                                 sign-in service must also say the sign-in may be used from
#                                 outside (two-factor on, or exempt), as for /seerr/.
#   GET /check/account            204 for any signed-in account, with X-Wapa-User-Id: its Jellyfin
#                                 id (32 hex) and X-Wapa-User: its name, which nginx passes on
#                                 to services that keep things per account (game saves, the TV)
#   GET /me                       {"admin": bool, "downloads": "none"|"view"|"manage",
#                                  "seerr": "none"|"requests"|"jobs"}
# Jellyfin admins may always do everything. Jellyseerr levels: requests is kept in step with the
# account's own Jellyseerr permission by the Accounts page, so here only jobs counts.
# install.sh installs this as /usr/lib/wapa-box/access, started by wapa-box-access.socket for each
# request, as a user with no rights of its own (but the sign-in service's group, for its socket).
# Only nginx can open the socket. Nothing from the request is used but its first line and its
# sign-in and X-Wapa-Home headers.
set -u

JF=${WAPA_JF:-http://127.0.0.1:8096}
PERMS=${WAPA_PERMS:-/var/lib/wapa-box/permissions.json}
AUTH_SOCK=${WAPA_AUTH_SOCK:-/run/wapa-box-auth/auth.sock}

answer() {   # status, JSON body (may be empty), extra header line (optional)
  local LC_ALL=C
  printf 'HTTP/1.0 %s\r\nContent-Type: application/json\r\nContent-Length: %d\r\nCache-Control: no-store\r\n%s\r\n%s' \
    "$1" "${#2}" "${3:+$3$'\r\n'}" "$2"
  exit 0
}

read -r -t 5 method path _ || answer '400 Bad Request' ''
auth='' legacy='' home=0   # outside, unless nginx says the request comes from home
while IFS= read -r -t 5 line; do
  line=${line%$'\r'}
  [[ -n $line ]] || break
  # The sign-in comes as "Authorization: MediaBrowser ..." (what wapa-box sends), or in the older
  # X-Emby-Authorization header. Either is passed on as Authorization, the one Jellyfin 10.11
  # and newer still read with legacy authorization off; Authorization wins when both came.
  case ${line,,} in
    authorization:*) auth=${line#*:} ;;
    x-emby-authorization:*) legacy=${line#*:} ;;
    x-wapa-home:*) if [[ ${line#*:} =~ ^[[:space:]]*1[[:space:]]*$ ]]; then home=1; else home=0; fi ;;
  esac
done
auth=${auth:-$legacy}
auth=${auth#"${auth%%[![:space:]]*}"}
[[ $method == GET ]] || answer '404 Not Found' ''
[[ -n $auth ]] || answer '401 Unauthorized' ''
auth="Authorization: $auth"

# The header goes to curl on its standard input, so the token never shows in the process list.
if ! me=$(printf '%s\n' "$auth" | curl -fsS --max-time 8 -H @- "$JF/Users/Me" 2>/dev/null); then
  answer '401 Unauthorized' ''
fi
id=$(jq -r '.Id // "" | gsub("-"; "") | ascii_downcase' <<<"$me" 2>/dev/null)
[[ $id =~ ^[0-9a-f]{32}$ ]] || answer '401 Unauthorized' ''
admin=$(jq -r '.Policy.IsAdministrator == true' <<<"$me")

if [[ $admin == true ]]; then
  level=manage seerr=jobs
else
  # The account's own level, else the default for everyone, else none. Jellyseerr has no default.
  level=$(jq -r --arg id "$id" '.users[$id] // .default // "none"' "$PERMS" 2>/dev/null)
  [[ $level == view || $level == manage ]] || level=none
  seerr=$(jq -r --arg id "$id" '.seerr[$id] // "none"' "$PERMS" 2>/dev/null)
  [[ $seerr == requests || $seerr == jobs ]] || seerr=none
fi

case $path in
  /me) answer '200 OK' "{\"admin\":$admin,\"downloads\":\"$level\",\"seerr\":\"$seerr\"}" ;;
  /check/downloads/view) if [[ $level != none ]]; then answer '204 No Content' ''; fi; answer '403 Forbidden' '' ;;
  /check/downloads/manage)
    [[ $level == manage ]] || answer '403 Forbidden' ''
    if [[ $admin == true ]]; then answer '204 No Content' '' 'X-Wapa-Downloads: admin'; fi
    answer '204 No Content' '' 'X-Wapa-Downloads: manage' ;;
  /check/account)
    name=$(jq -j '.Name // ""' <<<"$me" | LC_ALL=C tr -c 'A-Za-z0-9 ._@+-' '_' | cut -c1-64)
    answer '204 No Content' '' "X-Wapa-User-Id: $id"$'\r\n'"X-Wapa-User: ${name:-$id}" ;;
  /check/seerr/jobs)
    [[ $seerr == jobs ]] || answer '403 Forbidden' ''
    # From outside, the same rule as /seerr/: the sign-in service says whether this sign-in may
    # be used from there (204), or not (401).
    if [[ $home != 1 ]]; then
      code=$(printf '%s\n' "$auth" | curl -sS --max-time 8 --unix-socket "$AUTH_SOCK" -o /dev/null -w '%{http_code}' -H @- \
        http://localhost/auth/session 2>/dev/null)
      [[ $code == 204 ]] || answer '401 Unauthorized' ''
    fi
    # The name, for the log: only plain characters, so it can't break a log line.
    name=$(jq -j '.Name // ""' <<<"$me" | LC_ALL=C tr -c 'A-Za-z0-9 ._@+-' '_' | cut -c1-64)
    answer '204 No Content' '' "X-Wapa-User: ${name:-$id}" ;;
  *) answer '404 Not Found' '' ;;
esac
