#!/bin/bash
# wapa-box Bluetooth: the server tools' Bluetooth tab. Controllers, TV remotes, keyboards and
# headphones paired with the server itself, the box by the TV, so the TV screen (and games on
# it) can use them. Installed as /usr/lib/wapa-box/bluetooth and run as root by system-trigger.sh
# (admins with two-factor, from home); long actions run as server tools jobs.
#
#   bluetooth status                     JSON: installed, the adapter, devices
#   bluetooth setup                      install BlueZ if it's missing, start it, turn the adapter on
#   bluetooth scan                       look for devices nearby for a while
#   bluetooth pair <AA-BB-CC-DD-EE-FF>   pair, trust (so it reconnects by itself) and connect
#   bluetooth connect|disconnect|forget <AA-BB-CC-DD-EE-FF>
#   bluetooth power on|off
#
# Addresses come in with dashes (they travel in a URL path) and go to bluetoothctl with colons.
# Pairing uses a "no input, no output" agent: controllers, remotes, headphones and most keyboards
# pair that way, with nothing to type.

set -uo pipefail
export LC_ALL=C

SCAN_SECONDS=${WAPA_BT_SCAN:-20}
PAIR_SECONDS=${WAPA_BT_PAIR:-15}
MAC_RE='^([0-9A-F]{2}-){5}[0-9A-F]{2}$'

die() { printf '%s\n' "$*" >&2; exit 1; }
say() { printf '%s\n' "$*"; }
have() { command -v bluetoothctl >/dev/null 2>&1; }

mac_of() {   # AA-BB-... (checked) to AA:BB:...
  local m=${1^^}
  [[ $m =~ $MAC_RE ]] || die "That isn't a Bluetooth address."
  printf '%s' "${m//-/:}"
}

# Lines for an interactive bluetoothctl, with "sleep N" as pauses between them.
script() {
  local l
  for l in "$@"; do
    if [[ $l == sleep\ * ]]; then sleep "${l#sleep }"; else printf '%s\n' "$l"; fi
  done
  printf 'quit\n'
}
ctl() { script "$@" | bluetoothctl >/dev/null 2>&1; }

need_ready() {
  have || die "Bluetooth isn't set up on the server yet. Set it up first."
  bluetoothctl show 2>/dev/null | grep -q '^Controller ' || die "The server has no Bluetooth adapter (or it's switched off in the BIOS). A USB Bluetooth adapter works too."
}

info_field() {   # info text, field
  sed -n "s/^[[:space:]]*$2: //p" <<<"$1" | head -n 1
}

status() {
  local installed=false active=false show='' adapter=null mac name icon info paired trusted connected battery
  have && installed=true
  systemctl is-active --quiet bluetooth.service 2>/dev/null && active=true
  if $installed && $active; then show=$(bluetoothctl show 2>/dev/null); fi
  if grep -q '^Controller ' <<<"$show"; then
    adapter=$(jq -nc --arg addr "$(awk '/^Controller /{print $2; exit}' <<<"$show")" \
      --arg name "$(info_field "$show" Alias)" \
      --arg powered "$(info_field "$show" Powered)" --arg discovering "$(info_field "$show" Discovering)" \
      --arg blocked "$(rfkill list bluetooth 2>/dev/null | grep -c 'blocked: yes')" \
      '{address: $addr, name: $name, powered: ($powered == "yes"), discovering: ($discovering == "yes"), blocked: ($blocked != "0")}')
  fi
  {
    if [[ $adapter != null ]]; then
      bluetoothctl devices 2>/dev/null | while read -r _ mac name; do
        [[ $mac =~ ^([0-9A-F]{2}:){5}[0-9A-F]{2}$ ]] || continue
        info=$(bluetoothctl info "$mac" 2>/dev/null)
        icon=$(info_field "$info" Icon)
        paired=$(info_field "$info" Paired)
        trusted=$(info_field "$info" Trusted)
        connected=$(info_field "$info" Connected)
        battery=$(info_field "$info" 'Battery Percentage' | sed -n 's/.*(\([0-9]*\)).*/\1/p')
        jq -nc --arg mac "${mac//:/-}" --arg name "${name:-}" --arg icon "$icon" --arg paired "$paired" \
          --arg trusted "$trusted" --arg connected "$connected" --arg battery "$battery" \
          '{address: $mac, name: (if $name == "" or ($name | gsub("-"; ":")) == ($mac | gsub("-"; ":")) then null else $name end),
            icon: ($icon | select(. != "") // null), paired: ($paired == "yes"), trusted: ($trusted == "yes"),
            connected: ($connected == "yes"), battery: ($battery | tonumber? // null)}'
      done
    fi
  } | jq -sc --argjson installed "$installed" --argjson active "$active" --argjson adapter "$adapter" \
    '{installed: $installed, running: $active, adapter: $adapter,
      devices: (map(select(.paired or .name != null)) | sort_by([(.connected | not), (.paired | not), (.name // "~")]))}'
}

setup() {
  if ! have; then
    say "Installing BlueZ (Linux's Bluetooth)"
    pacman -S --needed --noconfirm --noprogressbar -- bluez bluez-utils || die "Couldn't install BlueZ."
  fi
  # Adapters come up switched on after a restart.
  if [[ -f /etc/bluetooth/main.conf ]] && grep -q '^#\?AutoEnable' /etc/bluetooth/main.conf; then
    sed -i 's/^#\?AutoEnable=.*/AutoEnable=true/' /etc/bluetooth/main.conf
  fi
  rfkill unblock bluetooth 2>/dev/null
  systemctl enable --now bluetooth.service || die "Bluetooth wouldn't start."
  sleep 2
  bluetoothctl show 2>/dev/null | grep -q '^Controller ' || die "BlueZ is running, but the server has no Bluetooth adapter. A USB Bluetooth adapter works too."
  bluetoothctl power on >/dev/null 2>&1 || die "The Bluetooth adapter wouldn't switch on."
  say "Bluetooth is on"
}

scan() {
  need_ready
  bluetoothctl power on >/dev/null 2>&1
  say "Looking for devices for $SCAN_SECONDS seconds. Put the device in pairing mode now."
  ctl "scan on" "sleep $SCAN_SECONDS" "scan off"
  local n
  n=$(status | jq '[.devices[] | select(.paired | not)] | length')
  say "Found $n device$([[ $n == 1 ]] || echo s) to pair"
}

pair() {
  local mac name
  mac=$(mac_of "${1:-}") || exit 1
  need_ready
  name=$(info_field "$(bluetoothctl info "$mac" 2>/dev/null)" Name)
  name=${name:-$mac}
  bluetoothctl power on >/dev/null 2>&1
  say "Pairing $name. Keep it in pairing mode."
  # Scanning stays on while it pairs: Bluetooth LE remotes and pads are only reachable then.
  ctl "agent NoInputNoOutput" "default-agent" "scan on" "sleep 3" "pair $mac" "sleep $PAIR_SECONDS" \
    "trust $mac" "connect $mac" "sleep 5" "scan off"
  local info
  info=$(bluetoothctl info "$mac" 2>/dev/null)
  [[ $(info_field "$info" Paired) == yes ]] || die "$name didn't pair. Put it in pairing mode again (most flash quickly then) and try once more."
  [[ $(info_field "$info" Trusted) == yes ]] || bluetoothctl trust "$mac" >/dev/null 2>&1
  if [[ $(info_field "$info" Connected) == yes ]]; then say "$name is paired and connected"
  else say "$name is paired; it connects when it's switched on"; fi
}

connect() {
  local mac; mac=$(mac_of "${1:-}") || exit 1; need_ready
  bluetoothctl connect "$mac" >/dev/null 2>&1 || die "It didn't connect. Is it on, and near the server?"
  say "Connected"
}
disconnect() {
  local mac; mac=$(mac_of "${1:-}") || exit 1; need_ready
  bluetoothctl disconnect "$mac" >/dev/null 2>&1
  say "Disconnected"
}
forget() {
  local mac; mac=$(mac_of "${1:-}") || exit 1; need_ready
  bluetoothctl remove "$mac" >/dev/null 2>&1 || die "The server didn't know that device."
  say "Forgotten: pair it again to use it"
}
power() {
  need_ready
  case ${1:-} in
    on) bluetoothctl power on >/dev/null 2>&1 || die "The adapter wouldn't switch on." ;;
    off) bluetoothctl power off >/dev/null 2>&1 ;;
    *) die "Power on or off." ;;
  esac
  status
}

case ${1:-} in
  status) status ;;
  setup) setup ;;
  scan) scan ;;
  pair|connect|disconnect|forget) "$1" "${2:-}" ;;
  power) power "${2:-}" ;;
  *) die "Usage: bluetooth status|setup|scan|pair|connect|disconnect|forget|power" ;;
esac
