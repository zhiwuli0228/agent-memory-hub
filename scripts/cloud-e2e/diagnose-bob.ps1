# Diagnose Bob's federation when onboarding produced zero-tier evidence.
# Run on the independent PC:
#   .\scripts\cloud-e2e\diagnose-bob.ps1
param(
  [string]$HubRoot = 'C:\memhub\bob',
  [string]$CloudHost = '43.138.213.197',
  [string]$Cli = (Join-Path $env:LOCALAPPDATA 'memhub-bob\node_modules\agent-memory-hub\dist\cli.js')
)

$key = Join-Path $env:USERPROFILE '.ssh\amh_bob_ed25519'
$log = Join-Path $HubRoot 'diagnose.txt'
$lines = New-Object System.Collections.Generic.List[string]
function Say([string]$text) { $lines.Add($text); Write-Host $text }

Say "== versions =="
Say ((& node --version 2>&1) -join ' ')
Say ((& git --version 2>&1) -join ' ')
Say "cli=$Cli exists=$(Test-Path $Cli) key=$key exists=$(Test-Path $key)"
Say "hub=$HubRoot exists=$(Test-Path $HubRoot)"

Say "== ssh direct =="
Say ((& ssh -i $key -o BatchMode=yes -o IdentitiesOnly=yes "bob@$CloudHost" 'whoami; git --git-dir=/srv/memhub/central.git ls-tree -r --name-only master' 2>&1) -join "`n")

Say "== git remote/config =="
if (Test-Path (Join-Path $HubRoot '.git')) {
  Say ((& git -C $HubRoot remote -v 2>&1) -join "`n")
  Say ((& git -C $HubRoot status -sb 2>&1) -join "`n")
  Say "== git fetch (no merge) =="
  Say ((& git -C $HubRoot fetch memhub-bob 2>&1) -join "`n")
  Say "fetch exit=$LASTEXITCODE"
}

Say "== memhub sync status =="
if (Test-Path $Cli) { Say ((& node $Cli sync status --root $HubRoot --json 2>&1) -join "`n") }
Say "== memhub sync pull =="
if (Test-Path $Cli) {
  Say ((& node $Cli sync pull --root $HubRoot --json 2>&1) -join "`n")
  Say "pull exit=$LASTEXITCODE"
  Say ((& node $Cli status --root $HubRoot --json 2>&1) -join "`n")
}

New-Item -ItemType Directory -Path $HubRoot -Force | Out-Null
$lines | Set-Content $log -Encoding utf8
Write-Host "Wrote $log"
