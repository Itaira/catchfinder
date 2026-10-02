#!/bin/sh
# Release package: runtime files only, no version_name, refuses placeholders.
#   sh test/package.test.sh
set -u
ROOT=$(cd "$(dirname "$0")/.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

OUT="$TMP/out"
sh "$ROOT/scripts/package.sh" "$OUT" >"$TMP/log" 2>&1 || { cat "$TMP/log"; fail "package.sh exited non-zero"; }
VERSION=$(python3 -c "import json;print(json.load(open('$ROOT/manifest.json'))['version'])")
ZIP="$OUT/catch-finder-$VERSION.zip"
[ -f "$ZIP" ] || fail "no $ZIP"
unzip -Z1 "$ZIP" | sort >"$TMP/list"

for f in manifest.json background.js content.js tiers.js auth-core.js nano-core.js offscreen.html offscreen.js \
         options.html options.js popup.html popup.js overlay.css icons/icon16.png icons/icon32.png icons/icon48.png icons/icon128.png; do
  grep -qx "$f" "$TMP/list" || fail "missing $f"
done
grep -Eq '^(docs|test|supabase|site|scripts|dist|\.superpowers|\.claude)/' "$TMP/list" && fail "dev files in zip: $(grep -E '^(docs|test|supabase|site|scripts)/' "$TMP/list" | head -3)"
STRAY=$(grep -Ev '^icons/' "$TMP/list" | grep -E '\.(md|pem|png|zip)$' | head -1)
[ -n "$STRAY" ] && fail "stray file: $STRAY"

mkdir "$TMP/x" && (cd "$TMP/x" && unzip -q "$ZIP")
python3 -c "import json,sys; m=json.load(open('$TMP/x/manifest.json')); sys.exit(1 if 'version_name' in m or 'key' in m else 0)" || fail "version_name/key still in packaged manifest"
python3 -c "import json,sys; m=json.load(open('$TMP/x/manifest.json')); sys.exit(0 if len(m['description'])<=132 and len(m['name'])<=75 else 1)" || fail "manifest name/description over the store limits"

# A copy of the repo with a placeholder left in must be refused.
COPY="$TMP/copy"
mkdir "$COPY" && (cd "$ROOT" && tar cf - --exclude=./dist --exclude=./.superpowers --exclude=./supabase --exclude=./site . ) | (cd "$COPY" && tar xf -)
echo 'const X = "REPLACE-ME";' >>"$COPY/background.js"
if sh "$COPY/scripts/package.sh" "$TMP/out2" >"$TMP/log2" 2>&1; then fail "placeholder not refused"; fi
grep -q "REPLACE" "$TMP/log2" || fail "refusal message doesn't name the placeholder"
[ -e "$TMP/out2/catch-finder-$VERSION.zip" ] && fail "zip written despite placeholder"

echo "package test passed ($(wc -l <"$TMP/list" | tr -d ' ') files in $(basename "$ZIP"))"
