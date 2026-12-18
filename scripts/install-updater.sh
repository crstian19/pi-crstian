#!/bin/sh
# Installs the daily updater as a systemd user timer pointing at this checkout.
set -eu
repo=$(cd "$(dirname "$0")/.." && pwd)
units="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
mkdir -p "$units"
sed "s#@REPO@#$repo#g" "$repo/systemd/pi-crstian-update.service" > "$units/pi-crstian-update.service"
cp "$repo/systemd/pi-crstian-update.timer" "$units/pi-crstian-update.timer"
systemctl --user daemon-reload
systemctl --user enable --now pi-crstian-update.timer
systemctl --user list-timers pi-crstian-update.timer --no-pager
