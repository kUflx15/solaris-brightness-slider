#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="solaris-brightness-slider@kuflx15.github.io"

"$DIR/package.sh"
gnome-extensions install --force "$DIR/dist/${UUID}.shell-extension.zip"

echo "Installed $UUID."
echo "If this is a fresh UUID on Wayland, log out and back in, then run:"
echo "  gnome-extensions enable $UUID"
