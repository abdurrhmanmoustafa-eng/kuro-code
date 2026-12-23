#!/bin/bash
# Installs the Kuro Code iPhone app with xtool. Run by install.ps1 inside WSL.
# Usage: install.sh <path of the ios folder, as WSL sees it>
set -e
SRC="$1"
DST="$HOME/apps/K3Labs"
mkdir -p "$DST"
# Builds are much faster from WSL's own disk than from the Windows drive.
rsync -a --delete --exclude .build --exclude xtool --exclude .bsp "$SRC/" "$DST/"
find "$DST" \( -name '*.swift' -o -name '*.yml' -o -name '*.plist' \) -exec sed -i 's/\r$//' {} +
cd "$DST"
"$HOME/.local/bin/xtool" dev run
