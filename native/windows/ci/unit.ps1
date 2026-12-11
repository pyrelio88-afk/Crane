# 连接层单测（含对真实 Core 的集成测试：CRANE_CORE_DIR 是 core 作业打包好的 Core + node.exe）。
. (Join-Path $PSScriptRoot "common.ps1")
$env:CRANE_REQUIRE_CORE = if ($env:CRANE_CORE_DIR) { "1" } else { "0" }
$results = Join-Path $Out "test-results"
Invoke-Checked "dotnet test (Crane.Client.Tests)" {
  dotnet test (Join-Path $Native "tests/Crane.Client.Tests/Crane.Client.Tests.csproj") -c Release --logger "trx;LogFileName=client.trx" --logger "console;verbosity=normal" --results-directory $results -nologo --blame-hang-timeout 4m
}
