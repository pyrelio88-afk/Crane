# 真实窗口 UI 测试（FlaUI / UIA3）：对 out/app/Crane.exe 跑 tests/Crane.UiTests。Core 用 $env:CRANE_CORE_DIR。
. (Join-Path $PSScriptRoot "common.ps1")
$exe = Join-Path $Out "app/Crane.exe"
if (-not (Test-Path $exe)) { throw "先跑 build.ps1" }
$env:CRANE_APP_EXE = $exe
$results = Join-Path $Out "test-results"
Invoke-Checked "dotnet test (Crane.UiTests)" {
  dotnet test (Join-Path $Native "tests/Crane.UiTests/Crane.UiTests.csproj") -c Release --logger "trx;LogFileName=ui.trx" --logger "console;verbosity=normal" --results-directory $results -nologo --blame-hang-timeout 4m
}
