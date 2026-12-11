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
