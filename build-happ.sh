#!/usr/bin/env bash
# Build the zome wasms, then pack them into a .dna and a .happ.
# Run inside the holonix shell: nix develop -c ./build-happ.sh
set -euo pipefail
cd "$(dirname "$0")"

cargo build --workspace --release --target wasm32-unknown-unknown

hc dna pack dnas/battleship --output dnas/battleship/workdir/battleship.dna
hc dna pack tests/raw_dna --output tests/raw_dna/raw.dna # tests only
hc app pack workdir --output workdir/battleship.happ

echo "built workdir/battleship.happ"
