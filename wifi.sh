#!/bin/bash
# wapa-box Wi-Fi: the server tools' Network tab, through NetworkManager. Installed as
# /usr/lib/wapa-box/wifi and run as root by system-trigger.sh (admins with two-factor, from home;
# the TV screen counts as home, so it can be fixed from the sofa with a controller).
#
#   wifi status            JSON: wired or not, the Wi-Fi now, saved networks, networks in range
#   wifi scan              looks again, then the status
#   wifi join <hex SSID>   joins a network; its password (if it has one) on standard input
#   wifi forget <hex SSID> forgets a saved network (not the one in use)
#
# A network's name travels hex-encoded (any bytes are allowed in one). The password never goes on
# a command line: it's written into NetworkManager's own profile file (root's only, mode 600),
# which is how NetworkManager keeps it anyway. Joining a new network keeps the old one saved; if
# the new one doesn't come up, the old one is put back.

set -uo pipefail
export LC_ALL=C

NM_DIR=${WAPA_NM_DIR:-/etc/NetworkManager/system-connections}
WAIT=${WAPA_WIFI_WAIT:-20}
HEX_RE='^([0-9a-f]{2}){1,32}$'

die() { printf '%s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }
have() { command -v nmcli >/dev/null 2>&1; }

ssid_of() {   # hex to the name (checked)
  [[ ${1:-} =~ $HEX_RE ]] || die "That isn't a network name."
  printf '%s' "$1" | sed 's/../\\x&/g' | xargs -0 printf '%b'
}
# One field of nmcli's terse output: it escapes ":" and "\" with a backslash. The fields come out split by
# \x1f, not a tab: read counts a tab as blank space and would drop an empty field.
fields() { sed 's/\\\\/\x01/g; s/\\:/\x02/g' | awk -F: -v OFS='\037' '{ $1 = $1; print }' | sed 's/\x02/:/g; s/\x01/\\/g'; }

wifi_dev() { nmcli -t -f DEVICE,TYPE device 2>/dev/null | awk -F: '$2 == "wifi" { print $1; exit }'; }

status() {
  local installed=false running=false dev='' radio=false wired=false
  have && installed=true
  if $installed && nmcli -t general status >/dev/null 2>&1; then running=true; fi
  if $running; then
    dev=$(wifi_dev)
    [[ $(nmcli -t radio wifi 2>/dev/null) == enabled ]] && radio=true
    nmcli -t -f TYPE,STATE device 2>/dev/null | grep -q '^ethernet:connected' && wired=true
  fi
  {
    if [[ -n $dev ]]; then
      nmcli -t -f IN-USE,SSID,SIGNAL,SECURITY device wifi list --rescan no 2>/dev/null | fields |
        while IFS=$'\x1f' read -r use ssid signal sec; do
          [[ -n $ssid ]] || continue
          jq -nc --arg s "$ssid" --arg sig "$signal" --arg sec "$sec" --arg use "$use" \
            '{kind: "near", ssid: $s, signal: ($sig | tonumber? // 0), secure: ($sec != "" and $sec != "--"), inUse: ($use == "*")}'
        done
      nmcli -t -f NAME,TYPE connection show 2>/dev/null | fields | while IFS=$'\x1f' read -r name type; do
        [[ $type == 802-11-wireless ]] || continue
        jq -nc --arg s "$(nmcli -g 802-11-wireless.ssid connection show "$name" 2>/dev/null)" --arg n "$name" '{kind: "saved", ssid: $s, name: $n}'
      done
    fi
  } | jq -sc --argjson installed "$installed" --argjson running "$running" --arg dev "$dev" \
      --argjson radio "$radio" --argjson wired "$wired" '
    (map(select(.kind == "saved")) | map(.ssid) | unique) as $saved |
    (map(select(.kind == "near")) | group_by(.ssid) | map(max_by(.signal)) | sort_by(-.signal)) as $near |
    {installed: $installed, running: $running, device: ($dev | select(. != "") // null), radio: $radio, wired: $wired,
     current: ($near | map(select(.inUse)) | first // null),
     saved: $saved,
     networks: ($near | map(. + {saved: (.ssid as $s | $saved | index($s) != null)} | del(.kind)))}
    | .current |= (if . then del(.kind) else . end)'
}

need_wifi() {
  have || die "NetworkManager isn't on the server."
  [[ -n $(wifi_dev) ]] || die "The server has no Wi-Fi adapter."
}

scan() {
  need_wifi
  nmcli radio wifi on >/dev/null 2>&1
  nmcli device wifi rescan >/dev/null 2>&1
  sleep "${WAPA_WIFI_SCAN:-4}"
  status
}

# GKeyFile escaping for the password (printable ASCII, 8 to 63 characters).
key_escape() { local s=${1//\\/\\\\}; [[ $s == ' '* ]] && s="\\s${s:1}"; printf '%s' "$s"; }

join() {
  local hex=${1:-} ssid pw='' file uuid prev old='' backup=''
  ssid=$(ssid_of "$hex") || exit 1
  need_wifi
  IFS= read -r pw || true
  if [[ -n $pw ]]; then
    (( ${#pw} >= 8 && ${#pw} <= 63 )) && [[ $pw != *[[:cntrl:]]* ]] || die "A Wi-Fi password is 8 to 63 characters."
  fi
  prev=$(nmcli -t -f UUID,TYPE connection show --active 2>/dev/null | awk -F: '$2 == "802-11-wireless" { print $1; exit }')
  # No password, and the network is saved: switch to the saved profile, with its own password.
  if [[ -z $pw ]]; then
    local name type saved=''
    while IFS=$'\x1f' read -r name type; do
      [[ $type == 802-11-wireless ]] || continue
      if [[ $(nmcli -g 802-11-wireless.ssid connection show "$name" 2>/dev/null) == "$ssid" ]]; then saved=$name; break; fi
    done < <(nmcli -t -f NAME,TYPE connection show 2>/dev/null | fields)
    if [[ -n $saved ]]; then
      if nmcli --wait "$WAIT" connection up id "$saved" >/dev/null 2>&1; then say "Joined $ssid"; return 0; fi
      if [[ -n $prev ]]; then nmcli --wait "$WAIT" connection up uuid "$prev" >/dev/null 2>&1; fi
      die "Couldn't switch to $ssid. Is the server in range?"
    fi
  fi
  # A profile wapa-box made for this network before is replaced; it's kept aside until this works.
  file=$NM_DIR/wapa-box-$hex.nmconnection
  if [[ -f $file ]]; then backup=$file.old; mv -f -- "$file" "$backup"; old=yes; fi
  uuid=$(cat /proc/sys/kernel/random/uuid 2>/dev/null || uuidgen)
  mkdir -p -- "$NM_DIR"
  (
    umask 077
    {
      printf '[connection]\nid=%s\nuuid=%s\ntype=wifi\nautoconnect=true\n\n' "wapa-box $hex" "$uuid"
      # The name as its bytes, which a keyfile takes for any name at all.
      printf '[wifi]\nmode=infrastructure\nssid=%s\n\n' "$(printf '%s' "$hex" | sed 's/../&\n/g' | grep . | while read -r b; do printf '%d;' "0x$b"; done)"
      if [[ -n $pw ]]; then printf '[wifi-security]\nkey-mgmt=wpa-psk\npsk=%s\n\n' "$(key_escape "$pw")"; fi
      printf '[ipv4]\nmethod=auto\n\n[ipv6]\nmethod=auto\n'
    } > "$file"
  )
  chmod 600 -- "$file"
  nmcli connection reload >/dev/null 2>&1
  if nmcli --wait "$WAIT" connection up uuid "$uuid" >/dev/null 2>&1; then
    rm -f -- "$backup"
    nmcli connection reload >/dev/null 2>&1
    say "Joined $ssid"
    return 0
  fi
  # Didn't come up: as it was before.
  rm -f -- "$file"
  if [[ -n $old ]]; then mv -f -- "$backup" "$file"; fi
  nmcli connection reload >/dev/null 2>&1
  if [[ -n $prev ]]; then nmcli --wait "$WAIT" connection up uuid "$prev" >/dev/null 2>&1; fi
  die "Couldn't join $ssid. Check the password, and that the server is in range."
}

forget() {
  local hex=${1:-} ssid name n=0 active
  ssid=$(ssid_of "$hex") || exit 1
  need_wifi
  active=$(nmcli -t -f NAME connection show --active 2>/dev/null | fields)
  while IFS=$'\x1f' read -r name type; do
    [[ $type == 802-11-wireless ]] || continue
    [[ $(nmcli -g 802-11-wireless.ssid connection show "$name" 2>/dev/null) == "$ssid" ]] || continue
    if grep -qxF -- "$name" <<<"$active"; then die "The server is using $ssid now. Join another network first."; fi
    nmcli connection delete "$name" >/dev/null 2>&1 && n=$((n + 1))
  done < <(nmcli -t -f NAME,TYPE connection show 2>/dev/null | fields)
  rm -f -- "$NM_DIR/wapa-box-$hex.nmconnection"
  (( n )) || die "$ssid isn't saved."
  say "Forgot $ssid"
}

case ${1:-} in
  status) status ;;
  scan) scan ;;
  join) join "${2:-}" ;;
  forget) forget "${2:-}" ;;
  *) die "Usage: wifi status|scan|join|forget" ;;
esac
