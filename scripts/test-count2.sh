#!/usr/bin/env bash
set -euo pipefail

BRIDGE_HOST="${DOT_BRIDGE_HOST:-127.0.0.1}"
BRIDGE_PORT="${DOT_BRIDGE_PORT:-14326}"

TOK="$(curl -s "http://${BRIDGE_HOST}:${BRIDGE_PORT}/index.html" | python3 -c "import sys,re; html=sys.stdin.read(); m=re.search(r'const\s+UI_TOKEN\s*=\s*[\"\x27]([0-9a-f]{32})[\"\x27]', html) or re.search(r'\b([0-9a-f]{32})\b', html); print(m.group(1))")"

curl -sN --max-time 420 -X POST "http://${BRIDGE_HOST}:${BRIDGE_PORT}/api/ui/delegate" \
  -H 'Content-Type: application/json' \
  -H "X-UI-Token: ${TOK}" \
  -d '{"prompt":"让 2 个子代理各用一句话说明各自角色的判断依据，然后汇总。","count":2,"model":"gpt-6.3-astra","effort":"medium","mode":"readonly"}'
