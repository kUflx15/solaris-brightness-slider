#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT_DIR="$DIR/dist"

mkdir -p "$OUT_DIR"

(
    cd "$DIR"
    gnome-extensions pack \
        --force \
        --extra-source=ddc_helper.py \
        --extra-source=LICENSE \
        --schema=schemas/org.gnome.shell.extensions.solaris-brightness-slider.gschema.xml \
        -o "$OUT_DIR" \
        .
)

echo "Built EGO bundle: $OUT_DIR/solaris-brightness-slider@kuflx15.github.io.shell-extension.zip"
