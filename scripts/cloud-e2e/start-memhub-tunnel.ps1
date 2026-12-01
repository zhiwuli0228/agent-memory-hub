# 腾讯记忆数据面隧道（ADR-0035 依赖，可选组件，默认不启动）
# 用途：本机 hub 到腾讯云 MemoryCore（8420）的 SSH 本地转发。
# 8420 只监听云主机回环（安全组未放行公网），任何机器的 memhub
# tencent push/pull 都必须先建此隧道，tencent.url 配 http://127.0.0.1:8420。
#
# 设计约束（2026-12-01 事故后收紧）：
# - 单实例：端口已经在监听就立即退出，绝不与已有隧道抢端口；
# - 端口被占且连不上时，**不无限重连**：有上限的指数退避，退完就退出并说明原因；
# - 每次重连前重新探测端口，避免"另一个进程已建好、本进程还一直 ssh 失败"的
#   10 秒死循环（旧版曾这样每 10 秒起一个 ssh，持续数小时）；
# - 远端不可达只是"隧道不可用"，绝不阻塞 DSH / 终端其余工作。
#
# 用法（PowerShell）：
#   .\start-memhub-tunnel.ps1                     # 前台常驻（有上限自愈）
#   powershell -WindowStyle Hidden -File .\start-memhub-tunnel.ps1   # 后台常驻
#
# 登录自启（当前用户，免管理员）——默认**不注册**，需要时手动执行：
#   Register-ScheduledTask -TaskName memhub-tencent-tunnel ...
#   现有任务 `memhub-tencent-tunnel` 已于 2026-12-01 禁用（默认不启用远端）。
#
# 依赖：~/.ssh/config 已有 memhub-lizhiwu（或其它可登录 43.138.213.197 的别名）。
param(
  [string]$Alias = 'memhub-lizhiwu',
  [int]$LocalPort = 8420,
  [string]$RemoteHost = '127.0.0.1',
  [int]$RemotePort = 8420,
  [int]$MaxAttempts = 20,
  [int]$BackoffMaxSeconds = 300
)
$ErrorActionPreference = 'Stop'

function Test-TunnelUp {
  return [bool](Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue)
}

function Write-Log([string]$message) {
  Write-Host ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message)
}

if (Test-TunnelUp) {
  Write-Log "port $LocalPort already listening — tunnel already up; exiting."
  exit 0
}

Write-Log "starting SSH tunnel $LocalPort -> ${Alias}:${RemotePort} (bounded auto-restart, max $MaxAttempts attempts)..."
$backoff = 10
for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
  if (Test-TunnelUp) {
    Write-Log "port $LocalPort is now listening (another instance won); exiting."
    exit 0
  }
  ssh -o BatchMode=yes -o ExitOnForwardFailure=yes -o ConnectTimeout=10 -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -N -L "${LocalPort}:${RemoteHost}:${RemotePort}" $Alias
  $code = $LASTEXITCODE
  if ($code -eq 0) {
    Write-Log 'tunnel exited cleanly (code 0).'
    exit 0
  }
  if (Test-TunnelUp) {
    Write-Log "ssh exited ($code) but port $LocalPort is already served by another process; exiting (no fight, no loop)."
    exit 0
  }
  if ($attempt -eq $MaxAttempts) { break }
  Write-Log "tunnel dropped (code $code, attempt $attempt/$MaxAttempts); retrying in ${backoff}s."
  Start-Sleep -Seconds $backoff
  $backoff = [Math]::Min($backoff * 2, $BackoffMaxSeconds)
}

Write-Log "giving up after $MaxAttempts attempts: $LocalPort is not listening and the remote is unreachable. Start this script again when the network is back; nothing else depends on it."
exit 1
