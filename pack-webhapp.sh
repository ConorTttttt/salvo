#!/usr/bin/env bash
# Build everything and produce workdir/salvo.webhapp — the bundle a
# Holochain runtime (Kangaroo, the Launcher, hc-spin) installs: the .happ plus
# a zip of the built UI.
#
#   nix develop -c ./pack-webhapp.sh
set -euo pipefail
cd "$(dirname "$0")"

echo "› zomes -> wasm -> .dna -> .happ"
./build-happ.sh

echo "› build + zip the UI"
( cd ui && npm install --silent && npm run package )

echo "› pack web-happ"
hc web-app pack workdir --output workdir/salvo.webhapp

echo "✓ $(pwd)/workdir/salvo.webhapp"
