#!/bin/bash
# Runs ON THE SERVER inside the install dir, as root. Expects, in the current directory:
#   dist/  package.json  package-lock.json  rssmention.json5  rssmention.env  rssmention.service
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
chown "$RUN_USER" rssmention.json5 rssmention.env
chmod 600 rssmention.json5 rssmention.env

# Retire the unit and files of the service's interim name, which hold the same port.
OLD_NAME=feedboard
if [ -f "/etc/systemd/system/$OLD_NAME.service" ]; then
  echo "Removing the old $OLD_NAME service..."
  systemctl disable --now "$OLD_NAME" || true
  rm -f "/etc/systemd/system/$OLD_NAME.service"
fi
rm -f "$OLD_NAME.json5" "$OLD_NAME.env"

echo "Installing systemd unit..."
NODE_BIN="$(command -v node || echo /usr/bin/node)"
sed "s|__NODE__|$NODE_BIN|g" rssmention.service > /etc/systemd/system/rssmention.service
systemctl daemon-reload
systemctl enable rssmention
systemctl restart rssmention

echo "Install complete. Service status:"
systemctl --no-pager status rssmention | head -n 5 || true
