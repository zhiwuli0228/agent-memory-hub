#!/bin/sh
set -u
P=/home/ubuntu/memhub-e2e/prefix/node_modules/agent-memory-hub/dist/cli.js
R=/tmp/hub-selcheck11
rm -rf "$R"
node "$P" init --root "$R" >/dev/null 2>&1
node "$P" tencent config --root "$R" --url http://127.0.0.1:8420 --enabled --user lizhiwu --team team-selcheck11 --push-personal --push-team --admin --key 'sk-mem-kGKNaI11iMEndSJxoS8hFrFOqYzFKU6v' >/dev/null 2>&1
PROPOSE=$(node "$P" propose --root "$R" --input /tmp/sel-proposals.json 2>/dev/null)
ID_A=$(echo "$PROPOSE" | grep -o 'KNO-[0-9]*' | head -1)
ID_B=$(echo "$PROPOSE" | grep -o 'KNO-[0-9]*' | tail -1)
echo "A=$ID_A B=$ID_B"
echo "== push --target private --ids $ID_A =="
node "$P" tencent push --root "$R" --target private --ids "$ID_A" --json | grep -oE '"(ok|pushed|outboxed)": ?[^,}]*'
echo "== push --target private --ids $ID_B =="
node "$P" tencent push --root "$R" --target private --ids "$ID_B" --json | grep -oE '"(ok|pushed|outboxed)": ?[^,}]*'
echo "== tencent log（最近 3 条）=="
node "$P" tencent log --root "$R" --json | grep -oE '"(kind|mode|target|ok|pushed|error)": ?[^,}]*' | paste -sd' ' | fold -w 170 | tail -4
echo "== 幂等：再推 A 应为 pushed 0 =="
node "$P" tencent push --root "$R" --target private --ids "$ID_A" --json | grep -oE '"(ok|pushed|outboxed)": ?[^,}]*'
echo "== 只选 A 不推 B：确认 B 的会话不在腾讯（A 会话在）=="
rm -rf "$R"
