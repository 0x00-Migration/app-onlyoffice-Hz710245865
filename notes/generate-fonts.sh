#!/bin/sh
# Generate AllFonts.js and presentation themes using the official v10.0.0 binaries.
# This is not compiling x2t.
set -eu
ROOT="/workspace/onlyoffice-dopame-migration/vendor/documentserver-v10.0.0"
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
