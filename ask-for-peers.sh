#!/usr/bin/env bash
# Asks the trackers for more peers for downloads that are stuck: downloading, but with no peers or
# no speed. install.sh installs this as /usr/lib/wapa-box/ask-for-peers and runs it every 30
# minutes with wapa-box-peers.timer. Trackers set how often they may be asked, usually every 30
# minutes or so, which is why it doesn't run more often. Turn it off with:
#   sudo systemctl disable --now wapa-box-peers.timer
set -euo pipefail

RPC=${TR_RPC:-http://127.0.0.1:9091/transmission/rpc}

# Transmission answers the first request with 409 and the session id to send from then on.
# Transmission not answering (stopped for an update, or restarting) isn't a failure: next time.
if ! head=$(curl -s -o /dev/null -D - "$RPC"); then
  echo "Transmission isn't answering; trying again next time"
  exit 0
fi
sid=$(tr -d '\r' <<<"$head" | sed -n 's/^[Xx]-[Tt]ransmission-[Ss]ession-[Ii]d: *//p')
call() { curl -fsS -H "X-Transmission-Session-Id: $sid" --data-binary "$1" "$RPC"; }

ids=$(call '{"method":"torrent-get","arguments":{"fields":["id","status","peersConnected","rateDownload"]}}' |
  jq -c '[.arguments.torrents[] | select(.status == 4 and (.peersConnected == 0 or .rateDownload == 0)) | .id]')
if [[ $ids == '[]' ]]; then exit 0; fi
call "{\"method\":\"torrent-reannounce\",\"arguments\":{\"ids\":$ids}}" >/dev/null
echo "Asked for more peers for downloads $ids"
