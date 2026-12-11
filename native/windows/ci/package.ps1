# 打 zip：out/app（Crane.exe 与运行库）+ core\（core-dist、roles、package.json、node.exe）。
# 然后把 zip 解到新目录真实启动一次（CRANE_NATIVE_BENCH=smoke：Core 握手 → 会话列表 → 正常退出），并确认 Core 跟着退出。
. (Join-Path $PSScriptRoot "common.ps1")
if (-not $env:CRANE_CORE_DIR -or -not (Test-Path (Join-Path $env:CRANE_CORE_DIR "core-dist/cli.mjs"))) { throw "CRANE_CORE_DIR 没有打包好的 Core" }
$app = Join-Path $Out "app"
if (-not (Test-Path (Join-Path $app "Crane.exe"))) { throw "先跑 build.ps1" }
$version = ([xml](Get-Content (Join-Path $Native "src/Crane.App/Crane.App.csproj"))).Project.PropertyGroup.Version | Where-Object { $_ } | Select-Object -First 1
$stage = Join-Path $Out "pkg/Crane"
if (Test-Path (Join-Path $Out "pkg")) { Remove-Item -Recurse -Force (Join-Path $Out "pkg") }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
Copy-Item -Recurse -Path (Join-Path $app "*") -Destination $stage -Exclude "*.pdb"
$core = Join-Path $stage "core"
New-Item -ItemType Directory -Force -Path $core | Out-Null
foreach ($item in "core-dist", "roles", "package.json", "node.exe") { Copy-Item -Recurse (Join-Path $env:CRANE_CORE_DIR $item) $core }
$zip = Join-Path $Out "Crane-$version-windows-x64.zip"
if (Test-Path $zip) { Remove-Item -Force $zip }
Compress-Archive -Path $stage -DestinationPath $zip -CompressionLevel Optimal
$zipBytes = (Get-Item $zip).Length

# 解压冒烟
$try = Join-Path $env:RUNNER_TEMP "crane-zip-smoke"
if (-not $env:RUNNER_TEMP) { $try = Join-Path ([IO.Path]::GetTempPath()) "crane-zip-smoke" }
if (Test-Path $try) { Remove-Item -Recurse -Force $try }
Expand-Archive -Path $zip -DestinationPath $try
$exe = Join-Path $try "Crane/Crane.exe"
$home_ = Join-Path $try "home"
New-Item -ItemType Directory -Force -Path $home_ | Out-Null
$report = Join-Path $try "smoke.json"
$psi = New-Object System.Diagnostics.ProcessStartInfo $exe
$psi.UseShellExecute = $false
$psi.Environment["CRANE_HOME"] = $home_
$psi.Environment["CRANE_USER_HOME"] = Join-Path $home_ "user-home"
$psi.Environment["CRANE_DESKTOP_PREFS_DIR"] = Join-Path $home_ "prefs"
$psi.Environment["CRANE_NATIVE_BENCH"] = "smoke"
$psi.Environment["CRANE_BENCH_OUT"] = $report
$psi.Environment.Remove("CRANE_CORE_DIR") | Out-Null   # 必须用 zip 里自带的 core\
$sw = [Diagnostics.Stopwatch]::StartNew()
$p = [Diagnostics.Process]::Start($psi)
if (-not $p.WaitForExit(120000)) { $p.Kill($true); throw "zip 冒烟：120 秒没退出" }
$ms = $sw.ElapsedMilliseconds
if (-not (Test-Path $report)) {
  $log = Join-Path $home_ "state/desktop-app.log"
  if (Test-Path $log) { Write-Host "--- desktop-app.log"; Get-Content $log -Tail 40 }
  Show-CrashDiagnostics (Join-Path $try "Crane")
  throw "zip 冒烟：没有写出 $report（exit $($p.ExitCode)）"
}
$r = Get-Content $report -Raw | ConvertFrom-Json
if ($r.exitCode -ne 0) { Get-Content $report; throw "zip 冒烟失败：$($r.error) $($r.errorMessage)" }
$corePid = $r.corePid
Start-Sleep -Milliseconds 500
$coreLeft = $false
if ($corePid) { $coreLeft = [bool](Get-Process -Id $corePid -ErrorAction SilentlyContinue) }
if ($coreLeft) { throw "zip 冒烟：App 退出后 Core（pid $corePid）还在" }
if (Test-Path (Join-Path $home_ "state/desktop.json")) { throw "zip 冒烟：desktop.json 没删" }
@{ zip = (Split-Path -Leaf $zip); zipBytes = $zipBytes; unpackedBytes = (Get-DirBytes $stage); smokeMs = $ms; smokeFirstFrameMs = $r.firstFrameMs; smokeCoreReadyMs = $r.coreReadyMs } | ConvertTo-Json | Set-Content (Join-Path $Out "package.json") -Encoding utf8
Add-Summary "### 原生 App 打包`n`n| 项 | 值 |`n|---|---:|`n| zip | $(Split-Path -Leaf $zip) |`n| zip 字节 | $zipBytes |`n| 解压后字节 | $(Get-DirBytes $stage) |`n| 解压冒烟（启动 → 握手 → 列表 → 退出） | $ms ms，Core 已退出 |`n"
