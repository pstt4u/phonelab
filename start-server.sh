#!/bin/bash
# Starts the Phone Lab page server in the background (as the normal user).
DIR="$(cd "$(dirname "$0")" && pwd)"
source "$DIR/config.env"
mkdir -p "$DIR/run" "$DIR/logs"

if /usr/bin/curl -s -m 2 "http://127.0.0.1:$PORT/api/ping" >/dev/null 2>&1; then
  exit 0
fi

nohup "$NODE_BIN" "$DIR/server.js" > "$DIR/logs/server.log" 2>&1 &

for i in $(seq 1 40); do
  /usr/bin/curl -s -m 1 "http://127.0.0.1:$PORT/api/ping" >/dev/null 2>&1 && exit 0
  sleep 0.25
done
echo "Phone Lab server did not start, see $DIR/logs/server.log" >&2
exit 1
