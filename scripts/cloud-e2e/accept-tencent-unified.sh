#!/bin/bash
# ADR-0035 统一账号（lizhiwu）云机验收：私仓直连 + 公共仓 admin 门禁 + 拉取候选。
# 依赖：0.1.93 已装（prefix 或全局）、8420 本机回环可达、lizhiwu user_key。
# 协议对齐官方 V3（cloud.tencent.com/document/product/1813/135146）：
#   Authorization: Bearer <API Key> + x-tdai-service-id；隔离维度 team_id > user_id > agent_id > session_id。
# 种子正文用自然陈述句（官方 L1 抽取器由 LLM 判定可记忆性；元数据块会被判 empty_scenes）。
set -u
HUB=/tmp/memhub-accept
PREFIX=/home/ubuntu/memhub-e2e/prefix
MEMHUB="$PREFIX/node_modules/.bin/memhub"
DIST="$PREFIX/node_modules/agent-memory-hub/dist"
KEY=sk-mem-kGKNaI11iMEndSJxoS8hFrFOqYzFKU6v
CORE=http://127.0.0.1:8420
TEAM=team-ops-$(date +%s)   # 每次运行唯一，避免上一轮残留数据污染公共仓断言
pass=0; fail=0
check() { # name pass/fail
  if [ "$2" = "PASS" ]; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1"; fail=$((fail+1)); fi
}
cq() { # conversation query: $1=team_id $2=user_id（agent 留空=default：自托管实例的默认抽取/查询域）
  curl -s -m 8 -X POST "$CORE/v3/conversation/query" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d "{\"team_id\":\"$1\",\"user_id\":\"$2\"}"
}
grep_ok() { echo "$2" | grep -q "$1"; }

rm -rf "$HUB"
"$MEMHUB" init --root "$HUB" >/dev/null 2>&1
echo "== 0. 环境 =="
"$MEMHUB" --version 2>/dev/null || node -e "console.log(require('$PREFIX/node_modules/agent-memory-hub/package.json').version)"

echo "== 1. 播种：1 条私仓 + 1 条共享 =="
# 每次运行把 KNO 序列拨到随机高位 → 种子 id 每次唯一 → 腾讯侧 session_id 唯一，
# 避免复用 session（pipeline 对旧 session 只挂 idle timer 不触发抽取）。
SEQ=$(( ($$ + RANDOM * 2) % 900000 + 100000 ))
SEED=$(node --input-type=module -e "
import { commitKnowledge } from '$DIST/core/store.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from '$DIST/core/ledger.js'
const r = process.argv[1]
const seq = parseInt(process.argv[2], 10)
writeSequences(r, { ...readSequences(r), KNO: seq })
const h = { readSequences, writeSequences, appendLedger: (root, rec) => appendLedger(ledgerPath(root), rec) }
const a = commitKnowledge(r, { type: 'knowledge', title: '统一账号验收-私仓条目', summary: '私仓验收', scope: { level: 'private' }, tags: ['accept'], body: '我确认个人记忆私仓推送与隔离正常，用户本人的私仓记忆可以被本人拉取。' }, h)
const b = commitKnowledge(r, { type: 'knowledge', title: '统一账号验收-公共仓条目', summary: '公共仓验收', scope: { level: 'global' }, tags: ['accept'], body: '我确认团队共享层记忆推送与公共仓隔离正常，团队成员可以共享同一份团队记忆。' }, h)
console.log(a.id + ' ' + b.id)
" "$HUB" "$SEQ" 2>/dev/null)
PRIV_ID=$(echo "$SEED" | awk '{print $1}'); SHARED_ID=$(echo "$SEED" | awk '{print $2}')
echo "  私仓=$PRIV_ID 公共=$SHARED_ID"
[ -n "$PRIV_ID" ] && [ -n "$SHARED_ID" ]; check "种子条目已生成" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"

echo "== 2. 阶段 A：非管理员（pushPersonal，admin=off） =="
"$MEMHUB" tencent config --root "$HUB" --enabled --url "$CORE" --user lizhiwu --push-personal --key "$KEY" >/dev/null 2>&1
RA=$("$MEMHUB" tencent push --root "$HUB" --json 2>/dev/null)
grep_ok '"pushed": 1' "$RA"; check "A1 私仓推送 1 条" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
grep_ok '"skippedTeam": 1' "$RA"; check "A2 共享层被门禁拦截 1 条" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
CP=$(cq "" "lizhiwu")
grep_ok "memhub-private-$PRIV_ID" "$CP"; check "A3 私仓会话已写入（user_id=lizhiwu, team 空）" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
CT=$(cq "$TEAM" "")
grep_ok "memhub-team-$SHARED_ID" "$CT"; if [ $? -eq 0 ]; then check "A4 公共仓未收到共享条目" FAIL; else check "A4 公共仓未收到共享条目（非管理员绝不进腾讯）" PASS; fi

echo "== 3. 阶段 B：同一账号升级为管理员（admin + pushTeam + team_id） =="
"$MEMHUB" tencent config --root "$HUB" --enabled --url "$CORE" --user lizhiwu --team "$TEAM" --push-personal --push-team --admin --key "$KEY" >/dev/null 2>&1
RB=$("$MEMHUB" tencent push --root "$HUB" --json 2>/dev/null)
grep_ok '"pushed": 1' "$RB"; check "B1 公共仓推送 1 条（私仓已去重）" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
CT=$(cq "$TEAM" "")
grep_ok "memhub-team-$SHARED_ID" "$CT"; check "B2 公共仓会话已写入（team_id=$TEAM）" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"

echo "== 4. 阶段 C：拉取私仓 → pending 候选（人工批准才入库） =="
echo "  （等待异步抽取 + 重试拉取，最多 3 次 × 15s；实测抽取延迟可达 8s+）"
NPRO=0; RC=''
for i in 1 2 3; do
  sleep 15
  RC=$("$MEMHUB" tencent pull --root "$HUB" --json 2>/dev/null)
  NPRO=$(ls "$HUB"/pending/ 2>/dev/null | grep -c '^PRO-')
  [ "$NPRO" -ge 1 ] && break
done
grep_ok '"ok": true' "$RC"; check "C1 pull ok" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
[ "$NPRO" -ge 1 ]; check "C2 pending 候选 >=1（实际 $NPRO）" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
MATCH=$(grep -lE "$PRIV_ID|私仓推送与隔离正常" "$HUB"/pending/PRO-* 2>/dev/null | head -1)
if [ -n "$MATCH" ]; then
  check "C3 本轮成对推送已抽成 L1 并被拉到（${MATCH##*/}）" PASS
  grep -q 'note:tencent:' "$MATCH"; check "C4 候选带腾讯来源引用" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
  grep -q 'level: private' "$MATCH"; check "C5 候选为个人作用域" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
else
  check "C3 本轮成对推送已抽成 L1 并被拉到" FAIL
fi

echo "== 5. 幂等重推 =="
RD=$("$MEMHUB" tencent push --root "$HUB" --json 2>/dev/null)
grep_ok '"pushed": 0' "$RD"; check "D1 重推 0 新增（幂等）" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"

echo ""
echo "==== 验收结果：PASS $pass / FAIL $fail ===="
[ "$fail" -eq 0 ]
