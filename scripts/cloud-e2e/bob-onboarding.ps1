# Bob (independent Windows PC) onboarding for the cloud/ground federation.
#
# Prerequisite: your public key is authorized for bob@43.138.213.197.
# Run in PowerShell:  .\scripts\cloud-e2e\bob-onboarding.ps1
# Optional: -HubRoot D:\mem\bob -CloudHost 43.138.213.197

param(
  [string]$CloudHost = '43.138.213.197',
  [string]$HubRoot = 'C:\memhub\bob'
)

$ErrorActionPreference = 'Stop'
$key = Join-Path $env:USERPROFILE '.ssh\amh_bob_ed25519'
if (-not (Test-Path $key)) {
  throw "Missing $key. Generate it first: ssh-keygen -t ed25519 -N `"`" -C amh-bob-e2e -f `"$key`" and send the .pub key to the administrator."
}
foreach ($cmd in @('node', 'npm', 'git', 'ssh', 'scp')) {
  if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) { throw "$cmd is not on PATH" }
}

# SSH alias used by git remotes (keeps the key out of every URL). HostKeyAlias
# reuses the known_hosts entry created by the initial `scp bob@<ip>` probe;
# without it git's alias is a different host key name and BatchMode fails with
# "Host key verification failed" on a fresh machine.
$config = Join-Path $env:USERPROFILE '.ssh\config'
if (-not (Test-Path $config)) { New-Item -ItemType File -Path $config -Force | Out-Null }
$text = Get-Content $config -Raw
$text = $text -replace '(?ms)^Host memhub-bob\n(?:  .*\n)*', ''
$block = "`nHost memhub-bob`n  HostName $CloudHost`n  HostKeyAlias $CloudHost`n  User bob`n  IdentityFile $($key -replace '\\','/')`n  IdentitiesOnly yes`n"
[System.IO.File]::WriteAllText($config, $text.TrimEnd() + $block, (New-Object System.Text.UTF8Encoding($false)))

Write-Host '== SSH check =='
ssh -i $key -o BatchMode=yes -o IdentitiesOnly=yes bob@$CloudHost 'whoami; id' | Out-Host

$tgz = Join-Path $env:TEMP 'agent-memory-hub-0.1.87.tgz'
Write-Host '== Download memhub =='
scp -i $key -o BatchMode=yes bob@${CloudHost}:/srv/memhub/dist/agent-memory-hub-0.1.87.tgz $tgz | Out-Host

$tool = Join-Path $env:LOCALAPPDATA 'memhub-bob'
Write-Host "== Install into $tool =="
npm install --prefix $tool $tgz | Out-Host
$cli = Join-Path $tool 'node_modules\agent-memory-hub\dist\cli.js'
if (-not (Test-Path $cli)) { throw "memhub CLI not found at $cli" }

Write-Host "== Initialize Bob hub at $HubRoot =="
function Invoke-Memhub([string[]]$MemhubArgs) {
  $out = & node $cli @MemhubArgs 2>&1
  $code = $LASTEXITCODE
  $out | Out-Host
  if ($code -ne 0) { throw "memhub failed (exit $code): $($MemhubArgs -join ' ')" }
}
Invoke-Memhub @('init', '--root', $HubRoot)
Invoke-Memhub @('sync', 'init', '--root', $HubRoot, '--remote', 'memhub-bob:/srv/memhub/central.git')
Invoke-Memhub @('sync', 'pull', '--root', $HubRoot)
Invoke-Memhub @('personal', 'init', '--root', $HubRoot, '--remote', 'memhub-bob:/srv/memhub/personal/bob.git')
Invoke-Memhub @('personal', 'sync', '--root', $HubRoot)

Write-Host '== Verify department layer visibility =='
node $cli search 'department status page' --root $HubRoot --json | Out-Host
Write-Host '== Verify team layer requires --team =='
node $cli search '502 gateway' --root $HubRoot --json | Out-Host
node $cli search '502 gateway' --root $HubRoot --team team-ops --json | Out-Host

Write-Host ''
Write-Host "Done. Hub: $HubRoot"
Write-Host "Central: memhub-bob:/srv/memhub/central.git"
Write-Host "Personal: memhub-bob:/srv/memhub/personal/bob.git"
Write-Host "CLI: node `"$cli`""




















