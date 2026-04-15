#!/usr/bin/env bash
# Launches the two Node backends + the static frontend server.
# The VS Code extension backend runs inside VS Code itself — start VS Code
# separately (or leave it running) and it will serve on :3131.
#
# Usage:  ./scripts/run-all.sh
# Stops all children on Ctrl+C.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOG_DIR="$ROOT/.logs"
mkdir -p "$LOG_DIR"

PIDS=()
cleanup() {
  echo ""
  echo "Stopping ${#PIDS[@]} background process(es)..."
  for pid in "${PIDS[@]}"; do
    kill "$pid" 2>/dev/null || true
  done
}
trap cleanup INT TERM EXIT

start() {
  local name="$1"; shift
  local dir="$1"; shift
  echo "→ starting $name"
  ( cd "$dir" && "$@" ) >"$LOG_DIR/$name.log" 2>&1 &
  PIDS+=($!)
}

if [ ! -f "$ROOT/backend-direct-api/.env" ]; then
  echo "⚠  backend-direct-api/.env missing — run ./setup.sh first"
fi
if [ ! -f "$ROOT/backend-github-models/.env" ]; then
  echo "⚠  backend-github-models/.env missing — run ./setup.sh first"
fi

start "direct-api"     "$ROOT/backend-direct-api"     npm start
start "github-models"  "$ROOT/backend-github-models"  npm start
start "frontend"       "$ROOT/frontend"               node server.js 3000

sleep 1

# Wait up to ~8 s for the frontend to respond so the browser doesn't land on
# "can't reach 127.0.0.1:3000" if the port is slow to open.
for i in 1 2 3 4 5 6 7 8; do
  if curl -sf http://127.0.0.1:3000/ -o /dev/null 2>&1; then break; fi
  sleep 1
done

cat <<EOF

All started. Logs: $LOG_DIR/<name>.log

  Frontend:         http://127.0.0.1:3000
  VS Code Bridge:   http://127.0.0.1:3131  (inside VS Code — must be running)
  Direct Copilot:   http://127.0.0.1:3132
  GitHub Models:    http://127.0.0.1:3133

Press Ctrl+C to stop everything.

Opening browser…
EOF

# Best-effort browser open; non-fatal if this fails.
if command -v open >/dev/null 2>&1; then
  open "http://127.0.0.1:3000" >/dev/null 2>&1 || true
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "http://127.0.0.1:3000" >/dev/null 2>&1 || true
fi

wait
