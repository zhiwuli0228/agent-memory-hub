# 公网直连验收：本机（无隧道）→ 43.138.213.197:8420（安全组放行 TCP 8420 后运行）
# 前置：云安全组入站 TCP 8420 已放行；本机装有 memhub（dist/cli.js 或全局）。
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
  $out | Select-Object -Last 20
  $code = $LASTEXITCODE
  if ($code -ne 0) { "  [exit $code]" }
  ""
}

if (Test-Path $Root) { Remove-Item $Root -Recurse -Force }
Run 'init' "init --root $Root"
Run 'config(公网直连)' "tencent config --root $Root --url $PublicUrl --enabled --user lizhiwu --team team-public-check --push-personal --push-team --admin --key $Key"
Run 'status(ping)' "tencent status --root $Root"
@"
[
  {"type":"knowledge","private":true,"title":"公网直连验证","summary":"验证免隧道直连","body":"记一条个人记忆：公网直连验证。摘要：验证安全组放行后免隧道直连。这是用于验证公网直连 push 的自然语句。"}
]
"@ | Out-File (Join-Path $Root '..\pub-proposals.json') -Encoding utf8
Run 'propose' "propose --root $Root --input C:\Temp\pub-proposals.json"
Run 'push(公网)' "tencent push --root $Root --target private"
Run 'log' "tencent log --root $Root"
Run 'pull(公网)' "tencent pull --root $Root"
