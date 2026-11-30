#!/bin/sh
set -u
KEY=sk-mem-kGKNaI11iMEndSJxoS8hFrFOqYzFKU6v
ADMIN=sk-mem-TkVvVzDqvvXgB9F_HaDQkatpyWnh6cGc
echo "== atomics under team_id=default (stored team) =="
for who in lizhiwu wuli; do
  echo "-- $who:"; curl -s -m 8 -X POST http://127.0.0.1:8420/v3/atomic/count -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d "{\"team_id\":\"default\",\"user_id\":\"$who\"}"; echo
done
echo "-- wuli (team_id=default, wuli key):"; curl -s -m 8 -X POST http://127.0.0.1:8420/v3/atomic/count -H "Authorization: Bearer sk-mem-Fz2W_vuG_HaKvu-hrpqw3u9RhkgsHzJc" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"default","user_id":"wuli"}'; echo
echo "== core extraction activity in logs (last 40) =="
docker logs tdai-memory-core --since 30m 2>&1 | grep -iE 'extract|atomic|conversation' | tail -20
echo "== panel services =="
docker ps --format '{{.Names}}\t{{.Status}}' | grep -iE 'memory|proxy'
