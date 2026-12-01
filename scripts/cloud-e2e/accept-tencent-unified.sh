#!/bin/bash
# ADR-0035 v0.1.94 镜像模式验收：本地为准、零抽取——只把已审核的 L3 核心知识镜像到
# 腾讯官方可直写通道 /v3/core/write（每作用域一份文件、整份覆盖、哈希幂等）。
# 依赖：0.1.94 已装（prefix 或全局）、8420 本机回环可达、lizhiwu user_key。
set -u
HUB=/tmp/memhub-accept
PREFIX=/home/ubuntu/memhub-e2e/prefix
MEMHUB="$PREFIX/node_modules/.bin/memhub"
DIST="$PREFIX/node_modules/agent-memory-hub/dist"
KEY=sk-mem-kGKNaI11iMEndSJxoS8hFrFOqYzFKU6v
CORE=http://127.0.0.1:8420
TEAM=team-ops-$(date +%s)
pass=0; fail=0
check() { if [ "$2" = "PASS" ]; then echo "  PASS  $1"; pass=$((pass+1)); else echo "  FAIL  $1"; fail=$((fail+1)); fi }
grep_ok() { echo "$2" | grep -q "$1"; }
coreRead() { # $1=team_id $2=user_id → 读回该作用域 L3 核心文件（agent 留空=default）
  curl -s -m 8 -X POST "$CORE/v3/core/read" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d "{\"team_id\":\"$1\",\"user_id\":\"$2\"}"
}

rm -rf "$HUB"
"$MEMHUB" init --root "$HUB" >/dev/null 2>&1
echo "== 0. 环境 =="
"$MEMHUB" --version 2>/dev/null

echo "== 1. 播种：私仓 L3 + 公共 L3 + 私仓 L1（L1 不应进腾讯） =="
SEQ=$(( ($$ + RANDOM * 2) % 900000 + 100000 ))
SEED=$(node --input-type=module -e "
import { commitKnowledge } from '$DIST/core/store.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from '$DIST/core/ledger.js'
const r = process.argv[1]
const seq = parseInt(process.argv[2], 10)
writeSequences(r, { ...readSequences(r), KNO: seq })
const h = { readSequences, writeSequences, appendLedger: (root, rec) => appendLedger(ledgerPath(root), rec) }
const a = commitKnowledge(r, { type: 'knowledge', title: '统一账号验收-私仓核心', summary: '私仓核心验收', scope: { level: 'private' }, tags: ['accept'], body: '本地已审核的私仓 L3 核心知识正文。', extra: { layer: 'L3' } }, h)
const b = commitKnowledge(r, { type: 'knowledge', title: '统一账号验收-公共仓核心', summary: '公共仓核心验收', scope: { level: 'global' }, tags: ['accept'], body: '本地已审核的团队 L3 核心知识正文。', extra: { layer: 'L3' } }, h)
const c = commitKnowledge(r, { type: 'knowledge', title: '统一账号验收-原子层', summary: '原子层验收', scope: { level: 'private' }, tags: ['accept'], body: '这条 L1 原子不应进腾讯。', extra: { layer: 'L1' } }, h)
console.log(a.id + ' ' + b.id + ' ' + c.id)
" "$HUB" "$SEQ" 2>/dev/null)
PRIV_ID=$(echo "$SEED" | awk '{print $1}'); TEAM_ID2=$(echo "$SEED" | awk '{print $2}'); L1_ID=$(echo "$SEED" | awk '{print $3}')
echo "  私仓L3=$PRIV_ID 公共L3=$TEAM_ID2 L1=$L1_ID"
[ -n "$PRIV_ID" ] && [ -n "$TEAM_ID2" ]; check "种子条目已生成" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"

echo "== 2. 阶段 A：非管理员（pushPersonal，admin=off） =="
"$MEMHUB" tencent config --root "$HUB" --enabled --url "$CORE" --user lizhiwu --push-personal --key "$KEY" >/dev/null 2>&1
RA=$("$MEMHUB" tencent push --root "$HUB" --json 2>/dev/null)
grep_ok '"pushed": 1' "$RA"; check "A1 私仓核心镜像写入 1 份" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
grep_ok '"skippedTeam": 1' "$RA"; check "A2 共享 L3 被门禁拦截 1 条" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
CP=$(coreRead "" "lizhiwu")
grep_ok "## $PRIV_ID" "$CP"; check "A3 私仓核心文件已含私仓 L3（user_id=lizhiwu, team 空）" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
grep_ok "$L1_ID" "$CP"; if [ $? -eq 0 ]; then check "A4 L1 原子不进腾讯" FAIL; else check "A4 L1 原子不进腾讯（本地为准，零抽取）" PASS; fi
grep_ok "$TEAM_ID2" "$CP"; if [ $? -eq 0 ]; then check "A5 公共 L3 不进私仓镜像" FAIL; else check "A5 公共 L3 不进私仓镜像" PASS; fi

echo "== 3. 阶段 B：同一账号升级为管理员（admin + pushTeam + team_id） =="
"$MEMHUB" tencent config --root "$HUB" --enabled --url "$CORE" --user lizhiwu --team "$TEAM" --push-personal --push-team --admin --key "$KEY" >/dev/null 2>&1
RB=$("$MEMHUB" tencent push --root "$HUB" --json 2>/dev/null)
grep_ok '"skippedTeam": 0' "$RB"; check "B1 管理员不再拦截共享 L3" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
CT=$(coreRead "$TEAM" "")
grep_ok "## $TEAM_ID2" "$CT"; check "B2 团队核心文件已含公共 L3（team_id=$TEAM）" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
grep_ok "## $PRIV_ID" "$CT"; if [ $? -eq 0 ]; then check "B3 私仓 L3 不进团队镜像" FAIL; else check "B3 私仓 L3 不进团队镜像" PASS; fi

echo "== 4. 阶段 C：拉取私仓核心 → 多机候选（人工批准才入库） =="
RC=$("$MEMHUB" tencent pull --root "$HUB" --json 2>/dev/null)
grep_ok '"ok": true' "$RC"; check "C1 pull ok" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
grep_ok '"proposed": 0' "$RC"; check "C2 本机自己的镜像不重复入库（proposed=0）" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
# 模拟多机：往私仓核心文件塞一条「远端机器」条目，再拉取 → 应生成 1 条候选。
FOREIGN="$(coreRead "" "lizhiwu")"
FOREIGN="$FOREIGN
## KNO-999999
- type: knowledge
- title: 远端机器核心
- summary: 多机同步验收
- tags: multi
- scope: private
- updated: 2026-12-01T00:00:00.000Z

远端机器推送的核心知识正文。"
curl -s -m 8 -X POST "$CORE/v3/core/write" -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -H 'x-tdai-service-id: default' -d "{\"team_id\":\"\",\"user_id\":\"lizhiwu\",\"content\":$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$FOREIGN")}" >/dev/null
RC2=$("$MEMHUB" tencent pull --root "$HUB" --json 2>/dev/null)
grep_ok '"proposed": 1' "$RC2"; check "C3 远端镜像条目拉取为 1 条候选" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
MATCH=$(grep -l '远端机器核心' "$HUB"/pending/PRO-* 2>/dev/null | head -1)
[ -n "$MATCH" ]; check "C4 候选含远端核心内容（${MATCH##*/}）" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"
grep -q 'note:tencent-core' "$MATCH"; check "C5 候选带腾讯核心来源引用" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"

echo "== 5. 幂等重推 =="
RD=$("$MEMHUB" tencent push --root "$HUB" --json 2>/dev/null)
grep_ok '"pushed": 0' "$RD"; check "D1 内容未变重推 0（哈希幂等）" "$([ $? -eq 0 ] && echo PASS || echo FAIL)"

echo ""
echo "==== 验收结果：PASS $pass / FAIL $fail ===="
[ "$fail" -eq 0 ]
