#!/usr/bin/env sh
# Prints the "API surface" of the official Shuffle+ extension: every line that touches
# Spotify internals (Platform, CosmosAsync, the queue, ...). Line numbers and indentation
# are stripped, so only real API changes show up in a diff, not code moving around.
#
# Usage: sh scripts/upstream-api.sh > upstream/shuffle-plus.api.txt
set -eu
URL="https://raw.githubusercontent.com/spicetify/cli/main/Extensions/shuffle%2B.js"

curl -fsSL "$URL" \
  | grep -E 'Platform\.|CosmosAsync|_queue|_client|setQueue|addToQueue|clearQueue|Player\.(next|playUri|data)|updateContext|getContents|sp://|api\.spotify\.com|URI\.Type|ContextMenu|PopupModal' \
  | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//; s/\r$//' \
  | sort -u
