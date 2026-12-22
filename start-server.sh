#!/bin/bash
# Starts the Phone Lab page server in the background (as the normal user).
DIR="$(cd "$(dirname "$0")" && pwd)"
source "$DIR/config.env"
mkdir -p "$DIR/run" "$DIR/logs"

# Another program on this port must not count as Phone Lab.
lab_answers() { /usr/bin/curl -sf --noproxy '*' -m 2 "http://127.0.0.1:$PORT/api/ping" 2>/dev/null | grep -q '"ok":true'; }
lab_answers && exit 0

nohup "$NODE_BIN" "$DIR/server.js" > "$DIR/logs/server.log" 2>&1 &

for i in $(seq 1 40); do
  lab_answers && exit 0
  sleep 0.25
done
echo "Phone Lab server did not start, see $DIR/logs/server.log" >&2
exit 1
