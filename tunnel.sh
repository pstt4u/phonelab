#!/bin/bash
# Runs as root (started by Phone Lab.app after the Mac password).
# Keeps the iPhone tunnel up while the Phone Lab server runs; stops it on Quit.
DIR="$(cd "$(dirname "$0")" && pwd)"
source "$DIR/config.env"

PIDFILE="$DIR/run/tunnel.pid"
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  exit 0
fi
rm -f "$DIR/run/stop-tunnel"
echo "[Phone Lab] Password accepted, starting the tunnel…" >> "$DIR/logs/tunnel.log"

export HOME="$USER_HOME"
export APPIUM_HOME="$USER_HOME/.appium"
export PATH="$(dirname "$NODE_BIN"):/usr/bin:/bin:/usr/sbin:/sbin"

"$NODE_BIN" "$APPIUM_JS" driver run xcuitest tunnel-creation >> "$DIR/logs/tunnel.log" 2>&1 &
TPID=$!
echo "$TPID" > "$PIDFILE"
chmod 644 "$DIR/logs/tunnel.log" "$PIDFILE" 2>/dev/null

while kill -0 "$TPID" 2>/dev/null; do
  [ -f "$DIR/run/stop-tunnel" ] && break
  SPID="$(cat "$DIR/run/server.pid" 2>/dev/null)"
  if [ -z "$SPID" ] || ! kill -0 "$SPID" 2>/dev/null; then break; fi
  sleep 2
done

pkill -INT -P "$TPID" 2>/dev/null
kill -INT "$TPID" 2>/dev/null
sleep 2
pkill -KILL -P "$TPID" 2>/dev/null
kill -KILL "$TPID" 2>/dev/null
echo "[Phone Lab] Tunnel stopped." >> "$DIR/logs/tunnel.log"
rm -f "$PIDFILE" "$DIR/run/stop-tunnel"
