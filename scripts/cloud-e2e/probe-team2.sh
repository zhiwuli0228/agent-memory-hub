#!/bin/sh
# Auth verify shape + look for team info; then check panel-created teams via memory-core.
set -u
KEY=sk-mem-TkVvVzDqvvXgB9F_HaDQkatpyWnh6cGc
echo "== auth/verify (user_key in body, admin) =="
curl -s -m 6 -X POST "http://127.0.0.1:8420/v3/meta/auth/verify" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d "{\"user_key\":\"$KEY\"}" | head -c 500; echo
echo "== auth/verify (lizhiwu key) =="
curl -s -m 6 -X POST "http://127.0.0.1:8420/v3/meta/auth/verify" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"user_key":"sk-mem-kGKNaI11iMEndSJxoS8hFrFOqYzFKU6v"}' | head -c 500; echo
echo "== scenario/ls with team_id=team-ops (admin key) =="
curl -s -m 6 -X POST "http://127.0.0.1:8420/v3/scenario/ls" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"team-ops","user_id":""}' | head -c 300; echo
echo "== atomic/count with team_id=team-ops =="
curl -s -m 6 -X POST "http://127.0.0.1:8420/v3/atomic/count" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"team-ops","user_id":""}' | head -c 300; echo
