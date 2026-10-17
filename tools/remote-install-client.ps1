# 在客户端机器上安装 dsh-gateway（switchable 模式），全程由 SSH 侧驱动。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File remote-install-client.ps1 -Basic 'Basic xxx'
param([Parameter(Mandatory = $true)][string]$Basic)
$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$p = "$env:USERPROFILE\.dsh\profiles\desktop"
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

Copy-Item "$p\package.json" "$p\package.json.pre-gw-$stamp"
Copy-Item "$p\cordis.patch.yml" "$p\cordis.patch.yml.pre-gw-$stamp"
Write-Output 'backed up'

Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 3
Write-Output 'app stopped'

$m = Get-Content "$p\package.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$m.dependencies | Add-Member -NotePropertyName 'dsh-gateway' -NotePropertyValue 'link:C:/dsh-plugins/dsh-gateway' -Force
[IO.File]::WriteAllText("$p\package.json", ($m | ConvertTo-Json -Depth 20), $utf8)

$node = 'D:\Deepseek harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$pnpm = 'D:\Deepseek harness\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.mjs'
& $node $pnpm install --dir $p --reporter=append-only 2>&1 | Select-Object -Last 3
Write-Output ('pnpm exit=' + $LASTEXITCODE)

$cfgDir = "$env:USERPROFILE\.dsh\dsh-gateway"
New-Item -ItemType Directory -Force $cfgDir | Out-Null
$cfg = [ordered]@{
  mode = 'switchable'
  upstream = 'https://10.0.0.2:8443'
  insecureTls = $true
  upstreamAuthorization = $Basic
} | ConvertTo-Json
[IO.File]::WriteAllText("$cfgDir\config.json", $cfg, $utf8)
Write-Output 'config.json written'

$lines = @('', '# >>> dsh-gateway', '- insert:', '    - id: gateway', '      name: dsh-gateway', '# <<< dsh-gateway')
$text = Get-Content "$p\cordis.patch.yml" -Raw -Encoding UTF8
[IO.File]::WriteAllText("$p\cordis.patch.yml", $text.TrimEnd() + (($lines -join "`n") + "`n"), $utf8)
Write-Output 'patch row appended'

$svc = New-Object -ComObject Schedule.Service
$svc.Connect()
$svc.GetFolder('\').GetTask('DSH-Gateway-Restart').Run($null) | Out-Null
Start-Sleep -Seconds 22

$procs = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue
$pids = $procs.Id
$port = (Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
  Where-Object { $pids -contains $_.OwningProcess -and $_.LocalAddress -eq '127.0.0.1' } |
  Select-Object -First 1).LocalPort
Write-Output ("procs=" + $procs.Count + " port=" + $port)
if ($port) {
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$port/_gateway/status" -UseBasicParsing -TimeoutSec 6
    Write-Output ("status=" + $r.Content)
  } catch {
    Write-Output ("err=" + [int]$_.Exception.Response.StatusCode)
  }
}
Get-Item "$p\package.json", "$p\cordis.patch.yml" | Select-Object Name, Length, LastWriteTime | Format-Table -AutoSize | Out-String
