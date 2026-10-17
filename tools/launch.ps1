# 用"本机模式 / 网关模式"启动 DSH 桌面版：切换靠环境变量，不改 profile、不跑 pnpm。
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/launch.ps1 -Mode local
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/launch.ps1 -Mode gateway -Upstream http://10.0.0.2:18899 -Token xxxx
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/launch.ps1 -Mode status
#
# 首次用 -Mode gateway 带上 -Upstream/-Token，之后会记住（存在 ~/.dsh/dsh-gateway/launch.json），
# 双击同目录的「本机模式.cmd」「网关模式.cmd」即可。
param(
  [ValidateSet('local', 'gateway', 'server', 'status')][string]$Mode = 'status',
  [string]$Upstream = '',
  [string]$Token = '',
  [string]$ListenHost = '10.0.0.2',
  [int]$ListenPort = 18899,
  [string]$Exe = '',
  [switch]$Force
)

$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$stateDir = Join-Path $env:USERPROFILE '.dsh\dsh-gateway'
$statePath = Join-Path $stateDir 'launch.json'
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null

function Read-State {
  if (Test-Path $statePath) {
    try { return Get-Content $statePath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
  }
  return $null
}

function Write-State($state) {
  [System.IO.File]::WriteAllText($statePath, ($state | ConvertTo-Json -Depth 5), $utf8)
}

function Find-Exe {
  if ($Exe -ne '' -and (Test-Path $Exe)) { return $Exe }
  # 运行中的实例路径最准；没有就试常见安装位置，最后按盘符浅扫一层。
  $runningApp = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($null -ne $runningApp -and $runningApp.Path) { return $runningApp.Path }
  $candidates = @(
    'D:\tools\DeepSeekHarness\DeepSeek Harness.exe',
    (Join-Path $env:ProgramFiles 'DeepSeek Harness\DeepSeek Harness.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'DeepSeek Harness\DeepSeek Harness.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeek Harness\DeepSeek Harness.exe'),
    (Join-Path $env:LOCALAPPDATA 'Programs\DeepSeekHarness\DeepSeek Harness.exe')
  ) | Where-Object { Test-Path $_ }
  $found = $candidates | Select-Object -First 1
  if ($found) { return $found }
  foreach ($drive in @('C:\', 'D:\', 'E:\')) {
    if (-not (Test-Path $drive)) { continue }
    $hit = Get-ChildItem -Path $drive -Filter 'DeepSeek Harness.exe' -Depth 1 -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($hit) { return $hit.FullName }
  }
  return $null
}

$state = Read-State
if ($Mode -eq 'status') {
  Write-Host "上次使用的网关地址：$(if ($state) { $state.upstream } else { '（还没配过）' })"
  $switchFile = Join-Path $stateDir 'switch.json'
  if (Test-Path $switchFile) {
    try {
      $switch = Get-Content $switchFile -Raw -Encoding UTF8 | ConvertFrom-Json
      Write-Host "界面里选的模式：$($switch.target)（$($switch.updatedAt)）"
    } catch {
      Write-Host '界面里选的模式：（switch.json 读不出来）'
    }
  } else {
    Write-Host '界面里选的模式：（还没在界面里切过）'
  }
  Write-Host "profile 配置里的模式："
  $patch = Join-Path $env:USERPROFILE '.dsh\profiles\desktop\cordis.patch.yml'
  if (Test-Path $patch) {
    $text = Get-Content $patch -Raw -Encoding UTF8
    $m = [regex]::Match($text, '# >>> dsh-gateway[\s\S]*?# <<< dsh-gateway')
    if ($m.Success) { $m.Value } else { Write-Host '（没找到 dsh-gateway 配置块，先跑 install.ps1）' }
  }
  exit 0
}

$exePath = Find-Exe
if (-not $exePath) { throw '找不到 DeepSeek Harness.exe，用 -Exe 指定完整路径' }

if ($Mode -eq 'gateway') {
  if ($Upstream -eq '' -and $state) { $Upstream = $state.upstream }
  if ($Token -eq '' -and $state) { $Token = $state.token }
  if ($Upstream -eq '') { throw '网关模式需要 -Upstream，例如 -Upstream http://10.0.0.2:18899' }
  if ($Token -eq '') { throw '网关模式需要 -Token（主机端 ~/.dsh/dsh-gateway/token.txt）' }
  Write-State ([pscustomobject]@{ upstream = $Upstream; token = $Token; updatedAt = (Get-Date).ToString('s') })
}

# 杀掉正在运行的实例：环境变量只在进程启动时读一次，不重启不会生效。
$running = @(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue)
if ($running.Count -gt 0) {
  if (-not $Force) {
    Write-Host "即将关闭正在运行的 DeepSeek Harness（$($running.Count) 个进程），3 秒后继续，Ctrl+C 取消…"
    Start-Sleep -Seconds 3
  }
  $running | Stop-Process -Force -ErrorAction SilentlyContinue
  $deadline = (Get-Date).AddSeconds(15)
  while (@(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue).Count -gt 0 -and (Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 300
  }
}

switch ($Mode) {
  'local' {
    $env:DSH_GATEWAY_MODE = 'off'
    Write-Host '以【本机模式】启动：这台电脑用自己的 DSH。'
  }
  'gateway' {
    # 用 switchable 而不是 client：界面里会带上右下角胶囊，随时能切回本机。
    $env:DSH_GATEWAY_MODE = 'switchable'
    $env:DSH_GATEWAY_UPSTREAM = $Upstream
    $env:DSH_GATEWAY_TOKEN = $Token
    Write-Host "以【网关模式】启动：转发到 $Upstream（右下角胶囊可切回本机）。"
  }
  'server' {
    $env:DSH_GATEWAY_MODE = 'server'
    $env:DSH_GATEWAY_LISTEN_HOST = $ListenHost
    $env:DSH_GATEWAY_LISTEN_PORT = "$ListenPort"
    Write-Host "以【网关服务端】启动：监听 $ListenHost`:$ListenPort。"
  }
}

Start-Process -FilePath $exePath -WorkingDirectory (Split-Path -Parent $exePath)
Write-Host '已启动。窗口出来后再确认一眼内容对不对。'
