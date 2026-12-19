#!/usr/bin/env sh
set -eu
DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
if ! command -v node >/dev/null 2>&1; then
  echo "outfold requires Node.js >= 18 (https://nodejs.org)" >&2
  exit 1
fi
exec node "$DIR/bin/outfold.mjs" "$@"
