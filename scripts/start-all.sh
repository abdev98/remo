#!/usr/bin/env bash
set -e
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "Starting Remo Relay Server in background..."
cd "$DIR/relay-server"
npm start &
RELAY_PID=$!
sleep 1

cleanup() {
  echo "Stopping Remo Relay Server (PID $RELAY_PID)..."
  kill "$RELAY_PID" 2>/dev/null || true
}
trap cleanup EXIT

echo "Launching Remo Desktop App..."
cd "$DIR/desktop-app"
npm start
