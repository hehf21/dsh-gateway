# 从 DSH 桌面版 profile 里撤掉 dsh-gateway：删 link 依赖、bundle 登记和配置块。
# 用法：pwsh -File tools/uninstall.ps1 [-Profile desktop] [-SkipInstall]
param(
  [string]$Profile = 'desktop',
  [switch]$SkipInstall
)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$profileDir = Join-Path $env:USERPROFILE ".dsh\profiles\$Profile"
$manifestPath = Join-Path $profileDir 'package.json'
$patchPath = Join-Path $profileDir 'cordis.patch.yml'
if (-not (Test-Path $manifestPath)) { throw "找不到 profile：$profileDir" }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
Copy-Item $manifestPath "$manifestPath.bak-gateway-rm-$stamp"
if (Test-Path $patchPath) { Copy-Item $patchPath "$patchPath.bak-gateway-rm-$stamp" }

$manifest = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($null -ne $manifest.dependencies.'dsh-gateway') {
  $manifest.dependencies.PSObject.Properties.Remove('dsh-gateway')
}
$bundles = @($manifest.dsh.profile.bundles) | Where-Object { $_ -ne 'dsh-gateway' }
$manifest.dsh.profile.bundles = $bundles
$manifest | ConvertTo-Json -Depth 20 | ForEach-Object { [System.IO.File]::WriteAllText($manifestPath, $_, $utf8) }

if (Test-Path $patchPath) {
  $patch = Get-Content $patchPath -Raw -Encoding UTF8
  $pattern = [regex]::Escape('# >>> dsh-gateway') + '[\s\S]*?' + [regex]::Escape('# <<< dsh-gateway')
  $patch = [regex]::Replace($patch, $pattern, '').TrimEnd() + "`n"
  [System.IO.File]::WriteAllText($patchPath, $patch, $utf8)
}

if (-not $SkipInstall) {
  $node = 'D:\tools\DeepSeekHarness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
  $pnpm = 'D:\tools\DeepSeekHarness\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
  & $node $pnpm install --dir $profileDir --reporter=append-only
}
Write-Host '已撤掉 dsh-gateway。重启桌面版生效。'
