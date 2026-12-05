#!/usr/bin/env bash
cd "$(dirname "$0")"
[ -d node_modules ] || npm install --omit=dev
while true; do
  node index.js; code=$?
  [ $code -eq 2 ] && exit 2
  echo "Stopped (code $code) - restarting in 5 seconds..."; sleep 5
done
