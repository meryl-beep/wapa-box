#!/usr/bin/env bash
# Keeps wapa-box's name pointing at home: when the home's public IPv4 address changes (most
# internet providers change it now and then), this updates the name's A record at Cloudflare, so
# people outside keep reaching wapa-box (EXTERNAL-ACCESS-PLAN.md, step 8). install.sh installs it
# as /usr/lib/wapa-box/ddns and runs it as root every 5 minutes with wapa-box-ddns.timer, but only
# when HTTPS is on, DDNS is on, and Cloudflare's token is there. It's off until the owner turns
# it on:
#
#   sudo DDNS=on ./install.sh        (DDNS=off turns it off again)
#
# A run:
#   1. asks a plain "what's my address" service for the public IPv4 address (two independent ones,
#      over HTTPS; the first that gives an IPv4 address is used);
#   2. stops there, without a word to Cloudflare or a change to its report, when that's the address
#      it saw last time and the last look at Cloudflare went well and is under 24 hours old;
#   3. otherwise asks Cloudflare (API v4) for the zone of HTTPS_DOMAIN and the A record of
#      HTTPS_NAME, and when the record has another address, changes the address and nothing else
#      (proxied and ttl stay as they are). With no A record yet it makes one: DNS-only (grey
#      cloud, proxied false), ttl 300.
# It only ever touches the one A record named exactly HTTPS_NAME. With more than one such record
# it changes nothing and says so.
#
# ./setup.sh https also runs it once as  ddns.sh --set ADDRESS  (with DDNS off): the name's A record
# then points to that address (the server's own, at home), made or changed the same way, with no
# report written and the DDNS setting not looked at.
#
# It reads:
#   /etc/wapa-box.conf                  HTTPS, DDNS, HTTPS_NAME, HTTPS_DOMAIN, as install.sh saved them
#   /etc/letsencrypt/cloudflare.ini     the token (the line "dns_cloudflare_api_token = ..."),
#                                       the same one certbot renews the certificate with
# and writes /var/lib/wapa-box/ddns.json (0644), which is both the report and what it remembers:
#   {"checked": when it last asked Cloudflare, "result": "unchanged" | "updated" | "failed" | "off",
#    "ip": the public address then, "name": the name it's for (a new name is looked at straight
#    away), "message": the same in words}
# The token is never printed, and never on a command line (other users can read those in the
# process list): curl reads it as a header from a file only root can read, in a private folder.
# One line goes to the journal for each change or failure (journalctl -u wapa-box-ddns).
# It exits non-zero when it couldn't find the address or Cloudflare refused, and the next run
# tries again.
#
# The WAPA_ variables point it elsewhere, for the tests:
#   WAPA_STATE  WAPA_CONF  WAPA_CF_INI  WAPA_CF_API (the API's base URL)  WAPA_DDNS_IP (the public
#   address, instead of asking)  WAPA_DDNS_IP_URLS (the services to ask, space-separated)
set -euo pipefail

STATE=${WAPA_STATE:-/var/lib/wapa-box}
OUT=$STATE/ddns.json
CONF=${WAPA_CONF:-/etc/wapa-box.conf}
CF_INI=${WAPA_CF_INI:-/etc/letsencrypt/cloudflare.ini}
API=${WAPA_CF_API:-https://api.cloudflare.com/client/v4}
API=${API%/}
IP_URLS=${WAPA_DDNS_IP_URLS:-https://api.ipify.org https://ipv4.icanhazip.com}
AGAIN=$((24 * 3600))   # ask Cloudflare at least this often, in case the record was changed by hand
TTL=300                # for a record this makes; one that's there keeps its own

SET_IP=''
if [[ ${1:-} == --set ]]; then SET_IP=${2:-}; fi
TMP=$(mktemp -d)
trap 'rm -rf -- "$TMP"' EXIT

# ---------- Helpers ----------

say() { printf '%s\n' "$*"; }

# A setting from /etc/wapa-box.conf, or nothing.
conf_get() {
  [[ -r $CONF ]] || return 0
  sed -n "s/^$1=//p" "$CONF" | tail -n 1
}

# Writes the report: report RESULT IP MESSAGE
report() {
  [[ -z $SET_IP ]] || return 0   # --set: once, not remembered
  install -d -m 755 "$STATE"
  jq -n --arg checked "$(date -Is)" --arg result "$1" --arg ip "$2" --arg message "$3" \
    --arg name "${name:-}" '{checked: $checked, result: $result, ip: $ip, name: $name, message: $message}' > "$OUT.new"
  chmod 644 "$OUT.new"
  mv -f -- "$OUT.new" "$OUT"
}
# Not set up, or switched off: say so in the report and leave quietly.
off() {
  report off "" "$1"
  say "$1"
  exit 0
}
# Something went wrong: the report says what, the journal too, and the next run tries again.
fail() {
  report failed "${ip:-}" "$1"
  say "Failed: $1" >&2
  exit 1
}

# Is this an IPv4 address (four numbers from 0 to 255)?
is_ipv4() {
  local o
  [[ $1 =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || return 1
  for o in "${BASH_REMATCH[@]:1}"; do
    if (( 10#$o > 255 )); then return 1; fi
  done
}

# The home's public IPv4 address: WAPA_DDNS_IP, or the first service that answers with one.
public_ip() {
  local url answer
  if [[ -n ${WAPA_DDNS_IP:-} ]]; then
    is_ipv4 "$WAPA_DDNS_IP" && printf '%s\n' "$WAPA_DDNS_IP"
    return
  fi
  for url in $IP_URLS; do
    answer=$(curl -4 -fsS --max-time 10 "$url" 2>/dev/null | head -c 64 | tr -d '[:space:]') || continue
    if is_ipv4 "$answer"; then printf '%s\n' "$answer"; return 0; fi
  done
  return 1
}

# Cloudflare's API: cf METHOD PATH [JSON]. The answer goes to $TMP/body. Fails when Cloudflare
# didn't answer or said no, and $TMP/why says why (Cloudflare's own words when it gave any).
cf() {
  local method=$1 path=$2 code data=()
  if [[ -n ${3:-} ]]; then
    printf '%s' "$3" > "$TMP/send"
    data=(-H 'Content-Type: application/json' --data-binary "@$TMP/send")
  fi
  : > "$TMP/body"
  code=$(curl -sS --max-time 30 -X "$method" -H "@$TMP/auth" "${data[@]}" -o "$TMP/body" -w '%{http_code}' "$API$path" 2>"$TMP/curl") || {
    printf "Cloudflare didn't answer (%s)" "$(tr '\n' ' ' < "$TMP/curl" | sed 's/ *$//')" > "$TMP/why"
    return 1
  }
  if [[ $code == 2* ]] && jq -e '.success == true' "$TMP/body" >/dev/null 2>&1; then return 0; fi
  printf 'Cloudflare said no to %s %s (HTTP %s%s)' "$method" "${path%%\?*}" "$code" \
    "$(jq -r '[.errors[]?.message] | map(select(. != null)) | if length > 0 then ": " + join("; ") else "" end' "$TMP/body" 2>/dev/null || true)" > "$TMP/why"
  return 1
}
why() { cat "$TMP/why" 2>/dev/null || true; }

# ---------- Is it on? ----------

ip=
[[ $(conf_get HTTPS) == on ]] || off "HTTPS is off, so there's no name to keep up to date."
[[ -n $SET_IP || $(conf_get DDNS) == on ]] || off "Keeping the name's address up to date is off (sudo DDNS=on ./install.sh turns it on)."
[[ -e $CF_INI ]] || off "There's no Cloudflare token ($CF_INI); ./setup.sh https asks for it."
name=$(conf_get HTTPS_NAME)
name=${name,,}
zone=$(conf_get HTTPS_DOMAIN)
zone=${zone,,}
# Without HTTPS_DOMAIN the zone is the name without its first part (wapa.example.com: example.com).
zone=${zone:-${name#*.}}
valid='^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$'
[[ $name =~ $valid ]] || fail "HTTPS_NAME in $CONF isn't a name like wapa.example.com."
[[ $zone =~ $valid ]] || fail "HTTPS_DOMAIN in $CONF isn't a domain like example.com."
[[ $name == "$zone" || $name == *".$zone" ]] || fail "$name isn't a name in $zone (HTTPS_NAME and HTTPS_DOMAIN in $CONF)."

# ---------- The public address ----------

if [[ -n $SET_IP ]]; then
  is_ipv4 "$SET_IP" || fail "--set needs an IPv4 address (got: $SET_IP)."
  ip=$SET_IP
else
  ip=$(public_ip) || fail "Couldn't find this home's public IPv4 address (asked: ${WAPA_DDNS_IP:-$IP_URLS})."
fi

# The same address as last time, and Cloudflare was asked under a day ago: nothing to do.
if [[ -z $SET_IP && -s $OUT ]]; then
  last=$(jq -r --arg n "$name" 'select((.result == "unchanged" or .result == "updated") and .name == $n) | [.ip, .checked] | @tsv' "$OUT" 2>/dev/null || true)
  last_ip=${last%%$'\t'*}
  last_checked=${last#*$'\t'}
  last_at=$(date -d "$last_checked" +%s 2>/dev/null || echo 0)
  age=$(( $(date +%s) - last_at ))
  if [[ -n $last_checked && $last_ip == "$ip" ]] && (( age >= 0 && age < AGAIN )); then exit 0; fi
fi

# ---------- Cloudflare ----------

# The token, as a header in a file only root can read. printf is part of bash, so the token never
# shows in the process list.
token=$(sed -n 's/^[[:space:]]*dns_cloudflare_api_token[[:space:]]*=[[:space:]]*//p' "$CF_INI" 2>/dev/null | tail -n 1 | tr -d '[:space:]')
[[ -n $token ]] || fail "$CF_INI has no dns_cloudflare_api_token line (or it can't be read)."
[[ $token =~ ^[A-Za-z0-9_.-]+$ ]] || fail "The token in $CF_INI doesn't look like a Cloudflare API token."
(umask 077; printf 'Authorization: Bearer %s\n' "$token" > "$TMP/auth")
unset token

cf GET "/zones?name=$zone" || fail "$(why)"
zone_id=$(jq -r --arg z "$zone" '[.result[]? | select(.name == $z)][0].id // empty' "$TMP/body")
[[ $zone_id =~ ^[A-Za-z0-9]+$ ]] || fail "Cloudflare has no zone $zone that this token may see (it needs Zone → DNS → Edit on $zone)."

cf GET "/zones/$zone_id/dns_records?type=A&name=$name" || fail "$(why)"
# Only A records with exactly this name count, whatever the answer holds.
records=$(jq -c --arg n "$name" '[.result[]? | select(.type == "A" and (.name | ascii_downcase) == $n)]' "$TMP/body")
count=$(jq 'length' <<<"$records")

if (( count == 0 )); then
  cf POST "/zones/$zone_id/dns_records" \
    "$(jq -cn --arg n "$name" --arg ip "$ip" --argjson ttl "$TTL" '{type: "A", name: $n, content: $ip, ttl: $ttl, proxied: false}')" ||
    fail "$(why)"
  report updated "$ip" "$name had no address at Cloudflare; it points to $ip now."
  say "$name had no A record at Cloudflare; made one for $ip"
elif (( count > 1 )); then
  fail "$name has $count A records at Cloudflare. Nothing was changed; leave one, and it's kept up to date."
else
  record_id=$(jq -r '.[0].id // empty' <<<"$records")
  was=$(jq -r '.[0].content // empty' <<<"$records")
  [[ $record_id =~ ^[A-Za-z0-9]+$ ]] || fail "Cloudflare's answer for $name has no record id."
  if [[ $was == "$ip" ]]; then
    report unchanged "$ip" "$name points to $ip, this home's address."
    if [[ -n $SET_IP ]]; then say "$name points to $ip already"; fi
  else
    cf PATCH "/zones/$zone_id/dns_records/$record_id" "$(jq -cn --arg ip "$ip" '{content: $ip}')" || fail "$(why)"
    report updated "$ip" "This home's address changed from $was to $ip; $name points to it now."
    say "$name: $was -> $ip"
  fi
fi
