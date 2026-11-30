#!/bin/sh
K='sk-mem-kGKNaI11iMEndSJxoS8hFrFOqYzFKU6v'
for i in 1 2 3; do
  curl -s -m 25 -o /tmp/c2.out -w "try $i: HTTP %{http_code} time=%{time_total}s\n" \
    -X POST http://127.0.0.1:8420/v3/atomic/count \
    -H 'content-type: application/json' \
    -H "authorization: Bearer $K" \
    -H 'x-tdai-service-id: default' \
    -d '{"user_id":"lizhiwu","team_id":""}'
done
echo "--- last body ---"
cat /tmp/c2.out
