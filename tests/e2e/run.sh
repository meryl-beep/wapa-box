#!/usr/bin/env bash
# Runs the browser tests against the preview (preview/, with its stand-in servers).
# Needs node, and once: (cd tests/e2e && npm install && npx playwright install chromium),
# and python for the static file server.
#   tests/e2e/run.sh            every suite
#   tests/e2e/run.sh sign-in    one suite: accounts, airing, anime, cast, connection, downloads, files, games, lockdown, minecraft, notifications, nyaa,
#                               offline, osk, playback, requests, saved, search, seerrjobs, settings, sign-in, syncplay, system, tools, tv-mode, tv-typing,
#                               repair, or vpn
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
PORT=${PORT:-8791}
python3 -m http.server "$PORT" --bind 127.0.0.1 >/dev/null 2>&1 &
server=$!
trap 'kill "$server" 2>/dev/null' EXIT
sleep 1
failed=0
for suite in ${1:-accounts airing anime cast connection downloads files games lockdown minecraft notifications nyaa offline playback requests saved search seerrjobs settings sign-in syncplay system repair tools tv-mode tv-typing osk vpn}; do
  echo "== $suite"
  out=$(node "tests/e2e/$suite.js" "http://127.0.0.1:$PORT" 2>&1)
  status=$?
  # Each FAIL with the lines under it that say why (indented), and the count.
  awk '/^FAIL/ { f = 1; print; next } f && /^      / { print; next } { f = 0 } /^[0-9]+ passed/ { print; n = 1 } END { exit !n }' <<<"$out" \
    || { failed=1; tail -n 20 <<<"$out"; }
  # Some suites count their failures without changing their exit status, so a FAIL line counts too.
  if [[ $status -ne 0 ]] || grep -q '^FAIL' <<<"$out"; then failed=1; fi
done
exit "$failed"
