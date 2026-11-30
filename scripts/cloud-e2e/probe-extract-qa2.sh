#!/bin/sh
# Q/A pair via messages array → async L1 extraction?
set -u
KEY=sk-mem-kGKNaI11iMEndSJxoS8hFrFOqYzFKU6v
S=accept-extract-$(date +%s)
curl -s -m 10 -X POST http://127.0.0.1:8420/v3/conversation/add -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d "{\"session_id\":\"$S\",\"team_id\":\"\",\"user_id\":\"lizhiwu\",\"messages\":[{\"role\":\"user\",\"content\":\"我决定团队记忆数据一律走公共仓，由管理员统一推送，成员不单独写团队级数据。\"},{\"role\":\"assistant\",\"content\":\"明白：团队级知识只由管理员 hub 推送公共仓（team_id 隔离），成员 hub 只推个人私仓，共享层在成员侧自动跳过。\"}]}" | head -c 220
echo
echo "session=$S — waiting 8s for async extraction"
sleep 8
echo "-- atomics (lizhiwu):"
curl -s -m 8 -X POST http://127.0.0.1:8420/v3/atomic/query -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"","user_id":"lizhiwu","page":1,"page_size":5}' | head -c 800
echo
echo "-- scenarios (lizhiwu):"
curl -s -m 8 -X POST http://127.0.0.1:8420/v3/scenario/ls -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"","user_id":"lizhiwu"}' | head -c 400
echo
