#!/usr/bin/env bash
# wapa-box's first boot, after the USB installer (wapa-box-firstboot.service, as root, once).
# While it works, the screen shows its progress page (installer.py --firstboot, on 127.0.0.1:8090,
# shown by greetd + cage + Chromium as the admin). It:
#   1. waits for the network (the Wi-Fi the installer joined),
#   2. runs setup-tui.sh --unattended with the installer's answers, as the admin, with sudo that
#      doesn't ask for this one run (a drop-in, removed after),
#   3. on success deletes the answers (the passwords in them) and turns itself off; the page shows
#      what's left to do by hand (the router, for use away from home) and its Continue restarts
#      into wapa-box's TV screen (or the restart comes by itself after half an hour); on failure the page shows which part and its log, and Try again
#      runs it once more.
set -uo pipefail

DIR=${WAPA_FIRSTBOOT_DIR:-/var/lib/wapa-box/firstboot}
RUN=${WAPA_FIRSTBOOT_RUN:-/run/wapa-box-firstboot}
LOG=${WAPA_FIRSTBOOT_LOG:-/var/log/wapa-box-firstboot.log}
SUDOERS=${WAPA_FIRSTBOOT_SUDOERS:-/etc/sudoers.d/90-wapa-box-firstboot}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
REPO=$(dirname "$HERE")
SETUP_TUI=${WAPA_SETUP_TUI:-$REPO/setup-tui.sh}
USER_NAME=${WAPA_USER:-$(sed -n 's/^USERNAME=//p' "$DIR/user" 2>/dev/null)}
WAIT_NET=${WAPA_FIRSTBOOT_NET_WAIT:-300}
HOME_DIR=${WAPA_FIRSTBOOT_HOME:-/home/$USER_NAME}

[[ $USER_NAME =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || { echo "No admin account named in $DIR/user" >&2; exit 1; }
[[ -f $DIR/answers ]] || { echo "Nothing to do: no $DIR/answers" >&2; exit 0; }
umask 077
mkdir -p "$RUN"
state() { printf '%s\n' "$1" > "$RUN/state"; }   # working | net | failed | done
note() { printf '%s %s\n' "$(date -Is)" "$*" >> "$LOG"; }

# The progress page.
python3 -I "$HERE/installer.py" --firstboot &
page=$!
cleanup() {
  rm -f -- "$SUDOERS"
  kill "$page" 2>/dev/null
}
trap cleanup EXIT

# 1. The network: wapa-box downloads its packages.
state net
note "Waiting for the network"
for ((i = 0; i < WAIT_NET; i += 2)); do
  if [[ $(nmcli -t networking connectivity check 2>/dev/null) == full ]]; then break; fi
  sleep 2
done

while :; do
  state working
  note "Setting up wapa-box"
  # 2. sudo for this run only, for the admin.
  printf '%s ALL=(ALL:ALL) NOPASSWD: ALL\n' "$USER_NAME" > "$SUDOERS.tmp"
  chmod 440 "$SUDOERS.tmp"
  mv -f -- "$SUDOERS.tmp" "$SUDOERS"
  # The answers, readable by the admin alone, in a folder only they can open.
  priv=$(runuser -u "$USER_NAME" -- mktemp -d)
  install -m 600 -o "$USER_NAME" -- "$DIR/answers" "$priv/answers"
  # Proton VPN's file, when the installer was given one: beside them, named in the answers.
  if [[ -f $DIR/vpn.conf ]]; then
    install -m 600 -o "$USER_NAME" -- "$DIR/vpn.conf" "$priv/vpn.conf"
    printf 'VPN_FILE=%s\n' "$priv/vpn.conf" >> "$priv/answers"
  fi
  rc=0
  # The setup with the usual umask: this script's 077 would leave what it writes readable by root alone.
  (umask 022; runuser -u "$USER_NAME" -- env -C "$HOME_DIR" HOME="$HOME_DIR" TERM=dumb \
    bash "$SETUP_TUI" --unattended "$priv/answers" </dev/null >>"$LOG" 2>&1) || rc=$?
  shred -u -- "$priv/answers" "$priv/vpn.conf" 2>/dev/null || rm -f -- "$priv/answers" "$priv/vpn.conf"
  rm -rf -- "$priv"
  rm -f -- "$SUDOERS"
  if (( rc == 0 )); then break; fi
  note "Setup stopped (status $rc)"
  # The page's Try again leaves a mark here: an old one cleared before the page can show Try again.
  rm -f -- "$RUN/retry"
  state failed
  until [[ -e $RUN/retry ]]; do sleep 1; done
  rm -f -- "$RUN/retry"
done

# 3. Done: the passwords go, this doesn't run again, and the TV screen takes over at the restart.
note "Done"
shred -u -- "$DIR/answers" 2>/dev/null || rm -f -- "$DIR/answers"
if [[ -f $DIR/vpn.conf ]]; then shred -u -- "$DIR/vpn.conf" 2>/dev/null || rm -f -- "$DIR/vpn.conf"; fi
# install.sh --with-kiosk took greetd over from this first-boot screen; that screen isn't one to
# go back to with --without-kiosk.
rm -f -- /etc/greetd/config.toml.wapa-box.bak /var/lib/wapa-box/kiosk-previous-dm
systemctl disable wapa-box-firstboot.service >/dev/null 2>&1 || true
rm -f -- "$RUN/continue"
state 'done'
for ((i = 0; i < ${WAPA_FIRSTBOOT_DONE_WAIT:-1800}; i++)); do
  [[ -e $RUN/continue ]] && break
  sleep 1
done
systemctl reboot
