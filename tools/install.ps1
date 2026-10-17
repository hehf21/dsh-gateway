# 把 dsh-gateway 装进 DSH 桌面版 profile（默认 desktop）。
#
# 做的事：
#   1. 备份 profile 的 package.json 与 cordis.patch.yml
#   2. package.json 里加 link 依赖 + 加入 dsh.profile.bundles
#   3. cordis.patch.yml 里写一段带标记的配置块（重复执行会整段替换）
#   4. 用桌面版自带的 node + pnpm 跑一次 pnpm install
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/install.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/install.ps1 -Mode server -ListenHost 10.0.0.2
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/install.ps1 -Mode client -Upstream http://10.0.0.2:18899 -UpstreamToken xxx
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/install.ps1 -Mode switchable -Upstream http://10.0.0.2:18899 -UpstreamToken xxx
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/install.ps1 -Mode off -SkipInstall
param(
  [ValidateSet('off', 'server', 'client', 'switchable')][string]$Mode = 'off',
  [string]$ListenHost = '10.0.0.2',
  [int]$ListenPort = 18899,
  [string]$Upstream = '',
  [string]$UpstreamToken = '',
  [string]$Profile = 'desktop',
  [string]$DesktopRoot = '',
  [switch]$SkipInstall
)

$ErrorActionPreference = 'Stop'
# Windows PowerShell 5.1 的 -Encoding UTF8 会写 BOM，Node/pnpm 读 JSON 会炸；统一用无 BOM 写。
$utf8 = New-Object System.Text.UTF8Encoding($false)
$pluginDir = Split-Path -Parent $PSScriptRoot
$pluginDirUnix = $pluginDir -replace '\\', '/'
$profileDir = Join-Path $env:USERPROFILE ".dsh\profiles\$Profile"
$manifestPath = Join-Path $profileDir 'package.json'
$patchPath = Join-Path $profileDir 'cordis.patch.yml'

if (-not (Test-Path $manifestPath)) { throw "找不到 profile：$profileDir" }
if (($Mode -eq 'client' -or $Mode -eq 'switchable') -and $Upstream -eq '') { throw "-Mode $Mode 需要 -Upstream（例：http://10.0.0.2:18899）" }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
Copy-Item $manifestPath "$manifestPath.bak-gateway-$stamp"
if (Test-Path $patchPath) { Copy-Item $patchPath "$patchPath.bak-gateway-$stamp" }
Write-Host "已备份 profile 配置（后缀 .bak-gateway-$stamp）"

# ---- package.json：link 依赖 + bundles -------------------------------------
$manifest = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($null -eq $manifest.dependencies) {
  $manifest | Add-Member -NotePropertyName dependencies -NotePropertyValue ([pscustomobject]@{})
}
$linkSpec = "link:$pluginDirUnix"
if ($manifest.dependencies.'dsh-gateway' -ne $linkSpec) {
  $manifest.dependencies | Add-Member -NotePropertyName 'dsh-gateway' -NotePropertyValue $linkSpec -Force
}
if ($null -eq $manifest.dsh) { throw 'profile package.json 没有 dsh 字段，不是 DSH profile？' }
$bundles = @($manifest.dsh.profile.bundles)
if ($bundles -notcontains 'dsh-gateway') { $bundles += 'dsh-gateway' }
$manifest.dsh.profile.bundles = $bundles
$manifest | ConvertTo-Json -Depth 20 | ForEach-Object { [System.IO.File]::WriteAllText($manifestPath, $_, $utf8) }
Write-Host "package.json：已登记 link:$pluginDirUnix 与 bundle dsh-gateway"

# ---- cordis.patch.yml：带标记的配置块 ---------------------------------------
$begin = '# >>> dsh-gateway'
$end = '# <<< dsh-gateway'
$lines = @(
  $begin,
  '- id: gateway',
  '  config:',
  "    mode: $Mode"
)
switch ($Mode) {
  'server' {
    $lines += "    listenHost: '$ListenHost'"
    $lines += "    listenPort: $ListenPort"
  }
  'client' {
    $lines += "    upstream: '$Upstream'"
    if ($UpstreamToken -ne '') { $lines += "    upstreamToken: '$UpstreamToken'" }
  }
  'switchable' {
    $lines += "    upstream: '$Upstream'"
    if ($UpstreamToken -ne '') { $lines += "    upstreamToken: '$UpstreamToken'" }
  }
}
$lines += $end
$block = $lines -join "`n"

$patch = if (Test-Path $patchPath) { Get-Content $patchPath -Raw -Encoding UTF8 } else { '' }
$pattern = [regex]::Escape($begin) + '[\s\S]*?' + [regex]::Escape($end)
if ($patch -match $pattern) {
  $patch = [regex]::Replace($patch, $pattern, $block.Replace('$', '$$'))
} else {
  $patch = ($patch.TrimEnd() + "`n`n" + $block + "`n").TrimStart()
}
[System.IO.File]::WriteAllText($patchPath, $patch, $utf8)
Write-Host "cordis.patch.yml：已写入 mode=$Mode"

# ---- pnpm install -----------------------------------------------------------
if (-not $SkipInstall) {
  # 桌面版自带的 node/pnpm：不同机器安装路径不同，逐个试；都没有就退回 PATH 上的 pnpm。
  $roots = @(
    $DesktopRoot,
    'D:\tools\DeepSeekHarness',
    (Join-Path $env:ProgramFiles 'DeepSeek Harness'),
    (Join-Path ${env:ProgramFiles(x86)} 'DeepSeek Harness'),
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness'),
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeekHarness')
  ) | Where-Object { $_ -ne '' -and (Test-Path $_) }

  # 正在运行的桌面版路径最准：安装目录可能带空格，也可能在 D:\ 或别的盘。
  $runningApp = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -ne $runningApp -and $runningApp.Path) {
    $roots = @((Split-Path -Parent $runningApp.Path)) + @($roots)
  }

  $node = $null
  $pnpm = $null
  foreach ($root in $roots) {
    $candidateNode = Join-Path $root 'resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
    $candidatePnpm = Join-Path $root 'resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
    if ((Test-Path $candidateNode) -and (Test-Path $candidatePnpm)) { $node = $candidateNode; $pnpm = $candidatePnpm; break }
  }

  Write-Host 'pnpm install …'
  if ($null -ne $node) {
    & $node $pnpm install --dir $profileDir --reporter=append-only
  } elseif ($null -ne (Get-Command pnpm -ErrorAction SilentlyContinue)) {
    pnpm install --dir $profileDir --reporter=append-only
  } else {
    throw '找不到 pnpm。用 -DesktopRoot <DeepSeek Harness 安装目录> 指定桌面版位置，或先装 pnpm。'
  }
  if ($LASTEXITCODE -ne 0) { throw "pnpm install 失败（exit $LASTEXITCODE）。先退出 DSH 桌面版再重试。" }
}

Write-Host ''
Write-Host '装好了。下一步：完全退出并重开 DeepSeek Harness 桌面版（宿主插件只在启动时加载）。'
if ($Mode -eq 'server') {
  Write-Host "重启后：本机在 $ListenHost`:$ListenPort 提供网关；令牌见 $env:USERPROFILE\.dsh\dsh-gateway\token.txt"
  Write-Host "另一台电脑：把本插件装进它的 profile，再用 -Mode client -Upstream http://$ListenHost`:$ListenPort -UpstreamToken <令牌>"
}
if ($Mode -eq 'client') {
  Write-Host "重启后：本机桌面端的所有请求都会转发到 $Upstream，窗口里看到的是远端那台 DSH。"
}
if ($Mode -eq 'switchable') {
  Write-Host "重启后：桌面端右下角出现「本机 / 网关」小胶囊，点一下就切；状态记在 $env:USERPROFILE\.dsh\dsh-gateway\switch.json"
}
