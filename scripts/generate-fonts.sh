#!/bin/sh
# Generate AllFonts.js, the web fonts and presentation themes using the official v10.0.0 binaries.
# Called by scripts/fetch-documentserver.sh after extraction: the deb does not ship these files
# (its postinst generates them), and the editor cannot start without sdkjs/common/AllFonts.js.
# This is not compiling x2t.
set -eu
ROOT="$(cd "$(dirname "$0")/.." && pwd)/vendor/documentserver-v10.0.0"
DIR="$ROOT/var/www/onlyoffice/documentserver"
export LD_LIBRARY_PATH="$DIR/server/FileConverter/bin${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

mkdir -p "$DIR/fonts" "$ROOT/var/www/onlyoffice/Data/custom-fonts"

echo "Generating AllFonts.js..."
"$DIR/server/tools/allfontsgen" \
  --input="$DIR/core-fonts" \
  --input="$ROOT/var/www/onlyoffice/Data/custom-fonts" \
  --allfonts-web="$DIR/sdkjs/common/AllFonts.js" \
  --allfonts="$DIR/server/FileConverter/bin/AllFonts.js" \
  --images="$DIR/sdkjs/common/Images" \
  --selection="$DIR/server/FileConverter/bin/font_selection.bin" \
  --output-web="$DIR/fonts" \
  --use-system="true" \
  --use-system-user-fonts="false"
echo "AllFonts.js done"

echo "Generating presentation themes..."
"$DIR/server/tools/allthemesgen" \
  --converter-dir="$DIR/server/FileConverter/bin" \
  --src="$DIR/sdkjs/slide/themes" \
  --output="$DIR/sdkjs/common/Images"

"$DIR/server/tools/allthemesgen" \
  --converter-dir="$DIR/server/FileConverter/bin" \
  --src="$DIR/sdkjs/slide/themes" \
  --output="$DIR/sdkjs/common/Images" \
  --postfix="ios" \
  --params="280,224"

"$DIR/server/tools/allthemesgen" \
  --converter-dir="$DIR/server/FileConverter/bin" \
  --src="$DIR/sdkjs/slide/themes" \
  --output="$DIR/sdkjs/common/Images" \
  --postfix="android" \
  --params="280,224"
echo "themes done"

# The official postinst (usr/bin/documentserver-generate-allfonts.sh) also
# rebuilds the converter's JS code caches after the fonts; without
# sdkjs/*/sdk-all.cache the spreadsheet assembly in x2t failed on every save
# ("TypeError: Cannot read property 'length' of null", DoctRenderer error
# "open"), so edits to xlsx never reached the file (CES 2026-12-10).
echo "Generating js caches..."
( cd "$DIR/server/FileConverter/bin" && ./x2t -create-js-cache )
for t in word cell slide; do
  test -s "$DIR/sdkjs/$t/sdk-all.cache" || { echo "missing $DIR/sdkjs/$t/sdk-all.cache" >&2; exit 1; }
done
echo "js caches done"
