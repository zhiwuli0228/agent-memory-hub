#!/bin/sh
# Probe memory-core v3 write endpoints (existence only, no data written).
set -u
CORE=http://127.0.0.1:8420
KEY=sk-mem-TkVvVzDqvvXgB9F_HaDQkatpyWnh6cGc
AUTH="-H Authorization:Bearer -H \"Authorization: Bearer $KEY\" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default'"

echo "== route existence (400/403/422 = exists; 404 = missing) =="
for ep in atomic/add atomic/upsert atomic/insert atomic/write atomic/batch conversation/add conversation/query conversation/list scenario/write scenario/upsert scenario/append scenario/query l1/add; do
  body='{}'
  code=$(curl -s -o /tmp/resp.json -w '%{http_code}' -m 6 -X POST "$CORE/v3/$ep" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d "$body")
  msg=$(head -c 120 /tmp/resp.json)
  echo "  /v3/$ep -> $code  $msg"
done
