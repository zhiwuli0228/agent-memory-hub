#!/bin/sh
set -u
KEY=sk-mem-kGKNaI11iMEndSJxoS8hFrFOqYzFKU6v
echo "== private store (lizhiwu) =="
echo "-- atomic/count:"; curl -s -m 8 -X POST http://127.0.0.1:8420/v3/atomic/count -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"","user_id":"lizhiwu"}'; echo
echo "-- atomic/query:"; curl -s -m 8 -X POST http://127.0.0.1:8420/v3/atomic/query -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"","user_id":"lizhiwu","page":1,"page_size":10}' | head -c 400; echo
echo "-- conversation/query:"; curl -s -m 8 -X POST http://127.0.0.1:8420/v3/conversation/query -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"","user_id":"lizhiwu","page":1,"page_size":5}' | head -c 600; echo
echo "== team store (team-ops) =="
echo "-- atomic/count:"; curl -s -m 8 -X POST http://127.0.0.1:8420/v3/atomic/count -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"team-ops","user_id":""}'; echo
