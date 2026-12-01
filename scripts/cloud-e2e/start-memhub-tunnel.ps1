# 腾讯记忆数据面隧道（ADR-0035 依赖）
# 用途：本机 hub 到腾讯云 MemoryCore（8420）的 SSH 本地转发。
# 8420 只监听云主机回环（安全组未放行公网），任何机器的 memhub
# tencent push/pull 都必须先建此隧道，tencent.url 配 http://127.0.0.1:8420。
#
# 幂等 + 自愈：已监听则直接退出（不抢已有隧道）；否则前台保持并在
# 掉线（非零退出码）后每 10s 自动重连——云侧偶尔会重置空闲连接。
#
# 用法（PowerShell）：
#   .\start-memhub-tunnel.ps1                     # 前台常驻（自动重启）
#   powershell -WindowStyle Hidden -File .\start-memhub-tunnel.ps1   # 后台常驻
#
# 登录自启（当前用户，免管理员）：
#   Register-ScheduledTask -TaskName memhub-tencent-tunnel ... 见下文注释
#   或把本脚本的快捷方式放进 shell:startup。
#
# 依赖：~/.ssh/config 已有 memhub-lizhiwu（或其它可登录 43.138.213.197 的别名）。
param(
  [string]$Alias = 'memhub-lizhiwu',
  [int]$LocalPort = 8420,
  [string]$RemoteHost = '127.0.0.1',
  [int]$RemotePort = 8420
)
$ErrorActionPreference = 'Stop'

function Test-TunnelUp {
  return [bool](Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue)
}

if (Test-TunnelUp) {
  Write-Host "port $LocalPort already listening — tunnel already up."
  exit 0
}

Write-Host "starting SSH tunnel $LocalPort -> ${Alias}:${RemotePort} (auto-restart on drop)..."
$tries = 0
while ($true) {
  ssh -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -N -L "${LocalPort}:${RemoteHost}:${RemotePort}" $Alias
  $code = $LASTEXITCODE
  if ($code -eq 0) {
    Write-Host "tunnel exited cleanly (code 0)."
    break
  }
  $tries += 1
  Write-Host "tunnel dropped (code $code, attempt $tries); restarting in 10s..."
  Start-Sleep -Seconds 10
}
