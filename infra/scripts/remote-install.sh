#!/bin/bash
# Runs ON THE SERVER inside the install dir, as root. Expects, in the current directory:
#   dist/  package.json  package-lock.json  feedboard.json5  feedboard.env  feedboard.service
# Usage: remote-install.sh <dataDir>
set -e

DATA_DIR="$1"
[ -n "$DATA_DIR" ] || { echo "data dir argument required" >&2; exit 1; }
# The service runs as the deploying user (SUDO_USER).
RUN_USER="${SUDO_USER:-root}"

echo "Installing Node dependencies..."
npm ci --omit=dev 2>/dev/null || npm install --omit=dev
chown -R "$RUN_USER" node_modules

echo "Ensuring data directory $DATA_DIR ..."
mkdir -p "$DATA_DIR"
chown -R "$RUN_USER" "$DATA_DIR"

# Config and env file hold admin tokens and API keys.
chown "$RUN_USER" feedboard.json5 feedboard.env
chmod 600 feedboard.json5 feedboard.env

# feedboard was called rssmention before: retire its unit and files, which hold the same port.
if [ -f /etc/systemd/system/rssmention.service ]; then
  echo "Removing the old rssmention service..."
  systemctl disable --now rssmention || true
  rm -f /etc/systemd/system/rssmention.service
fi
rm -f rssmention.json5 rssmention.env

echo "Installing systemd unit..."
NODE_BIN="$(command -v node || echo /usr/bin/node)"
sed "s|__NODE__|$NODE_BIN|g" feedboard.service > /etc/systemd/system/feedboard.service
systemctl daemon-reload
systemctl enable feedboard
systemctl restart feedboard

echo "Install complete. Service status:"
systemctl --no-pager status feedboard | head -n 5 || true
