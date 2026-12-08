#!/bin/bash
# 官方 ONLYOFFICE Docs Community 10.0.0-169 Linux 包。体积超过 GitHub 单文件限制，不能进仓库。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
mkdir -p vendor
DEB="vendor/onlyoffice-documentserver_amd64.deb"
SHA="c841776e56f4987d38516f5718d7b87b89263436178a03a4bee29fd748a11c20"
URL="${ONLYOFFICE_DEB_URL:-https://github.com/ONLYOFFICE/DocumentServer/releases/download/v10.0.0/onlyoffice-documentserver_amd64.deb}"

if [ ! -f "$DEB" ]; then
  echo "Downloading $URL"
  curl -L --fail -o "$DEB" "$URL"
fi
echo "$SHA  $DEB" | sha256sum -c -
rm -rf vendor/documentserver-v10.0.0
mkdir -p vendor/documentserver-v10.0.0
dpkg-deb -x "$DEB" vendor/documentserver-v10.0.0
echo "Extracted to vendor/documentserver-v10.0.0"
bash "$ROOT/scripts/generate-fonts.sh"
