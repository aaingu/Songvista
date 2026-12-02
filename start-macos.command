#!/bin/sh
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 20.6 or newer is required. Install it from https://nodejs.org/ and run this file again."
  read -r _
  exit 1
fi
HOST=127.0.0.1 PORT=4173 node server.mjs &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true' EXIT INT TERM
sleep 1
open "http://127.0.0.1:4173" >/dev/null 2>&1 || true
wait "$server_pid"
