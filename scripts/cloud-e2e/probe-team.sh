#!/bin/sh
# Find team listing endpoint on memory-core (8420, loopback).
set -u
KEY=sk-mem-TkVvVzDqvvXgB9F_HaDQkatpyWnh6cGc
for p in /v3/team/ls /v3/team/list /v3/team/query /v3/meta/teams /v3/meta/team/ls /v3/user/teams /v3/instance/teams; do
  code=$(curl -s -o /tmp/t.json -w '%{http_code}' -m 6 -X POST "http://127.0.0.1:8420$p" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{}')
  echo "  $p -> $code $(head -c 140 /tmp/t.json | tr -d '\n')"
done
echo "== with team_id field =="
for p in /v3/team/query /v3/meta/auth/verify; do
  code=$(curl -s -o /tmp/t.json -w '%{http_code}' -m 6 -X POST "http://127.0.0.1:8420$p" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d '{"team_id":"default"}')
  echo "  $p -> $code $(head -c 140 /tmp/t.json | tr -d '\n')"
done
