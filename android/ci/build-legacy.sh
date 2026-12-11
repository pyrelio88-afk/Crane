#!/usr/bin/env bash
# 构建老版（5270903，Java 手搭界面）的 debug / benchmark APK 与带「老版 SecureStore 写夹具」测试的 androidTest APK，
# 供真升级测试与性能对比用。必须和新版在同一个作业里构建：两边用同一个 ~/.android/debug.keystore，覆盖安装才成立。
set -euo pipefail
LEGACY_SHA="${LEGACY_SHA:-5270903}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$HERE/build/legacy-apks"
SRC=/tmp/crane-legacy
rm -rf "$SRC"; mkdir -p "$OUT"
git -C "$HERE/.." worktree add --detach "$SRC" "$LEGACY_SHA" >/dev/null
cp "$HERE/ci/legacy/LegacyFixtureWriterTest.java" "$SRC/android/app/src/androidTest/java/ai/crane/android/"
# 两边签名必须一致：CI 给出同一把 debug keystore（CRANE_CI_DEBUG_KEYSTORE），老版也显式用它
if [ -n "${CRANE_CI_DEBUG_KEYSTORE:-}" ]; then
cat >> "$SRC/android/app/build.gradle" <<GRADLE

android {
    signingConfigs {
        debug {
            storeFile file('${CRANE_CI_DEBUG_KEYSTORE}')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
}
GRADLE
fi
# 老版没有 benchmark 构建类型：补一个与新版同口径的（不可调试、debug 签名），只用于性能对比
cat >> "$SRC/android/app/build.gradle" <<'GRADLE'

android {
    buildTypes {
        benchmark {
            initWith release
            signingConfig signingConfigs.debug
            matchingFallbacks = ['release']
            debuggable false
        }
    }
}
GRADLE
(cd "$SRC/android" && ./gradlew --no-daemon -q assembleDebug assembleDebugAndroidTest assembleBenchmark)
cp "$SRC/android/app/build/outputs/apk/debug/app-debug.apk" "$OUT/legacy-debug.apk"
cp "$SRC/android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk" "$OUT/legacy-debug-androidTest.apk"
cp "$SRC/android/app/build/outputs/apk/benchmark/app-benchmark.apk" "$OUT/legacy-benchmark.apk"
ls -la "$OUT"
# 覆盖安装前先核对签名：老版与新版 debug 包证书摘要必须相同
SIGNER=$(ls -d "${ANDROID_HOME:-$ANDROID_SDK_ROOT}"/build-tools/*/apksigner | sort -V | tail -1)
cert() { "$SIGNER" verify --print-certs "$1" | awk -F': ' '/certificate SHA-256 digest/{print $2; exit}'; }
a=$(cert "$OUT/legacy-debug.apk"); b=$(cert "$HERE/app/build/outputs/apk/debug/app-debug.apk"); c=$(cert "$OUT/legacy-benchmark.apk"); d=$(cert "$HERE/app/build/outputs/apk/benchmark/app-benchmark.apk")
echo "签名证书 SHA-256：老版 debug $a / 新版 debug $b / 老版 benchmark $c / 新版 benchmark $d"
[ -n "$a" ] && [ "$a" = "$b" ] && [ "$a" = "$c" ] && [ "$a" = "$d" ] || { echo "老版与新版签名不一致，覆盖安装不成立"; exit 1; }
