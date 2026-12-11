#!/usr/bin/env bash
set -euo pipefail

if [ $# -lt 1 ]; then
  echo "usage: $0 <ssh-host> [arch]" >&2
  echo "Builds the server, copies it to <ssh-host> and installs it as a systemd service." >&2
  echo "The ssh user needs root (or passwordless sudo)." >&2
  exit 1
fi

HOST=$1
ARCH=${2:-amd64}
cd "$(dirname "$0")"

# ----

rm -f server/extension.zip
(cd extension && zip -qrX ../server/extension.zip . -x 'icons/icon.svg')
CGO_ENABLED=0 GOOS=linux GOARCH=$ARCH go -C server build -trimpath -ldflags="-s -w" -o ../mimir-server .

scp -q mimir-server server/mimir.service "$HOST":/tmp/

ssh "$HOST" 'SUDO=$([ "$(id -u)" = 0 ] || echo sudo); set -e
$SUDO install -m 755 /tmp/mimir-server /usr/local/bin/mimir-server
$SUDO install -m 644 /tmp/mimir.service /etc/systemd/system/mimir.service
rm -f /tmp/mimir-server /tmp/mimir.service
command -v restorecon >/dev/null && $SUDO restorecon /usr/local/bin/mimir-server /etc/systemd/system/mimir.service || true
$SUDO systemctl daemon-reload
$SUDO systemctl enable --now mimir.service
$SUDO systemctl restart mimir.service
sleep 1
curl -fsS http://127.0.0.1:8585/api/ping && echo'

echo "Mimir is running on $HOST at 127.0.0.1:8585. Put a reverse proxy with HTTPS in front of it (see server/Caddyfile.example)."
