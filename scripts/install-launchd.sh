#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="${DOT_LAUNCHD_LABEL:-dev.dotstack.mcp}"
NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
LOG_DIR="${DOT_LOG_DIR:-$HOME/.dot-stack/logs}"
PLIST_DIR="$HOME/Library/LaunchAgents"
PLIST_PATH="$PLIST_DIR/${LABEL}.plist"
UID_NUM="$(id -u)"

if [[ -z "${NODE_BIN:-}" || ! -x "$NODE_BIN" ]]; then
  echo "Error: node binary not found in PATH. Install Node.js >= 20 or set NODE_BIN." >&2
  exit 1
fi

mkdir -p "$PLIST_DIR" "$LOG_DIR"

# Optionally unload a legacy LaunchAgent when DOT_LEGACY_LABEL is provided
LEGACY_LABEL="${DOT_LEGACY_LABEL:-}"
if [[ -n "$LEGACY_LABEL" && "$LABEL" != "$LEGACY_LABEL" ]]; then
  LEGACY_PLIST="$PLIST_DIR/${LEGACY_LABEL}.plist"
  if launchctl print "gui/${UID_NUM}/${LEGACY_LABEL}" >/dev/null 2>&1 || [[ -f "$LEGACY_PLIST" ]]; then
    echo "Migrating legacy LaunchAgent (${LEGACY_LABEL}) -> ${LABEL}..."
    launchctl bootout "gui/${UID_NUM}/${LEGACY_LABEL}" 2>/dev/null || true
    rm -f "$LEGACY_PLIST"
  fi
fi

# Unload existing target label before rewriting
launchctl bootout "gui/${UID_NUM}/${LABEL}" 2>/dev/null || true

LABEL="$LABEL" NODE_BIN="$NODE_BIN" REPO_DIR="$REPO_DIR" LOG_DIR="$LOG_DIR" \
  python3 - "$REPO_DIR/launchd/dot-mcp.plist.template" "$PLIST_PATH" <<'PY'
import os, sys
src, dst = sys.argv[1], sys.argv[2]
with open(src, 'r', encoding='utf-8') as f:
    tpl = f.read()
repl = {
    '{{LABEL}}': os.environ['LABEL'],
    '{{NODE_BIN}}': os.environ['NODE_BIN'],
    '{{SCRIPT_PATH}}': os.path.join(os.environ['REPO_DIR'], 'bin', 'dot-mcp-server.js'),
    '{{WORKDIR}}': os.environ['REPO_DIR'],
    '{{ENV_PATH}}': os.environ.get('PATH', '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin'),
    '{{HOME_DIR}}': os.environ['HOME'],
    '{{LOG_DIR}}': os.environ['LOG_DIR'],
}
for k, v in repl.items():
    tpl = tpl.replace(k, v)
with open(dst, 'w', encoding='utf-8') as f:
    f.write(tpl)
PY

launchctl bootstrap "gui/${UID_NUM}" "$PLIST_PATH"
launchctl kickstart -k "gui/${UID_NUM}/${LABEL}"

echo "Installed and started LaunchAgent: ${LABEL}"
echo "  plist:   ${PLIST_PATH}"
echo "  node:    ${NODE_BIN}"
echo "  script:  ${REPO_DIR}/bin/dot-mcp-server.js"
echo "  logs:    ${LOG_DIR}/dot-stack.{out,err}.log"
echo "  panel:   http://127.0.0.1:${DOT_UI_PORT:-14328}/"
