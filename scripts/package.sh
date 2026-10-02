#!/bin/sh
# Builds the Chrome Web Store upload: only the extension's runtime files,
# manifest without version_name or key, refused if a REPLACE- / REPLACE_ placeholder
# is left in or the test suite fails. Output: <outdir>/catch-finder-<version>.zip (default dist/).
#   sh scripts/package.sh [outdir]
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
OUT=${1:-"$ROOT/dist"}
FILES="manifest.json background.js content.js tiers.js auth-core.js nano-core.js
offscreen.html offscreen.js options.html options.js popup.html popup.js overlay.css icons"

STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT
for f in $FILES; do
  [ -e "$ROOT/$f" ] || { echo "package: missing $f" >&2; exit 1; }
  cp -R "$ROOT/$f" "$STAGE/"
done

if HITS=$(grep -rnE 'REPLACE[-_]' "$STAGE"); then
  echo "package: refusing to build, placeholder left in:" >&2
  echo "$HITS" | sed "s|$STAGE/||" >&2
  exit 1
fi

(cd "$ROOT" && sh test/run-all.sh) || { echo "package: refusing to build, tests fail" >&2; exit 1; }

VERSION=$(python3 - "$STAGE/manifest.json" <<'PY'
import json, sys
p = sys.argv[1]
m = json.load(open(p))
m.pop("version_name", None)  # the developer Force-Pro row must never ship
m.pop("key", None)           # dev-only pinned ID; the store assigns its own
json.dump(m, open(p, "w"), indent=2, ensure_ascii=False)
print(m["version"])
PY
)

mkdir -p "$OUT"
ZIP="$OUT/catch-finder-$VERSION.zip"
rm -f "$ZIP"
(cd "$STAGE" && find . -name .DS_Store -delete && zip -qrX "$ZIP" .)
echo "package: $ZIP ($(unzip -Z1 "$ZIP" | wc -l | tr -d ' ') files)"
