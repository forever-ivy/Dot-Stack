#!/usr/bin/env bash
set -euo pipefail

MCP_HOST="${DOT_MCP_HOST:-127.0.0.1}"
MCP_PORT="${DOT_MCP_PORT:-14327}"
UI_HOST="${DOT_UI_HOST:-127.0.0.1}"
UI_PORT="${DOT_UI_PORT:-14328}"
LABEL="${DOT_LAUNCHD_LABEL:-dev.dotstack.mcp}"

echo "--- mcp server (${MCP_HOST}:${MCP_PORT}/mcp) ---"
curl -s -m 5 -o /dev/null -w 'http=%{http_code}\n' -X POST "http://${MCP_HOST}:${MCP_PORT}/mcp" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' || echo 'http=000'

echo "--- local web panel (${UI_HOST}:${UI_PORT}) ---"
curl -s -m 5 -o /dev/null -w 'http=%{http_code}\n' "http://${UI_HOST}:${UI_PORT}/" || echo 'http=000'

echo "--- calpico native channel & account pool ---"
curl -fsS -m 5 "http://${UI_HOST}:${UI_PORT}/api/state" 2>/dev/null | python3 -c '
import sys, json
try:
    d = json.load(sys.stdin)
    acc = (d.get("accounts") or {}).get("active_account") or {}
    pool = len((d.get("accounts") or {}).get("accounts") or [])
    mode = (d.get("accounts") or {}).get("selection_mode")
    cu = d.get("computer_use") or {}
    ch = d.get("channel")
    em = acc.get("email", "none")
    dl = acc.get("days_left")
    print(f"channel={ch}  active={em}  mode={mode}  pool={pool}  days_left={dl}")
    st = cu.get("status")
    md = cu.get("mode")
    msg = cu.get("message")
    print(f"computer_use={st} ({md}): {msg}")
except Exception as e:
    print(f"unavailable ({e})")
' || echo 'state=unavailable'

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
