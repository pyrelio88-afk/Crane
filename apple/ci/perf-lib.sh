#!/bin/bash
# Helpers for the conversation-area performance gate (sourced by .github/workflows/apple.yml).
# Each client gets a fresh fixture (same seed), so a stream into session A by one client never changes what the next one sees.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
OUT="${PERF_OUT:-$ROOT/apple/perf/.out}"
mkdir -p "$OUT"

# start_fixture <name> [extra env…] → sets FIXTURE_PID and CONTROL
start_fixture() {
  local name="$1"; shift
  local dir="$OUT/fixture-$name"
  rm -rf "$dir"; mkdir -p "$dir"
  env "$@" node "$ROOT/apple/perf/fixture.mjs" --out "$OUT" > "$dir.log" 2>&1 &
  FIXTURE_PID=$!
  for _ in $(seq 1 240); do
    if grep -q "CRANE-PERF-READY" "$dir.log" 2>/dev/null; then break; fi
    if ! kill -0 "$FIXTURE_PID" 2>/dev/null; then cat "$dir.log"; echo "fixture exited"; return 1; fi
    sleep 0.5
  done
  CONTROL=$(grep -o 'CRANE-PERF-READY http://127.0.0.1:[0-9]*' "$dir.log" | awk '{print $2}')
  test -n "$CONTROL" || { cat "$dir.log"; return 1; }
  grep "CRANE-PERF-READY" "$dir.log"
}

stop_fixture() {
  kill "$FIXTURE_PID" 2>/dev/null || true
  wait "$FIXTURE_PID" 2>/dev/null || true
  rm -f "$OUT/fixture.json"   # the throwaway local-session token of that Core
}

# wait_done <client> <seconds>: until the client logged "done" to the fixture
wait_done() {
  local client="$1" secs="$2"
  for _ in $(seq 1 "$secs"); do
    if grep -qx "done" "$OUT/log-$client.txt" 2>/dev/null; then return 0; fi
    sleep 1
  done
  echo "timed out waiting for $client"; cat "$OUT/log-$client.txt" 2>/dev/null || true
  return 1
}
