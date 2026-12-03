#!/usr/bin/env bash
# The TV screen: wapa-box full-screen in Chromium, in the cage compositor, on a screen connected
# to the server. install.sh --with-kiosk installs this as /usr/lib/wapa-box/kiosk, and greetd runs
# it at boot as the wapa-tv user. If the browser closes or crashes, it starts again; if it keeps
# closing within seconds, this gives up and greetd shows its text login instead.
#
# More than one screen (a handheld like the Legion Go by a TV): cage shows wapa-box on the screen
# plugged in last, so plugging in a TV moves it there and unplugging moves it back. Inside cage, a
# watcher (screens_once, every 2 s) gives each screen its own size, turns a portrait built-in
# panel to landscape, and moves the sound to the TV's HDMI or DisplayPort output while one is
# plugged in.
#   KIOSK_SCALE in /etc/wapa-box.conf    how big to draw it (1.5 for 1.5x); worked out per screen if unset
#   KIOSK_ROTATE in /etc/wapa-box.conf   how to turn a portrait built-in panel: 90 (default), 270, 180 or normal
set -uo pipefail

CONF=${WAPA_CONF:-/etc/wapa-box.conf}
DRM=${WAPA_DRM:-/sys/class/drm}
saved() { sed -n "s/^$1=//p" "$CONF" 2>/dev/null | tail -n 1; }

# Inside cage (kiosk --in-cage chromium ...): Play on TV's game launcher first, when it's installed
# (install.sh puts it there with --with-kiosk and --with-games), so the RetroArch it starts is a
# window of this session; cage shows the newest window full screen, so a game covers the browser
# until it ends. Then the browser. When the browser closes, the launcher stops too (and with it a
# game still running, its save sent back first). Its log goes to the TV screen's log, like this.
TV_LAUNCH=${WAPA_TV_LAUNCH:-/usr/lib/wapa-box/tv-launch}

# Size: wapa-box is laid out for about 1280 pixels across, which reads well from the sofa, so a
# 1080p screen draws it 1.5 times as big and a 4K one 3 times. KIOSK_SCALE, when set, wins.
scale_for() {
  local s; s=$(saved KIOSK_SCALE)
  if [[ $s =~ ^[0-9]+(\.[0-9]+)?$ ]]; then echo "$s"; return; fi
  awk -v w="${1:-1920}" 'BEGIN { s = int(w / 1280 * 4 + 0.5) / 4; if (s < 1) s = 1; print s }'
}
internal() { [[ $1 =~ ^(eDP|LVDS|DSI) ]]; }

# One look at the screens (wlr-randr, inside cage): each one's size and turn, then the sound.
SOUND_STATE=${WAPA_KIOSK_SOUND:-${XDG_RUNTIME_DIR:-/tmp}/wapa-kiosk-sound}
screens_once() {
  command -v wlr-randr >/dev/null 2>&1 || return 0
  local json name w h tf sc want_tf want_sc wide tv=no
  json=$(wlr-randr --json 2>/dev/null) || return 0
  while IFS=$'\x1f' read -r name w h tf sc; do
    [[ -n $name && $w =~ ^[0-9]+$ && $h =~ ^[0-9]+$ ]] || continue
    want_tf=$tf
    wide=$w
    if internal "$name"; then
      # A panel made portrait (the Legion Go's) is turned to lie across, like the device in your hands.
      if (( h > w )); then
        want_tf=$(saved KIOSK_ROTATE)
        [[ $want_tf =~ ^(90|180|270|normal)$ ]] || want_tf=90
        wide=$h
      fi
    else
      tv=yes
    fi
    want_sc=$(scale_for "$wide")
    if [[ $want_tf != "$tf" ]] || awk -v a="$sc" -v b="$want_sc" 'BEGIN { d = a - b; exit !(d > 0.01 || d < -0.01) }'; then
      echo "$(date -Is) screen $name, ${w}x${h}: drawing at ${want_sc}x, turned $want_tf"
      wlr-randr --output "$name" --transform "$want_tf" --scale "$want_sc" || true
    fi
  done < <(jq -r '.[] | select(.enabled) | (.modes | map(select(.current)) | first // {}) as $m
    | [.name, ($m.width // ""), ($m.height // ""), (.transform // "normal"), (.scale // 1)] | map(tostring) | join("\u001f")' <<<"$json" 2>/dev/null)
  sound "$tv"
}

# The sound goes to a TV's HDMI or DisplayPort output while one is plugged in, and back to the
# device's own speakers after. Only when that changes, so a choice made by hand otherwise stays.
sound() {
  local tv=$1 was='' sink
  command -v pactl >/dev/null 2>&1 || return 0
  was=$(cat "$SOUND_STATE" 2>/dev/null)
  [[ $was == "$tv" ]] && return 0
  if [[ $tv == yes ]]; then
    sink=$(pactl list short sinks 2>/dev/null | awk 'tolower($2) ~ /hdmi|displayport/ { print $2; exit }')
  else
    sink=$(pactl list short sinks 2>/dev/null | awk 'tolower($2) !~ /hdmi|displayport/ { print $2; exit }')
  fi
  # No such output yet (a TV's sound can show up a moment after its picture): look again next time.
  [[ -n $sink ]] || return 0
  echo "$(date -Is) sound to $sink"
  pactl set-default-sink "$sink" && printf '%s\n' "$tv" > "$SOUND_STATE"
}

if [[ ${1:-} == --screens-once ]]; then screens_once; exit 0; fi

if [[ ${1:-} == --in-cage ]]; then
  shift
  rm -f -- "$SOUND_STATE"
  ( while :; do screens_once; sleep 2; done ) &
  watcher=$!
  launcher=
  if [[ -f $TV_LAUNCH ]]; then
    python3 -I "$TV_LAUNCH" &
    launcher=$!
  fi
  "$@"
  rc=$?
  kill "$watcher" 2>/dev/null
  if [[ -n $launcher ]]; then
    kill "$launcher" 2>/dev/null
    wait "$launcher"
  fi
  exit "$rc"
fi

# What happens here goes to a small log in the home folder, kept under a megabyte.
LOG=$HOME/kiosk.log
if [[ -f $LOG ]] && (( $(stat -c %s "$LOG") > 1000000 )); then mv -f -- "$LOG" "$LOG.1"; fi
exec >>"$LOG" 2>&1
echo "==== $(date -Is) starting the TV screen"

PORT=$(saved PORT)
URL="http://127.0.0.1:${PORT:-8080}/?tv"

# With wlr-randr, the watcher sizes each screen. Without it, one size for the browser, from the
# first screen connected.
size_flag=()
if ! command -v wlr-randr >/dev/null 2>&1; then
  width=
  for c in "$DRM"/card*-*; do
    [[ $(cat "$c/status" 2>/dev/null) == connected ]] || continue
    width=$(head -n 1 "$c/modes" 2>/dev/null | cut -dx -f1)
    [[ -n $width ]] && break
  done
  scale=$(scale_for "$width")
  echo "Screen ${width:-unknown} pixels wide; drawing at ${scale}x"
  size_flag=(--force-device-scale-factor="$scale")
fi

# Chromium, locked to wapa-box by the policy in /etc/chromium/policies/managed/wapa-box.json.
# The video flags let it decode on the GPU (VA-API); their names change between Chromium
# versions, so check chrome://gpu on another profile if videos stutter.
# shellcheck disable=SC2054  # the commas are inside flag values
flags=(
  --kiosk --ozone-platform=wayland "${size_flag[@]}"
  --no-first-run --noerrdialogs --disable-infobars --disable-session-crashed-bubble
  --password-store=basic --autoplay-policy=no-user-gesture-required --check-for-update-interval=31536000
  --enable-features=AcceleratedVideoDecodeLinuxGL,AcceleratedVideoDecodeLinuxZeroCopyGL,VaapiIgnoreDriverChecks
  --disable-features=Translate,MediaRouter
)

quick=0
while :; do
  # After a crash Chromium offers to restore the last pages; tell it the last run ended well.
  prefs=$HOME/.config/chromium/Default/Preferences
  if [[ -f $prefs ]]; then sed -i 's/"exited_cleanly":false/"exited_cleanly":true/; s/"exit_type":"[^"]*"/"exit_type":"Normal"/' "$prefs"; fi
  start=$SECONDS
  # -m last: the screen plugged in last (a TV) gets wapa-box.
  cage -s -m last -- "$0" --in-cage chromium "${flags[@]}" "$URL"
  rc=$?
  echo "$(date -Is) the browser closed (status $rc)"
  # Closing within seconds, again and again, means something's wrong (often no screen).
  if (( SECONDS - start < 15 )); then quick=$((quick + 1)); else quick=0; fi
  if (( quick >= 5 )); then
    echo "It closed 5 times in a row within seconds, so the TV screen stops here. The log above says why."
    exit 1
  fi
  sleep 2
done
