# Bob-side acceptance checks after onboarding.
# Usage on the independent Windows PC:
#   .\scripts\cloud-e2e\verify-bob.ps1
param(
  [string]$HubRoot = 'C:\memhub\bob',
  [string]$CloudHost = '43.138.213.197',
  [string]$Cli = (Join-Path $env:LOCALAPPDATA 'memhub-bob\node_modules\agent-memory-hub\dist\cli.js')
)

$ErrorActionPreference = 'Stop'
if (-not (Test-Path $Cli)) { throw "memhub CLI not found: $Cli" }

function Invoke-Cli([string[]]$CliArgs) {
  $raw = & node $Cli @CliArgs 2>&1
  if ($LASTEXITCODE -ne 0) { throw "memhub failed: $($CliArgs -join ' ')`n$raw" }
  ($raw -join "`n") | ConvertFrom-Json
}

$status = Invoke-Cli @('sync', 'status', '--root', $HubRoot, '--json')
$dept = Invoke-Cli @('search', 'department status page', '--root', $HubRoot, '--json')
$teamNoFlag = Invoke-Cli @('search', '502 gateway', '--root', $HubRoot, '--json')
$teamWithFlag = Invoke-Cli @('search', '502 gateway', '--root', $HubRoot, '--team', 'team-ops', '--json')
$private = Invoke-Cli @('search', 'token rotation', '--root', $HubRoot, '--json')

$key = Join-Path $env:USERPROFILE '.ssh\amh_bob_ed25519'
if (-not (Test-Path $key)) { throw "missing Bob key: $key" }
$centralTree = & ssh -i $key -o BatchMode=yes -o IdentitiesOnly=yes "bob@$CloudHost" 'git --git-dir=/srv/memhub/central.git ls-tree -r --name-only master' 2>&1
$centralHasPrivate = (($centralTree -join "`n") -match '(?m)^(knowledge-private|\.git-personal)/')

$checks = [ordered]@{
  hub = $HubRoot
  origin = $status.federation.origin
  personalRemote = $status.federation.personalRemote
  counts = $status.federation.counts
  departmentVisible = @($dept.hits).Count -gt 0
  teamHiddenWithoutFlag = @($teamNoFlag.hits).Count -eq 0
  teamVisibleWithFlag = @($teamWithFlag.hits).Count -gt 0
  alicePrivateHidden = @($private.hits).Count -eq 0
  centralHasNoPersonalState = -not $centralHasPrivate
}
$checks | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $HubRoot 'federation-evidence.json')
$checks | ConvertTo-Json -Depth 6

if (-not ($checks.departmentVisible -and $checks.teamHiddenWithoutFlag -and $checks.teamVisibleWithFlag -and $checks.alicePrivateHidden -and $checks.centralHasNoPersonalState)) {
  throw 'federation checks failed'
}
Write-Host 'FEDERATION CHECKS PASSED'
