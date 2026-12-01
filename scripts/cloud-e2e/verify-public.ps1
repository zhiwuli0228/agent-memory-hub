# 公网直连验收（镜像模式）：本机（无隧道）→ 43.138.213.197:8420（安全组放行 TCP 8420 后运行）
# 验证：L3 核心知识经官方 /v3/core/write 公网直连写入 + core/read 读回 + pull 候选。
param(
  [string]$Root = 'C:\Temp\hub-public-check',
  [string]$Key = 'sk-mem-kGKNaI11iMEndSJxoS8hFrFOqYzFKU6v',
  [string]$PublicUrl = 'http://43.138.213.197:8420'
)
$ErrorActionPreference = 'Stop'
$cli = if (Get-Command memhub -ErrorAction SilentlyContinue) { 'memhub' } else { 'node E:\009workspace\dsh\agent-memory-hub\dist\cli.js' }

function Run($name, $argsLine) {
  "== $name =="
  $out = Invoke-Expression "$cli $argsLine 2>&1"
  $out | Select-Object -Last 12
  if ($LASTEXITCODE -ne 0) { "  [exit $LASTEXITCODE]" }
  ""
}

if (Test-Path $Root) { Remove-Item $Root -Recurse -Force }
Run 'init' "init --root $Root"
Run 'config(公网直连)' "tencent config --root $Root --url $PublicUrl --enabled --user lizhiwu --team team-public-check --push-personal --push-team --admin --key $Key"
Run 'status(ping)' "tencent status --root $Root"
# 直接写入一条 L3 核心（审核入库），再公网直连推送。
$node = Get-Command node | Select-Object -First 1
& $node.Source --input-type=module -e @"
import { commitKnowledge } from 'E:/009workspace/dsh/agent-memory-hub/dist/core/store.js'
import { appendLedger, ledgerPath, readSequences, writeSequences } from 'E:/009workspace/dsh/agent-memory-hub/dist/core/ledger.js'
const r = process.argv[1]
const h = { readSequences, writeSequences, appendLedger: (root, rec) => appendLedger(ledgerPath(root), rec) }
const a = commitKnowledge(r, { type: 'knowledge', title: '公网直连验证', summary: '验证免隧道直连', scope: { level: 'private' }, tags: ['accept'], body: '验证安全组放行后免隧道直连写入腾讯核心镜像。', extra: { layer: 'L3' } }, h)
console.log(a.id)
"@ $Root
Run 'push(公网直连)' "tencent push --root $Root --target private"
# 直读回腾讯核心文件确认已写入。
"== core/read(公网直连) =="
$resp = Invoke-RestMethod -Method Post -Uri "$PublicUrl/v3/core/read" -Headers @{ Authorization = "Bearer $Key"; 'x-tdai-service-id' = 'default'; 'Content-Type' = 'application/json' } -Body '{"team_id":"","user_id":"lizhiwu"}'
$resp.data.content
Run 'pull(多机候选)' "tencent pull --root $Root"
Run 'log' "tencent log --root $Root"
