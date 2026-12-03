#!/usr/bin/env bash
# Builds the USB installer as a standalone demo: its real pages (installer/web) and wapa-box's
# shared CSS and scripts, with demo/installer-shim.js answering in place of installer.py, as plain
# files any static host can serve.
#   demo/build-installer.sh [output folder]     default: demo/out/installer
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=${1:-demo/out/installer}
rm -rf -- "$OUT"
mkdir -p "$OUT/web/css" "$OUT/web/js" "$OUT/web/vendor/fonts" "$OUT/web/icons" "$OUT/installer"
cp web/css/*.css "$OUT/web/css/"
cp web/js/osk.js web/js/remote.js "$OUT/web/js/"
cp web/vendor/fonts/*.woff2 "$OUT/web/vendor/fonts/"
cp web/icons/icon.svg "$OUT/web/icons/"
cp installer/web/installer.css installer/web/shims.js installer/web/installer.js installer/web/firstboot.js "$OUT/installer/"
cp demo/installer-shim.js "$OUT/"
cat >> "$OUT/installer/installer.css" <<'CSS'

/* The demo's note (demo/installer-shim.js). */
.demo-tag { margin: 0; padding: 8px clamp(20px, 5vw, 64px); background: var(--md-surface-container); color: var(--md-on-surface-variant);
  border-bottom: 1px solid var(--md-outline-variant); font: var(--type-body-small); }
.demo-tag b { color: var(--md-primary-text); }
CSS
# The same pages, with paths relative to the demo and the shim loaded first.
for page in index firstboot; do
  sed -e 's#"/web/#"web/#g' -e 's#"/installer/#"installer/#g' \
      -e 's#  <script src="installer/shims.js"></script>#  <script src="installer-shim.js"></script>\n  <script src="installer/shims.js"></script>#' \
      -e 's#<title>wapa-box · \(.*\)</title>#<title>wapa-box installer demo</title>#' \
      "installer/web/$page.html" > "$OUT/$page.html"
done
echo "Installer demo built in $OUT. Try it: python3 -m http.server -d $OUT 8791"
