#!/bin/bash
# Single-environment control script for rssmention.
# Commands:
#   install   build + deploy rssmention to the configured host (the one command)
#   restart   restart the remote service
#   status    show the remote service status
#   logs      tail the remote service logs
#
# Deployment settings live in deploy.json5 at the repo root (copy deploy.example.json5;
# RSSMENTION_DEPLOY_CONFIG overrides the path, e.g. a deploy.json5 kept elsewhere with
# its config files). Relative paths in it resolve against its own directory.
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(dirname "$SCRIPT_DIR")"
INFRA_DIR="$APP_DIR/infra"
CFG="${RSSMENTION_DEPLOY_CONFIG:-$APP_DIR/deploy.json5}"
SERVICE=rssmention

[ -f "$CFG" ] || { echo "Missing deploy config: $CFG (copy deploy.example.json5)" >&2; exit 1; }
CFG="$(cd "$(dirname "$CFG")" && pwd)/$(basename "$CFG")"
CFG_DIR="$(dirname "$CFG")"

# Need json5 (a dependency) to read the JSON5 config.
[ -d "$APP_DIR/node_modules" ] || (cd "$APP_DIR" && npm install)

cfg() {
  node -e "const c=require('$APP_DIR/node_modules/json5').parse(require('fs').readFileSync('$CFG','utf8'));process.stdout.write(String(c['$1']??''))"
}

# Resolve a path from the config: relative paths are resolved against the config's directory.
resolve() { case "$1" in /*) echo "$1";; *) echo "$CFG_DIR/$1";; esac; }

# Read a one-line secret from a local file named by config key $1 (empty if unset).
secret() {
  local f; f="$(cfg "$1")"
  [ -n "$f" ] || return 0
  f="$(resolve "$f")"
  [ -f "$f" ] || { echo "$1 not found: $f" >&2; exit 1; }
  tr -d '\n\r' < "$f"
}

SSH_HOST="$(cfg sshHost)"
SSH_USER="$(cfg sshUser)"
SSH_PORT="$(cfg sshPort)"
APP_PORT="$(cfg appPort)"
REMOTE_DIR="$(cfg remoteDir)"
DATA_DIR="$(cfg dataDir)"
[ -n "$SSH_HOST" ] && [ -n "$SSH_USER" ] && [ -n "$REMOTE_DIR" ] && [ -n "$DATA_DIR" ] ||
  { echo "sshHost, sshUser, remoteDir and dataDir are required in $CFG" >&2; exit 1; }

SSH="ssh -p ${SSH_PORT:-22} ${SSH_USER}@${SSH_HOST}"
SCP="scp -P ${SSH_PORT:-22}"

# Optional sudo password, fed to `sudo -S` over the SSH stdin (never placed on the
# remote command line). Without it, sudo must work without a password.
SUDO_PW="$(secret sudoPasswordFile)"

# Single-quote a string for safe embedding inside a remote `bash -c '...'`.
shq() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

# Run a remote command as root via sudo.
ssh_sudo() {
  if [ -n "$SUDO_PW" ]; then
    printf '%s\n' "$SUDO_PW" | $SSH "sudo -S -p '' bash -c $(shq "$1")"
  else
    $SSH "sudo -n bash -c $(shq "$1")"
  fi
}

cmd_restart() { ssh_sudo "systemctl restart $SERVICE && systemctl --no-pager status $SERVICE | head -n 5"; }
cmd_status()  { ssh_sudo "systemctl --no-pager status $SERVICE"; }
cmd_logs()    { ssh_sudo "journalctl -u $SERVICE -n 100 -f"; }

cmd_install() {
  local app_cfg; app_cfg="$(cfg configFile)"
  [ -n "$app_cfg" ] || { echo "configFile is required in $CFG" >&2; exit 1; }
  app_cfg="$(resolve "$app_cfg")"
  [ -f "$app_cfg" ] || { echo "configFile not found: $app_cfg" >&2; exit 1; }

  echo "== Building =="
  (cd "$APP_DIR" && rm -rf dist && npx tsc)
  # The web interface (config ui): rssmention-ui's build, made here if the config uses rssmention-ui/dist of this repository.
  local ui
  ui="$(node -e "const c=require('$APP_DIR/node_modules/json5').parse(require('fs').readFileSync(process.argv[1],'utf8'));if(c.ui)console.log(c.ui)" "$app_cfg")"
  if [ -n "$ui" ]; then
    case "$ui" in /*|../*|*/../*) echo "ui must be a relative path below the config's directory: $ui" >&2; exit 1;; esac
    if [ "$(cd "$(dirname "$app_cfg")" && pwd -P)/$(echo "${ui#./}" | sed "s:/*$::")" == "$(cd "$APP_DIR" && pwd -P)/rssmention-ui/dist" ]; then
      echo "== Building rssmention-ui =="
      (cd "$APP_DIR/rssmention-ui" && { [ -d node_modules ] || npm install; } && npm run build)
    fi
  fi

  echo "== Checking $app_cfg =="
  (cd "$APP_DIR" && node -e "require('./dist/lib/config').loadConfig(process.argv[1])" "$app_cfg")

  echo "== Staging =="
  local stage
  stage="$(mktemp -d)"
  trap 'rm -rf "$stage"' EXIT

  cp -r "$APP_DIR/dist" "$stage/dist"
  rm -f "$stage/dist/tsconfig.tsbuildinfo"
  cp "$APP_DIR/package.json" "$APP_DIR/package-lock.json" "$stage/"
  cp "$app_cfg" "$stage/rssmention.json5"
  # Files the config names (the forums' avatars, banners, home pages, about.md files and themes, the groups' icons, and
  # the terms of service of groups, feedComments and proxy entries that aren't URLs) are relative to it; upload them next to it.
  local extra=() f
  for f in $(node -e "const c=require('$APP_DIR/node_modules/json5').parse(require('fs').readFileSync(process.argv[1],'utf8'));const s=[...Object.values(c.groups??{}),...Object.values(c.feedComments??{}),...Object.values(c.proxy??{})];for(const f of new Set([...(c.forums??[]).flatMap(f=>[f.avatar,f.banner,f.homepage,f.about,f.theme]),...s.map(g=>g?.icon),...s.map(g=>g?.tos).filter(t=>!/^https?:\/\//i.test(t??''))]))if(f)console.log(f)" "$app_cfg"); do
    case "$f" in /*|../*|*/../*) echo "Files in the config must be relative paths below its directory: $f" >&2; exit 1;; esac
    mkdir -p "$stage/$(dirname "$f")"
    cp "$(dirname "$app_cfg")/$f" "$stage/$f"
    extra+=("$f")
  done
  if [ -n "$ui" ]; then
    mkdir -p "$stage/$ui"
    for f in index.html rssmention-ui.js rssmention-ui.css; do
      cp "$(dirname "$app_cfg")/$ui/$f" "$stage/$ui/$f"
      extra+=("$ui/$f")
    done
  fi
  cp "$INFRA_DIR/scripts/remote-install.sh" "$stage/remote-install.sh"

  {
    echo "RSSMENTION_CONFIG=$REMOTE_DIR/rssmention.json5"
    echo "RSSMENTION_VAR=$DATA_DIR"
    [ -n "$APP_PORT" ] && echo "RSSMENTION_PORT=$APP_PORT"
    local key
    key="$(secret openRouterKeyFile)"; [ -n "$key" ] && echo "OPENROUTER_API_KEY=$key"
    key="$(secret happySecretFile)"; [ -n "$key" ] && echo "HAPPY_SECRET=$key"
    key="$(secret dashboardBootstrapSecretFile)"; [ -n "$key" ] && echo "RSSMENTION_DASHBOARD_BOOTSTRAP_SECRET=$key"
    key="$(secret dashboardRecoverySecretFile)"; [ -n "$key" ] && echo "RSSMENTION_DASHBOARD_RECOVERY_SECRET=$key"
    # Any further variables (DEBUG, LIMITS_*, OPENROUTER_URL, ...) from the env map.
    node -e "const c=require('$APP_DIR/node_modules/json5').parse(require('fs').readFileSync('$CFG','utf8'));for(const [k,v] of Object.entries(c.env||{}))console.log(k+'='+v)"
  } > "$stage/rssmention.env"

  sed -e "s|__USER__|$SSH_USER|g" -e "s|__REMOTE_DIR__|$REMOTE_DIR|g" \
      "$INFRA_DIR/rssmention.service.template" > "$stage/rssmention.service"

  echo "== Uploading to $SSH_HOST:$REMOTE_DIR =="
  local tarball="$stage/rssmention-deploy.tar.gz"
  tar -czf "$tarball" -C "$stage" dist package.json package-lock.json rssmention.json5 \
      remote-install.sh rssmention.env rssmention.service ${extra[@]+"${extra[@]}"}
  ssh_sudo "mkdir -p '$REMOTE_DIR' && chown $SSH_USER '$REMOTE_DIR'"
  $SCP "$tarball" "${SSH_USER}@${SSH_HOST}:/tmp/rssmention-deploy.tar.gz"

  echo "== Installing on server =="
  # Extraction runs as the SSH user (owns $REMOTE_DIR); the install script needs root.
  $SSH "cd '$REMOTE_DIR' && rm -rf dist && umask 077 && tar -xzf /tmp/rssmention-deploy.tar.gz -C '$REMOTE_DIR' && rm /tmp/rssmention-deploy.tar.gz && chmod 755 . dist && chmod +x remote-install.sh"
  ssh_sudo "cd '$REMOTE_DIR' && ./remote-install.sh '$DATA_DIR'"

  echo "== Done. rssmention deployed on $SSH_HOST:${APP_PORT:-<port from config>} (put a TLS proxy in front). =="
}

case "${1:-}" in
  install) cmd_install;;
  restart) cmd_restart;;
  status)  cmd_status;;
  logs)    cmd_logs;;
  *) echo "Usage: $0 {install|restart|status|logs}"; exit 1;;
esac
