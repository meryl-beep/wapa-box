#!/usr/bin/env bash
# Static file server for the offline preview. Serves the project folder;
# open http://localhost:8765/preview/ (add ?login for the sign-in screen).
# Needs Python 3 (on Arch: sudo pacman -S python).
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
port=${1:-8765}
echo "Serving $root on http://localhost:$port/preview/"
exec python3 -m http.server "$port" --bind 127.0.0.1 --directory "$root"
