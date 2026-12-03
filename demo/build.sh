#!/usr/bin/env bash
# Builds the standalone demo: the app with the preview's stand-in servers, as plain files that
# any static host can serve (it is what the published demo page is made from).
#   demo/build.sh [output folder]     default: demo/out
# The player shows demo/demo.mp4 for every title: a generated test card with a running clock.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=${1:-demo/out}
rm -rf -- "$OUT"
mkdir -p "$OUT"
cp -r web/css web/js web/fonts web/vendor web/save-writer.js "$OUT/"
cp preview/mock.js demo/demo-shim.js "$OUT/"
cp demo/demo.mp4 "$OUT/"
# The same page as web/index.html, with the demo's glue and the stand-in servers loaded first.
sed -e 's#<title>wapa-box</title>#<title>wapa-box demo</title>#' \
    -e 's#  <script src="js/theme.js"></script>#  <script src="demo-shim.js"></script>\n  <script src="js/theme.js"></script>#' \
    -e 's#  <script src="js/core.js"></script>#  <script src="mock.js"></script>\n  <script src="js/core.js"></script>#' \
    web/index.html > "$OUT/index.html"
echo "Demo built in $OUT. Try it: python3 -m http.server -d $OUT 8790"
