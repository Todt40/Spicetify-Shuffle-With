#!/usr/bin/env sh
# Copies the extension into Spicetify's Extensions folder, registers it and applies it.
# Usage: npm run install:unix   or   sh scripts/install.sh
set -eu

command -v spicetify >/dev/null 2>&1 || {
  echo "spicetify not found. Install it first: https://spicetify.app/docs/getting-started" >&2
  exit 1
}

src="$(dirname "$0")/../src/shuffle-with.js"
dest="$(dirname "$(spicetify -c)")/Extensions"   # folder that contains config-xpui.ini

mkdir -p "$dest"
cp "$src" "$dest/"
echo "[shuffle-with] copied to $dest"

spicetify config extensions shuffle-with.js
spicetify apply
