# 性能门槛：同一台 runner 上原生版与 Tauri 版对比（bench/run.mjs）。
# 输入：$env:CRANE_CORE_DIR（打包好的 Core）、$env:CRANE_TAURI_DIR（Tauri 版 crane-desktop.exe + node.exe + core\）。
# run.mjs 在管理员进程里会用 gsudo 把自己降到中完整性级别再跑（WebView2 150+ 在提权进程里不开 CDP）。
. (Join-Path $PSScriptRoot "common.ps1")
if (-not $env:CRANE_TAURI_DIR -or -not (Test-Path (Join-Path $env:CRANE_TAURI_DIR "crane-desktop.exe"))) { throw "CRANE_TAURI_DIR 没有 Tauri 版 crane-desktop.exe" }
$bench = Join-Path $Native "bench"
$deps = Join-Path $bench ".deps"
if (-not (Test-Path (Join-Path $deps "node_modules/playwright-core"))) {
  New-Item -ItemType Directory -Force -Path $deps | Out-Null
  Invoke-Checked "npm i playwright-core" { npm install --prefix $deps --no-audit --no-fund --loglevel=error playwright-core@1.49.1 }
}
$nativeDir = Join-Path $Out "pkg/Crane"
if (-not (Test-Path (Join-Path $nativeDir "Crane.exe"))) { $nativeDir = Join-Path $Out "app" }
$events = if ($env:CRANE_BENCH_EVENTS) { $env:CRANE_BENCH_EVENTS } else { "12500" }
Invoke-Checked "bench/run.mjs" {
  node (Join-Path $bench "run.mjs") --native $nativeDir --tauri $env:CRANE_TAURI_DIR --core $env:CRANE_CORE_DIR --out (Join-Path $Out "metrics.json") --work (Join-Path $Out "bench") --events $events --runs 5
}
