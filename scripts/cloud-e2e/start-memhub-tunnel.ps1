# 腾讯记忆数据面隧道（ADR-0035 依赖）
# 用途：本机 hub 到腾讯云 MemoryCore（8420）的 SSH 本地转发。
# 8420 只监听云主机回环（安全组未放行公网），任何机器的 memhub
# tencent push/pull 都必须先建此隧道，tencent.url 配 http://127.0.0.1:8420。
#
# 用法（PowerShell）：
#   .\start-memhub-tunnel.ps1              # 前台保持
#   powershell -WindowStyle Hidden -File .\start-memhub-tunnel.ps1   # 后台常驻
#
# 依赖：~/.ssh/config 已有 memhub-lizhiwu（或其它可登录 43.138.213.197 的别名）。
param(
  [string]$Alias = 'memhub-lizhiwu',
  [int]$LocalPort = 8420,
  [string]$RemoteHost = '127.0.0.1',
  [int]$RemotePort = 8420
)
$ErrorActionPreference = 'Stop'
$existing = Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue
if ($existing) {
  Write-Host "port $LocalPort already listening — tunnel likely up."
  exit 0
}
ssh -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -N -L "${LocalPort}:${RemoteHost}:${RemotePort}" $Alias
