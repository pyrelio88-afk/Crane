#!/usr/bin/env bash
# 在 emulator-runner 里执行（它会逐行跑 script，复杂逻辑放这里）：
# 1) 现网版本冷启动/内存基线  2) instrumented 测试（含经 10.0.2.2 连 CI Core 的配对协议测试）
set -euo pipefail
cd "$(dirname "$0")/.."
adb wait-for-device
adb shell settings put global window_animation_scale 0
adb shell settings put global transition_animation_scale 0
adb shell settings put global animator_duration_scale 0
./gradlew --no-daemon assembleDebug assembleDebugAndroidTest installDebug
ci/measure-startup.sh build/metrics/startup.json 10 "${METRICS_LABEL:-current}"
CODE="$(node ci/pair-code.mjs)"
PORT="$(python3 -c 'import json;print(json.load(open("build/ci-core.json"))["port"])')"
./gradlew --no-daemon connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.craneCore="http://10.0.2.2:${PORT}" \
  -Pandroid.testInstrumentationRunnerArguments.cranePairCode="${CODE}"
