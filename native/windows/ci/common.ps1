# ci/*.ps1 共用：路径与小工具。约定见 .github/workflows/windows-native.yml（输入 $env:CRANE_CORE_DIR，产物写 out/）。
$ErrorActionPreference = "Stop"
$Native = Split-Path -Parent $PSScriptRoot           # native/windows
$Out = Join-Path $Native "out"
New-Item -ItemType Directory -Force -Path $Out | Out-Null

function Invoke-Checked([string]$what, [scriptblock]$block) {
  & $block
  if ($LASTEXITCODE -ne 0) { throw "$what 失败（exit $LASTEXITCODE）" }
}

function Add-Summary([string]$markdown) {
  if ($env:GITHUB_STEP_SUMMARY) { Add-Content -Path $env:GITHUB_STEP_SUMMARY -Value $markdown -Encoding utf8 }
  Write-Host $markdown
}

function Get-DirBytes([string]$dir) {
  (Get-ChildItem -Recurse -File $dir | Measure-Object -Property Length -Sum).Sum
}

# App 起不来时：系统事件日志里的崩溃记录（含 .NET 未处理异常的堆栈、出错模块、异常码）+ 目录里的 .pri / .xbf
function Show-CrashDiagnostics([string]$appDir) {
  Write-Host "--- 应用目录里的资源索引"
  Get-ChildItem $appDir -File | Where-Object { $_.Extension -in ".pri", ".xbf", ".exe" } | Format-Table Name, Length | Out-String | Write-Host
  Write-Host "--- 事件日志（最近 15 分钟，Application）"
  try {
    Get-WinEvent -FilterHashtable @{ LogName = "Application"; StartTime = (Get-Date).AddMinutes(-15) } -ErrorAction Stop |
      Where-Object { $_.ProviderName -in ".NET Runtime", "Application Error", "Windows Error Reporting" -or $_.Message -match "Crane" } |
      Select-Object -First 8 | ForEach-Object { "[$($_.TimeCreated)] $($_.ProviderName) $($_.Id)`n$($_.Message)`n" } | Write-Host
  } catch { Write-Host "（读不到事件日志：$($_.Exception.Message)）" }
}
