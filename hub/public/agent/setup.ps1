# Connect this Windows machine to KRNL OS. Agents in KRNL OS then run here through
# Claude Code and Codex, signed in with your own subscriptions.
#
#   & ([scriptblock]::Create((irm <site>/agent/setup.ps1))) <site> <code>
#
# Agents -> Connect a device in KRNL OS shows the command with both filled in. A site whose API is
# served from another address (a local build) takes that address between the two:
# setup.ps1 <site> <api url> <code>.
#
# To bring a connected machine's kit up to date (and its scheduled task to the current one,
# which restarts the runner after the kit updates itself), without connecting it again:
#
#   & ([scriptblock]::Create((irm <site>/agent/setup.ps1))) -Update <site>
#
# KRNL OS on this computer (the desktop app, at 127.0.0.1) adds -KitKey <key>: the public half of the key
# it signs its own kit with. The kit is then checked against that key, here and at every update, instead
# of KRNL OS's (docs/agent-api.md, "How a device trusts its kit").
param([string]$Web, [string]$Site, [string]$Code, [switch]$Update, [string]$KitKey)
$ErrorActionPreference = 'Stop'

$dir = Join-Path $env:USERPROFILE '.atlas'
if ($Update) {
  $config = Join-Path $dir 'agent.json'
  if (-not (Test-Path $config)) { throw "No $config here. Connect this device from KRNL OS -> Agents -> Connect a device." }
  $paired = Get-Content -Raw $config | ConvertFrom-Json
  if (-not $Web) { $Web = $paired.url }
  if (-not $Web) { $Web = 'https://os.krnl.studio' }
  $Web = $Web.TrimEnd('/')
  # The key the device was set up with counts for the address it was set up with, and no other.
  if (-not $KitKey -and $paired.kitKey -and "$($paired.url)".TrimEnd('/') -eq $Web) { $KitKey = $paired.kitKey }
} else {
  # <site> <code> arrives as Web and Site; the site's API is then the site itself.
  if ($Web -and $Site -and -not $Code) { $Code = $Site; $Site = $Web }
  if (-not $Web -or -not $Site -or -not $Code) { throw 'usage: setup.ps1 <site url> <code>, or setup.ps1 -Update' }
}
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { throw 'KRNL OS needs Node 18+. Install it from https://nodejs.org and run this again.' }
if ([int](& $node -p 'process.versions.node.split(".")[0]') -lt 18) { throw "Node $(& $node -v) is too old; KRNL OS needs 18+." }

New-Item -ItemType Directory -Force -Path $dir | Out-Null
# Verify the pinned signature and bootstrap modules before executing downloaded code.
# atlas-tools.mjs and atlas-knowledge.mjs come from the verified signed manifest.
$bootstrap = @'
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { pathToFileURL } from 'node:url';
// A refusal is the message a person acts on: say it, without a stack trace around it.
process.on('uncaughtException', (e) => { console.error('Error: ' + (e?.message ?? e)); process.exit(1); });
const PINNED_KEY = 'MCowBQYDK2VwAyEAhgBx5x5sTa+HPYtEc4OwZ+antMMIZt2CVfShOqCRQY8=';
const [web, dir, localKey = ''] = process.argv.slice(2);
const base = String(web).replace(/\/+$/, '');
// A KRNL OS on this computer signs the kit it ships with a key of its own, whose public half its setup
// command carries (docs/agent-api.md). That key counts only for this computer's own address; a kit from
// anywhere else must carry KRNL OS's signature.
const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname.toLowerCase());
if (localKey && !loopback) throw new Error('a kit key is accepted only from KRNL OS on this computer (127.0.0.1); nothing installed');
const trust = localKey
  ? { key: localKey, json: 'kit-local.json', sig: 'kit-local.sig', who: 'the KRNL OS that showed you this command (is the port right?)' }
  : { key: PINNED_KEY, json: 'kit.json', sig: 'kit.sig', who: 'KRNL OS' };
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-verified-kit-'));
async function download(name) {
  const response = await fetch(base + '/agent/' + name, { redirect: 'error', signal: AbortSignal.timeout(60000), headers: { 'cache-control': 'no-cache' } });
  if (!response.ok) throw new Error(name + ': HTTP ' + response.status);
  if (Number(response.headers.get('content-length')) > 2097152) throw new Error(name + ' exceeds 2 MiB');
  const reader = response.body?.getReader(), chunks = []; let size = 0;
  if (!reader) throw new Error(name + ' has no body');
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    size += value.length;
    if (size > 2097152) { await reader.cancel(); throw new Error(name + ' exceeds 2 MiB'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}
try {
  const [bytes, signature] = await Promise.all([download(trust.json), download(trust.sig)]);
  const key = createPublicKey({ key: Buffer.from(trust.key, 'base64'), format: 'der', type: 'spki' });
  if (!verify(null, bytes, key, Buffer.from(signature.toString().trim(), 'base64'))) throw new Error(trust.json + ' is not signed by ' + trust.who + '; nothing installed');
  const manifest = JSON.parse(bytes.toString());
  for (const name of ['atlas-kit-recover.mjs', 'atlas-kit.mjs']) {
    const expected = manifest.files?.[name];
    if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)) throw new Error('Signed kit is missing ' + name);
    const body = await download(name);
    if (createHash('sha256').update(body).digest('hex') !== expected) throw new Error(name + ' does not match the signed kit; nothing installed');
    fs.writeFileSync(path.join(stage, name), body, { mode: 0o600, flag: 'wx' });
  }
  // A stdin bootstrap has no executable file. Older signed kit modules test
  // argv[1] with realpathSync, so suppress their standalone CLI entry point.
  const entry = process.argv[1]; process.argv[1] = undefined;
  let kit;
  try { kit = await import(pathToFileURL(path.join(stage, 'atlas-kit.mjs')).href); }
  finally { process.argv[1] = entry; }
  const cfg = localKey ? { url: base, kitKey: localKey } : { url: base };
  const checked = await kit.checkForUpdate(cfg, { dir, publicKey: trust.key });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const applied = await kit.applyUpdate(cfg, checked.manifest, { dir });
  console.log('✓ verified kit ' + applied.version);
} finally { fs.rmSync(stage, { recursive: true, force: true }); }
'@
$bootstrapArgs = @('--input-type=module', '-', $Web, $dir)
if ($KitKey) { $bootstrapArgs += $KitKey }
$bootstrap | & $node @bootstrapArgs
if ($LASTEXITCODE -ne 0) { throw 'Signed KRNL OS kit installation failed; no services started' }
# Live updates need nothing installed: atlas-live.mjs speaks Realtime over Node's own WebSocket.
Remove-Item -Recurse -Force (Join-Path $dir 'node_modules') -ErrorAction SilentlyContinue
$runner = Join-Path $dir 'atlas-runner.mjs'

if (-not $Update) {
  $pairArgs = @($runner, '--pair', $Site, $Code)
  if ($KitKey) { $pairArgs += @('--kit-key', $KitKey) }
  & $node @pairArgs
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

  # The folder edit runs work in (KOB-11), asked for with no default: without one, every run works in an empty
  # folder of its own. A console that cannot ask (non-interactive) leaves it for later.
  $current = & $node $runner --projects
  Write-Host ''
  Write-Host 'Which folder are your projects in? Runs that you, or people you let edit, start can change files there.'
  if ($current) { Write-Host "Leave it empty to keep $current." } else { Write-Host 'Leave it empty for none: every run then works in an empty folder of its own.' }
  for ($i = 0; $i -lt 3; $i++) {
    try { $projects = Read-Host 'Projects folder' } catch { break }
    if (-not $projects) { break }
    & $node $runner --projects $projects
    if ($LASTEXITCODE -eq 0) { break }
  }

  # The KRNL OS tools in your own Claude Code and Codex sessions too, not only in runs. They are added
  # as "krnl-os"; the "atlas" entry an older setup made is swapped for it, but only when it is ours.
  # Anything else called "atlas" or "krnl-os" is left alone. This never fails the setup.
  & $node (Join-Path $dir 'atlas-mcp-register.mjs')
  # Hooks that tell KRNL OS which Claude Code or Codex session is calling. They send no prompt text.
  # Codex runs them once you trust them with /hooks.
  & $node (Join-Path $dir 'atlas-hook.mjs') install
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
  Write-Host "Done. Mention an agent in KRNL OS and it starts here. Logs: $log"
  $projects = & $node $runner --projects
  if ($projects) {
    Write-Host "Edit runs work in $projects. Chat-only runs, and runs about nothing there, work in an empty folder of their own."
  } else {
    Write-Host "No projects folder: every run works in an empty folder of its own. To choose one: node `"$runner`" --projects <folder>"
  }
  Write-Host 'To remove: Unregister-ScheduledTask -TaskName AtlasRunner'
}
