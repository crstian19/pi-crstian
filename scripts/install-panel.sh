#!/bin/sh
# Copies the Mission control panel into the Herdr app. It does not touch your layout:
# see "mission" in the README for the block to add.
set -eu
src="$(cd "$(dirname "$0")/../herdr/mission-control" && pwd)"
dest="${HERDR_APP_HOME:-$HOME/.config/herdr-app}/mods/mission-control"
mkdir -p "$dest"
cp "$src/mod.json" "$src/main.js" "$src/view.js" "$dest/"
echo "Installed in $dest"
if command -v herdr-app >/dev/null; then herdr-app check "$dest"; fi
