# Connect this Windows machine to Atlas. Agents in Atlas then run here through
# Claude Code and Codex, signed in with your own subscriptions.
#
#   & ([scriptblock]::Create((irm <atlas>/agent/setup.ps1))) <atlas> <atlas api> <code>
#
# Agents -> Connect a device in Atlas shows the command with all three filled in.
#
# To bring a connected machine's kit up to date (and its scheduled task to the current one,
# which restarts the runner after the kit updates itself), without connecting it again:
#
#   & ([scriptblock]::Create((irm https://atlas.krnl.studio/agent/setup.ps1))) -Update
param([string]$Web, [string]$Site, [string]$Code, [switch]$Update)
$ErrorActionPreference = 'Stop'

$dir = Join-Path $env:USERPROFILE '.atlas'
if ($Update) {
  $config = Join-Path $dir 'agent.json'
  if (-not (Test-Path $config)) { throw "No $config here. Connect this device from Atlas -> Agents -> Connect a device." }
  if (-not $Web) { $Web = (Get-Content -Raw $config | ConvertFrom-Json).url }
  if (-not $Web) { $Web = 'https://atlas.krnl.studio' }
} elseif (-not $Web -or -not $Site -or -not $Code) { throw 'usage: setup.ps1 <atlas url> <atlas api url> <code>, or setup.ps1 -Update' }
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'Atlas needs Node 18+. Install it from https://nodejs.org and run this again.' }
if ([int](& $node -p 'process.versions.node.split(".")[0]') -lt 18) { throw "Node $(& $node -v) is too old; Atlas needs 18+." }

New-Item -ItemType Directory -Force -Path $dir | Out-Null
# The same files scripts/kit-sign.mjs lists in kit.json (the .sh ones too, so the kit matches it);
# then record which kit this is. After that the runner keeps the kit up to date itself.
foreach ($f in 'atlas-kit-recover.mjs', 'atlas-kit.mjs', 'atlas-live.mjs', 'atlas-runner.mjs', 'atlas-feed.mjs', 'atlas-watch.mjs', 'atlas-mcp.mjs', 'atlas-history.mjs', 'atlas-history-label.mjs', 'install.sh', 'update.sh') {
  Invoke-WebRequest -UseBasicParsing -Uri "$Web/agent/$f" -OutFile (Join-Path $dir $f)
}
& $node (Join-Path $dir 'atlas-kit.mjs') record $Web
# Live updates need nothing installed: atlas-live.mjs speaks Realtime over Node's own WebSocket.
Remove-Item -Recurse -Force (Join-Path $dir 'node_modules') -ErrorAction SilentlyContinue
$runner = Join-Path $dir 'atlas-runner.mjs'
$mcp = Join-Path $dir 'atlas-mcp.mjs'

if (-not $Update) {
  & $node $runner --pair $Site $Code
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  # The Atlas tools in your own Claude Code and Codex sessions too, not only in runs.
  if (Get-Command claude -ErrorAction SilentlyContinue) {
    claude mcp remove --scope user atlas *> $null
    claude mcp add --scope user atlas -- $node $mcp | Out-Null
    Write-Host 'OK Atlas tools added to Claude Code'
  }
  if (Get-Command codex -ErrorAction SilentlyContinue) {
    codex mcp remove atlas *> $null
    codex mcp add atlas -- $node $mcp | Out-Null
    Write-Host 'OK Atlas tools added to Codex'
  }
}

# Keep the runner on: start it at sign-in, hidden, and restart it if it stops. After a kit
# update it exits with code 75; the loop starts it again on the new code at once.
# ATLAS_RUNNER_LOOP tells the runner the loop is there, so it does not also start a replacement.
$log = Join-Path $dir 'runner.log'
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -WorkingDirectory $dir `
  -Argument "-NoProfile -WindowStyle Hidden -Command `"do { `$env:ATLAS_RUNNER_LOOP = '1'; & '$node' '$runner' *>> '$log' } while (`$LASTEXITCODE -eq 75)`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName 'AtlasRunner' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Stop-ScheduledTask -TaskName 'AtlasRunner' -ErrorAction SilentlyContinue
# A runner the old task started can outlive it; stop it so only the new one runs.
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like "*$runner*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-ScheduledTask -TaskName 'AtlasRunner'

Write-Host ''
if ($Update) {
  Write-Host "Done. The kit keeps itself up to date from now on. Logs: $log"
} else {
  Write-Host "Done. Mention an agent in Atlas and it starts here. Logs: $log"
  Write-Host "Agents may work anywhere in your user folder; narrow `"dirs`" in $dir\agent.json if you like."
  Write-Host 'To remove: Unregister-ScheduledTask -TaskName AtlasRunner'
}
