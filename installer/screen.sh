#!/usr/bin/env bash
# The USB installer's and first boot's screen, run inside cage: each screen turned and scaled the
# way wapa-box's TV screen does it (kiosk.sh --screens-once, every 2 s: the Legion Go's portrait
# panel turned to landscape, a TV plugged in gets the page), then the page in Chromium, full screen.
#   cage -s -m last -- bash installer/screen.sh [URL]
URL=${1:-http://127.0.0.1:8090/}
REPO=$(dirname "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")")
( while :; do bash "$REPO/kiosk.sh" --screens-once >/dev/null 2>&1; sleep 2; done ) &
exec chromium --kiosk --ozone-platform=wayland --no-first-run --noerrdialogs --password-store=basic \
  --disable-features=Translate --check-for-update-interval=31536000 "$URL"
