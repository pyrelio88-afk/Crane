#!/usr/bin/env bash
# 在 emulator-runner 里执行（APK 已在前一步构建好）：
#  1) 冷启动 / 首屏 PSS：老版与新版各测 debug 与 benchmark（同一台模拟器、同一次运行）
#  2) 真升级：装老版 APK 用老版 SecureStore 写夹具 → adb install -r 新版 → 新版读出、令牌可用、首次启动零写入
#  3) 对话区性能门槛：黑盒驱动分别驱动老版与新版（benchmark 构建）跑长会话场景（先跑：会话列表里只有灌好的长会话）
#  4) 新版全部 instrumented / Compose UI 测试（含配对协议、迁移、网页 Bot 代理进程槽）
set -euo pipefail
cd "$(dirname "$0")/.."
M=build/metrics; mkdir -p "$M"
adb wait-for-device
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
PORT="$(python3 -c 'import json;print(json.load(open("build/ci-core.json"))["port"])')"
CORE="http://10.0.2.2:${PORT}"
REPO="$(python3 -c 'import json;print(json.load(open("build/ci-core.json"))["repo"])')"
L=build/legacy-apks
NEW_DEBUG=app/build/outputs/apk/debug/app-debug.apk
NEW_TEST=app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
NEW_BENCH=app/build/outputs/apk/benchmark/app-benchmark.apk
DRV=perfdriver/build/outputs/apk/debug/perfdriver-debug.apk
DRV_TEST=perfdriver/build/outputs/apk/androidTest/debug/perfdriver-debug-androidTest.apk
RUNNER=androidx.test.runner.AndroidJUnitRunner
code() { node ci/pair-code.mjs; }
uninstall_all() { adb uninstall ai.crane.android >/dev/null 2>&1 || true; adb uninstall ai.crane.android.test >/dev/null 2>&1 || true; }
instrument() { # <测试包> <参数…>：失败时返回非 0，并打印完整输出
  local out; out=$(adb shell am instrument -w -r "${@:2}" "$1/$RUNNER" 2>&1 | tr -d '\r')
  if echo "$out" | grep -q "^OK (" && ! echo "$out" | grep -q "FAILURES!!!"; then
    echo "$out" | grep -E "INSTRUMENTATION_STATUS: (class|test)=|INSTRUMENTATION_CODE|OK \(" | head -60; return 0
  fi
  echo "$out" | head -200; adb shell pm list instrumentation | tr -d '\r'; return 1
}
profile_compile() { # 模拟商店安装后的状态：装入应用自带的基线配置并按配置编译（老版没有配置，同样跑一遍）
  adb shell am start -W -n ai.crane.android/.MainActivity >/dev/null; sleep 3
  adb shell am broadcast -a androidx.profileinstaller.action.INSTALL_PROFILE -n ai.crane.android/androidx.profileinstaller.ProfileInstallReceiver >/dev/null 2>&1 || true
  sleep 2; adb shell am force-stop ai.crane.android
  adb shell cmd package compile -f -m speed-profile ai.crane.android | tr -d '\r'
}

echo "::group::1) 冷启动 / 首屏 PSS"
for v in legacy-debug new-debug legacy-benchmark new-benchmark; do
  uninstall_all
  case $v in legacy-debug) apk=$L/legacy-debug.apk;; new-debug) apk=$NEW_DEBUG;; legacy-benchmark) apk=$L/legacy-benchmark.apk;; new-benchmark) apk=$NEW_BENCH;; esac
  adb install -r "$apk" >/dev/null
  comp="install-default"
  case $v in *benchmark) profile_compile >/dev/null; comp="speed-profile";; esac
  ci/measure-startup.sh "$M/startup-$v.json" 10 "$v" "$comp"
done
uninstall_all
echo "::endgroup::"

echo "::group::2) 真升级：老版写入 → 覆盖安装新版 → 新版读出"
adb install -r $L/legacy-debug.apk >/dev/null
adb install -r $L/legacy-debug-androidTest.apk >/dev/null
instrument ai.crane.android.test -e class ai.crane.android.LegacyFixtureWriterTest -e craneCore "$CORE" -e cranePairCode "$(code)"
adb shell run-as ai.crane.android ls -la shared_prefs | tr -d '\r'
adb install -r "$NEW_DEBUG" >/dev/null
adb install -r "$NEW_TEST" >/dev/null
if instrument ai.crane.android.test -e class ai.crane.android.UpgradeVerifyTest -e craneUpgrade verify -e craneCore "$CORE"; then
  echo '{"upgrade":"passed"}' > "$M/upgrade.json"
else
  echo '{"upgrade":"failed"}' > "$M/upgrade.json"; UPGRADE_FAILED=1
fi
uninstall_all
echo "::endgroup::"

# 性能先跑：会话列表里只有灌好的长会话（UI 测试会新建很多会话，把它们挤出小屏首屏）
echo "::group::3) 对话区性能门槛（黑盒驱动，benchmark 构建）"
adb install -r "$DRV" >/dev/null; adb install -r "$DRV_TEST" >/dev/null
for t in legacy new; do
  uninstall_all
  if [ $t = legacy ]; then adb install -r $L/legacy-benchmark.apk >/dev/null; A=long-a; B=long-b; TA=A; TB=B; else adb install -r "$NEW_BENCH" >/dev/null; A=long-c; B=long-d; TA=C; TB=D; fi
  profile_compile >/dev/null
  instrument ai.crane.perfdriver.test -e class ai.crane.perfdriver.PerfTest -e target $t -e label $t -e craneCore "$CORE" -e cranePairCode "$(code)" \
    -e sessA $A -e sessB $B -e tagA $TA -e tagB $TB || echo "性能驱动（$t）有失败，见 perf-$t.json notes"
  adb shell run-as ai.crane.perfdriver cat files/perf-$t.json | tr -d '\r' > "$M/perf-$t.json" || true
  python3 -c "import json,sys;json.load(open(sys.argv[1]))" "$M/perf-$t.json" 2>/dev/null || echo "{\"target\":\"$t\",\"notes\":[\"没有结果文件\"]}" > "$M/perf-$t.json"
done
uninstall_all
echo "::endgroup::"
echo "::group::4) 新版 instrumented / Compose UI 测试"
./gradlew --no-daemon connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.craneCore="$CORE" \
  -Pandroid.testInstrumentationRunnerArguments.cranePairCode="$(code)" \
  -Pandroid.testInstrumentationRunnerArguments.craneProxies=1 \
  -Pandroid.testInstrumentationRunnerArguments.craneRepo="$REPO" || TESTS_FAILED=1
uninstall_all
echo "::endgroup::"

python3 ci/perf-summary.py "$M" > "$M/gate.md" || true
cat "$M/gate.md"
[ -z "${UPGRADE_FAILED:-}" ] || { echo "真升级测试失败"; exit 1; }
[ -z "${TESTS_FAILED:-}" ] || { echo "instrumented 测试失败"; exit 1; }
