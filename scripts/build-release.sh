#!/usr/bin/env sh
# Builds dist/shuffle-with-v<version>.zip with only what users need.
# The version comes from the "// VERSION:" header in src/shuffle-with.js.
# Usage: sh scripts/build-release.sh   (or: npm run build)
set -eu
cd "$(dirname "$0")/.."

version="$(sed -n 's|^// VERSION: *||p' src/shuffle-with.js | tr -d '\r')"
[ -n "$version" ] || { echo "No // VERSION: header in src/shuffle-with.js" >&2; exit 1; }

pkg_version="$(node -p "require('./package.json').version")"
[ "$version" = "$pkg_version" ] || {
  echo "Version mismatch: src/shuffle-with.js says $version, package.json says $pkg_version" >&2
  exit 1
}

name="shuffle-with-v$version"
stage="dist/$name"
rm -rf dist
mkdir -p "$stage"

cp src/shuffle-with.js scripts/install.cmd scripts/install.ps1 scripts/install.sh LICENSE "$stage/"
cp release/README.md "$stage/README.md"

if command -v zip >/dev/null 2>&1; then
  (cd dist && zip -qr "$name.zip" "$name")
else
  # Git Bash on Windows usually has no zip; Python's zipfile does the same job.
  py="$(command -v python3 || command -v python)"
  (cd dist && "$py" -m zipfile -c "$name.zip" "$name")
fi

echo "$version" > dist/VERSION
echo "Built dist/$name.zip"
