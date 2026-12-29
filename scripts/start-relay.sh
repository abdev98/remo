#!/usr/bin/env bash
set -e
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
echo "Starting Remo Relay Server on ws://0.0.0.0:8080 ..."
cd "$DIR/relay-server"
npm start
