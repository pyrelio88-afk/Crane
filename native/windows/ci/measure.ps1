# 性能门槛：同一台 runner 上原生版与 Tauri 版对比（bench/run.mjs）。
# 输入：$env:CRANE_CORE_DIR（打包好的 Core，造数据用）、$env:CRANE_NATIVE_DIR（原生版 zip 解开的目录）、$env:CRANE_TAURI_DIR（Tauri 版 crane-desktop.exe + node.exe + core\）。
# run.mjs 在管理员进程里会用 gsudo 把自己降到中完整性级别再跑（WebView2 150+ 在提权进程里不开 CDP）。
. (Join-Path $PSScriptRoot "common.ps1")
if (-not $env:CRANE_TAURI_DIR -or -not (Test-Path (Join-Path $env:CRANE_TAURI_DIR "crane-desktop.exe"))) { throw "CRANE_TAURI_DIR 没有 Tauri 版 crane-desktop.exe" }
$bench = Join-Path $Native "bench"
$deps = Join-Path $bench ".deps"
if (-not (Test-Path (Join-Path $deps "node_modules/playwright-core"))) {
  New-Item -ItemType Directory -Force -Path $deps | Out-Null
  Invoke-Checked "npm i playwright-core" { npm install --prefix $deps --no-audit --no-fund --loglevel=error playwright-core@1.49.1 }
}
# 原生版：CI 里是 native 作业的 zip 解开后的目录（CRANE_NATIVE_DIR）；本机跑时用 package.ps1 的暂存目录
$nativeDir = if ($env:CRANE_NATIVE_DIR) { $env:CRANE_NATIVE_DIR } else { Join-Path $Out "pkg/Crane" }
if (-not (Test-Path (Join-Path $nativeDir "Crane.exe"))) { throw "原生版不在：$nativeDir" }
$events = if ($env:CRANE_BENCH_EVENTS) { $env:CRANE_BENCH_EVENTS } else { "12500" }
$code = 0
& {
  node (Join-Path $bench "run.mjs") --native $nativeDir --tauri $env:CRANE_TAURI_DIR --core $env:CRANE_CORE_DIR --out (Join-Path $Out "metrics.json") --work (Join-Path $Out "bench") --events $events --runs 5
}
$code = $LASTEXITCODE
if ($code -ne 0) { throw "性能门槛未通过或出错（bench/run.mjs exit $code）" }
