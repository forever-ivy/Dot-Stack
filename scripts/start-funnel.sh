#!/usr/bin/env bash
set -euo pipefail

LABEL="${DOT_LAUNCHD_LABEL:-dev.dotstack.mcp}"
MCP_PORT="${DOT_MCP_PORT:-14327}"
UID_NUM="$(id -u)"

if command -v launchctl >/dev/null 2>&1; then
  if launchctl print "gui/${UID_NUM}/${LABEL}" >/dev/null 2>&1; then
    launchctl kickstart -k "gui/${UID_NUM}/${LABEL}"
  else
    echo "LaunchAgent ${LABEL} is not installed yet. Run: bash scripts/install-launchd.sh"
  fi
fi

if ! command -v tailscale >/dev/null 2>&1; then
  echo "Error: tailscale CLI not found in PATH." >&2
  exit 1
fi

# Only expose the MCP port (14327). Never expose the local Web Panel port (14328).
tailscale funnel --bg "$MCP_PORT"
tailscale funnel status
