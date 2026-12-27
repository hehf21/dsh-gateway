# dsh-gateway local installer: copy the plugin to a stable directory and
# write ~/.dsh/dsh-gateway/config.json. Registration itself is done in the
# DSH Plugins page ("Add plugin -> Local directory") - see INSTALL.md.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\install-local.ps1 -Mode server -ListenHost 10.0.0.2 -ListenPort 8445
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\install-local.ps1 -Mode client -Upstream http://10.0.0.2:8445 -UpstreamToken <token>
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\install-local.ps1 -Mode switchable -Upstream http://10.0.0.2:8445 -UpstreamToken <token>
param(
  [ValidateSet('server', 'client', 'switchable')][string]$Mode = 'switchable',
  [string]$Upstream = '',
  [string]$UpstreamToken = '',
  [string]$ListenHost = '',
  [int]$ListenPort = 8445
)

$ErrorActionPreference = 'Stop'
$src = $PSScriptRoot
$pkg = Join-Path $src 'package.json'
if (-not (Test-Path $pkg) -or -not (Test-Path (Join-Path $src 'index.js'))) {
  throw 'Run this script inside the extracted dsh-gateway folder (index.js not found here).'
}
if ((Get-Content $pkg -Raw -Encoding UTF8) -notmatch '"name"\s*:\s*"dsh-gateway-relay"') {
  throw 'package.json in this folder is not named dsh-gateway-relay; aborting.'
}
if (($Mode -eq 'client' -or $Mode -eq 'switchable') -and $Upstream -eq '') {
  throw "-Mode $Mode requires -Upstream, e.g. http://10.0.0.2:8445"
}

# --- copy plugin files to a stable install dir ------------------------------
$dst = Join-Path $env:USERPROFILE '.dsh\local-plugins\dsh-gateway-relay'
New-Item -ItemType Directory -Force (Split-Path $dst) | Out-Null
if (Test-Path $dst) {
  $oldPkg = Join-Path $dst 'package.json'
  if (-not (Test-Path $oldPkg) -or ((Get-Content $oldPkg -Raw -Encoding UTF8) -notmatch '"name"\s*:\s*"dsh-gateway-relay"')) {
    throw "Target exists but is not a dsh-gateway-relay install, refusing to overwrite: $dst"
  }
  Remove-Item $dst -Recurse -Force
}
New-Item -ItemType Directory -Force $dst | Out-Null
foreach ($f in @('index.js', 'client.js', 'cordis.patch.yml', 'package.json', 'README.md', 'LICENSE', 'INSTALL.md')) {
  $from = Join-Path $src $f
  if (Test-Path $from) { Copy-Item $from $dst -Force }
}
Copy-Item (Join-Path $src 'lib') (Join-Path $dst 'lib') -Recurse -Force
Write-Host "Copied plugin to $dst"

# --- write runtime config ----------------------------------------------------
$cfgDir = Join-Path $env:USERPROFILE '.dsh\dsh-gateway'
New-Item -ItemType Directory -Force $cfgDir | Out-Null
$cfgPath = Join-Path $cfgDir 'config.json'
if (Test-Path $cfgPath) {
  Copy-Item $cfgPath "$cfgPath.bak-$(Get-Date -Format yyyyMMdd-HHmmss)" -Force
  Write-Host 'Backed up existing config.json'
}
$cfg = [ordered]@{ mode = $Mode }
if ($Mode -eq 'server') {
  if ($ListenHost -ne '') { $cfg.listenHost = $ListenHost }
  $cfg.listenPort = $ListenPort
} else {
  $cfg.upstream = $Upstream
  if ($UpstreamToken -ne '') { $cfg.upstreamToken = $UpstreamToken }
}
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json), $utf8)
Write-Host "Wrote $cfgPath :"
Write-Host (Get-Content $cfgPath -Raw)

Write-Host @"
Next steps (about 1 minute):
1. Open DSH desktop -> Plugins -> Add plugin -> Local directory
2. Paste this path: $dst
3. Toggle the 'gateway' row off/on (or restart DSH)
4. Host check: curl -H "x-dsh-gateway-token: <token from $cfgDir\token.txt>" http://<listenHost>:$ListenPort/_gateway/info
"@
