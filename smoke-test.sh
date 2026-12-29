#!/usr/bin/env bash
# End-to-end smoke test: generate two sandboxed conductors, install the hApp on
# both, play a full game between them, and verify it.
#
#   nix develop -c ./smoke-test.sh
#
# Everything is torn down on exit.
set -euo pipefail
cd "$(dirname "$0")"

ROOT=$(mktemp -d)
ADMIN_PORTS=9100,9101
RUN_LOG="$ROOT/conductors.log"

cleanup() {
  [[ -n "${RUN_PID:-}" ]] && kill "$RUN_PID" 2>/dev/null || true
  # Killing `hc` does not stop the conductors it spawned, and a survivor keeps
  # the admin ports. $ROOT is unique to this run, so this matches only ours.
  pkill -f "$ROOT/" 2>/dev/null || true
  [[ -n "${BOOT_PID:-}" ]] && kill "$BOOT_PID" 2>/dev/null || true
  hc sandbox clean >/dev/null 2>&1 || true
  rm -rf "$ROOT"
}
trap cleanup EXIT

if [[ ! -f workdir/battleship.happ ]]; then
  echo "workdir/battleship.happ not found - run ./build-happ.sh first" >&2
  exit 1
fi

# Holochain 0.7 peers connect through an iroh relay. Run the combined
# bootstrap + relay server locally so the test never depends on a public one.
echo "==> starting local bootstrap + relay"
kitsune2-bootstrap-srv >"$ROOT/bootstrap.log" 2>&1 &
BOOT_PID=$!
for _ in $(seq 1 50); do
  grep -q '#kitsune2_bootstrap_srv#running#' "$ROOT/bootstrap.log" && break
  sleep 0.2
done
BOOT_ADDR=$(sed -n 's/.*#kitsune2_bootstrap_srv#listening#\([^#]*\)#.*/\1/p' "$ROOT/bootstrap.log" | head -1)
if [[ -z "$BOOT_ADDR" ]]; then
  echo "bootstrap server did not start" >&2
  cat "$ROOT/bootstrap.log" >&2
  exit 1
fi

echo "==> generating two sandboxes in $ROOT"
hc sandbox clean >/dev/null 2>&1 || true
echo "" | hc sandbox --piped -f "$ADMIN_PORTS" generate workdir/battleship.happ \
  -n 2 -a battleship --in-process-lair -d alice,bob --root "$ROOT" \
  network --bootstrap "http://$BOOT_ADDR" quic "http://$BOOT_ADDR" >/dev/null

echo "==> starting conductors"
echo "" | hc sandbox --piped -f "$ADMIN_PORTS" run -a >"$RUN_LOG" 2>&1 &
RUN_PID=$!

# Both conductors announce "Conductor ready" once their admin interface is up.
for _ in $(seq 1 120); do
  [[ "$(grep -c 'Conductor ready' "$RUN_LOG" 2>/dev/null || true)" -ge 2 ]] && break
  kill -0 "$RUN_PID" 2>/dev/null || break # died early; reported below
  sleep 1
done
if [[ "$(grep -c 'Conductor ready' "$RUN_LOG" 2>/dev/null || true)" -lt 2 ]]; then
  echo "conductors did not start; see $RUN_LOG" >&2
  tail -20 "$RUN_LOG" >&2
  exit 1
fi

# `hc client zome-call` authenticates with a cap secret, which needs granting
# once per conductor. (An app connecting over the app websocket as its own
# agent does not need this.)
echo "==> authorizing zome calls"
for port in 9100 9101; do
  echo "" | hc client zome-call-auth --piped --port "$port" battleship >/dev/null
done

echo "==> playing"
HC_BIN=$(command -v hc) python3 smoke-test.py
