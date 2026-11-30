#!/bin/sh
# Verify scenario write/read/delete round-trip in the private space (user isolation).
set -u
CORE=http://127.0.0.1:8420
KEY=sk-mem-TkVvVzDqvvXgB9F_HaDQkatpyWnh6cGc
P="memhub-probe/sync-check"

echo "== write =="
curl -s -m 10 -X POST "$CORE/v3/scenario/write" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d "{\"team_id\":\"\",\"user_id\":\"wuli\",\"path\":\"$P\",\"content\":\"# 同步探针\\n\\nagent-memory-hub 私仓 scenario 写路径验证。\"}"
echo
echo "== read =="
curl -s -m 10 -X POST "$CORE/v3/scenario/read" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d "{\"team_id\":\"\",\"user_id\":\"wuli\",\"path\":\"$P\"}"
echo
echo "== ls =="
curl -s -m 10 -X POST "$CORE/v3/scenario/ls" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"","user_id":"wuli"}'
echo
echo "== delete route existence =="
for ep in scenario/delete scenario/remove scenario/clear; do
  code=$(curl -s -o /tmp/r.json -w '%{http_code}' -m 6 -X POST "$CORE/v3/$ep" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d "{\"team_id\":\"\",\"user_id\":\"wuli\",\"path\":\"$P\"}")
  echo "  /v3/$ep -> $code  $(head -c 100 /tmp/r.json)"
done
