#!/bin/sh
# Probe the deployed Tencent Memory stack: routes, repo semantics, team ids.
set -u
PANEL=http://127.0.0.1:8125
KS=http://127.0.0.1:8424
CORE=http://127.0.0.1:8420
KEY=sk-mem-TkVvVzDqvvXgB9F_HaDQkatpyWnh6cGc

echo "== panel routes =="
for p in / /index.html /api/teams /api/user/teams /api/v1/teams /api/projects /api/repos /api/knowledge/repos; do
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 4 "$PANEL$p" -H "Authorization: Bearer $KEY")
  echo "  panel $p -> $code"
done

echo "== KS routes =="
for p in /v3 /v3/health /v3/repos /v3/teams /api/repos; do
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 4 "$KS$p")
  echo "  ks $p -> $code"
done

echo "== panel static =="
docker exec tdai-memory-hub sh -c 'find /app/panel/dist -maxdepth 2 -name "*.js" | head -3' 2>/dev/null

echo "== grep repo semantics in panel bundle =="
docker exec tdai-memory-hub sh -c 'grep -rlo "私仓\|公共仓" /app/panel 2>/dev/null | head -3' 2>/dev/null

echo "== memory-core health =="
curl -s -m 5 "$CORE/health" | head -c 200
echo
echo "== atomic count with team isolation =="
curl -s -m 8 -X POST "$CORE/v3/atomic/count" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"probe-nonexistent","user_id":""}'
echo
