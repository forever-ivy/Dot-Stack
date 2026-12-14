#!/usr/bin/env bash
set -euo pipefail

BRIDGE_HOST="${DOT_BRIDGE_HOST:-127.0.0.1}"
BRIDGE_PORT="${DOT_BRIDGE_PORT:-14326}"
MCP_HOST="${DOT_MCP_HOST:-127.0.0.1}"
MCP_PORT="${DOT_MCP_PORT:-14327}"
UI_HOST="${DOT_UI_HOST:-127.0.0.1}"
UI_PORT="${DOT_UI_PORT:-14328}"
LABEL="${DOT_LAUNCHD_LABEL:-dev.dotstack.mcp}"
STATE_FILE="${MAGPIE_STATE_FILE:-$HOME/.config/magpie/codex-aeon-state.json}"

echo "--- bridge (${BRIDGE_HOST}:${BRIDGE_PORT}) ---"
curl -s -m 5 -o /dev/null -w 'http=%{http_code}\n' "http://${BRIDGE_HOST}:${BRIDGE_PORT}/index.html" || echo 'http=000'

echo "--- mcp proxy (${MCP_HOST}:${MCP_PORT}/mcp) ---"
curl -s -m 5 -o /dev/null -w 'http=%{http_code}\n' -X POST "http://${MCP_HOST}:${MCP_PORT}/mcp" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' || echo 'http=000'

echo "--- local web panel (${UI_HOST}:${UI_PORT}) ---"
curl -s -m 5 -o /dev/null -w 'http=%{http_code}\n' "http://${UI_HOST}:${UI_PORT}/" || echo 'http=000'

if command -v launchctl >/dev/null 2>&1; then
  echo "--- launchagent (${LABEL}) ---"
  launchctl print "gui/$(id -u)/${LABEL}" 2>/dev/null | grep -E 'state|pid' | head -3 || echo 'not loaded'
fi

if command -v tailscale >/dev/null 2>&1; then
  echo "--- public tunnel exposure check ---"
  TS_OUT="$(tailscale funnel status 2>&1 | head -8 || true)"
  if echo "$TS_OUT" | grep -q "${MCP_PORT}\|${UI_PORT}"; then
    echo "[WARNING] Tailscale Funnel is exposing local Dot-Stack port! Run: tailscale funnel reset"
    echo "$TS_OUT"
  else
    echo "tailscale_funnel=off"
  fi
fi
if pgrep -fl "cloudflared.*(${MCP_PORT}|${UI_PORT})" >/dev/null 2>&1; then
  echo "[WARNING] cloudflared tunnel is exposing local Dot-Stack port!"
fi

if [[ -f "$STATE_FILE" ]]; then
  echo "--- upstream credentials ---"
  python3 - "$STATE_FILE" <<'PY'
import json, sys, time
try:
    d = json.load(open(sys.argv[1], encoding='utf-8'))
    u = d.get('upstreamAuth') or ((d.get('accounts') or [{}])[0].get('upstreamAuth') or {})
    exp = u.get('expires')
    exp_str = time.strftime('%Y-%m-%d %H:%M', time.localtime(exp / 1000)) if exp else None
    days = round((exp / 1000 - time.time()) / 86400, 1) if exp else None
    print(f"expires={exp_str}  days_left={days}  has_refresh_token={bool(u.get('refreshToken'))}")
except Exception as e:
    print(f"unavailable ({e})")
PY
fi
