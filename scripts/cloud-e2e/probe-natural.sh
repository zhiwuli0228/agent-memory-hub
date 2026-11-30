#!/bin/sh
# Does a natural-body push extract? (vs metadata-block push which extracts 0)
set -u
KEY=sk-mem-kGKNaI11iMEndSJxoS8hFrFOqYzFKU6v
S=accept-natural-$(date +%s)
U="记一条个人记忆：统一账号验收-私仓条目。摘要：私仓验收。# 私仓验收\n内容：私仓验收条目，用于验证腾讯数据面写通道。"
A="已记录（来源 KNO-000001，agent-memory-hub ADR-0035 推送）。"
curl -s -m 10 -X POST http://127.0.0.1:8420/v3/conversation/add -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d "{\"session_id\":\"$S\",\"team_id\":\"\",\"user_id\":\"lizhiwu\",\"messages\":[{\"role\":\"user\",\"content\":\"$U\"},{\"role\":\"assistant\",\"content\":\"$A\"}]}" | head -c 120
echo
echo "session=$S — waiting 8s"
sleep 8
echo "-- atomics:"
curl -s -m 8 -X POST http://127.0.0.1:8420/v3/atomic/query -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"","user_id":"lizhiwu","page":1,"page_size":10}' | python3 -c "import json,sys; d=json.load(sys.stdin); print('total:', d['data']['total']); [print(' -', i['id'], '|', i['content'][:60]) for i in d['data']['items']]" 2>/dev/null || curl -s -m 8 -X POST http://127.0.0.1:8420/v3/atomic/query -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"","user_id":"lizhiwu","page":1,"page_size":10}' | head -c 700
echo
