#!/usr/bin/env bash
# LEGACY / debug only. The app backend now starts DocService itself
# (unix socket via ds-preload.so when possible). Do not use this for
# normal local runs; see notes/RUN.md.

set -euo pipefail
ROOT=/workspace/onlyoffice-dopame-migration
DS="$ROOT/vendor/documentserver-v10.0.0/var/www/onlyoffice/documentserver"
export NODE_ENV=production-linux
export NODE_CONFIG_DIR="$ROOT/ds-config"
export NODE_DISABLE_COLORS=1
export APPLICATION_NAME=ONLYOFFICE
export PKG_NATIVE_CACHE_PATH="$ROOT/ds-data/pkg-cache"
export LD_LIBRARY_PATH="$DS/server/FileConverter/bin${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
export SUPPRESS_NO_CONFIG_WARNING=1
cd "$DS/server/DocService"
exec "$DS/server/DocService/docservice"
