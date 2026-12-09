#!/usr/bin/env bash
# 在已启动的模拟器上测冷启动与首屏内存，只报实测值（已安装的 ai.crane.android）。
# 用法：ci/measure-startup.sh <输出 JSON> [次数，默认 10] [标签，默认 current] [编译说明]
set -euo pipefail
OUT="${1:?输出路径}"; RUNS="${2:-10}"; LABEL="${3:-current}"; COMPILE="${4:-}"
PKG=ai.crane.android
ACT="$PKG/.MainActivity"
mkdir -p "$(dirname "$OUT")"
times=()
for i in $(seq 1 "$RUNS"); do
  adb shell am force-stop "$PKG"
  sleep 1
  # -S 先杀进程再启动，-W 等首帧画完；TotalTime 是系统记录的「启动 → 首帧」毫秒数
  t=$(adb shell am start -S -W -n "$ACT" | tr -d '\r' | awk -F': ' '/^TotalTime/{print $2}')
  [ -n "$t" ] || { echo "第 $i 次没拿到 TotalTime" >&2; exit 1; }
  times+=("$t")
done
sleep 3
pss=$(adb shell dumpsys meminfo "$PKG" | tr -d '\r' | awk '/TOTAL PSS:/{print $3; exit} /^ *TOTAL /{print $2; exit}')
api=$(adb shell getprop ro.build.version.sdk | tr -d '\r')
python3 - "$OUT" "$LABEL" "$api" "${pss:-0}" "$COMPILE" "${times[@]}" <<'PY'
import json, statistics, sys
out, label, api, pss, compile_, *ts = sys.argv[1:]
ts = [int(t) for t in ts]
warm = ts[1:] if len(ts) > 1 else ts
r = {"label": label, "apiLevel": int(api), "coldStartTotalTimeMs": ts,
     "coldStartMedianMs": statistics.median(warm), "coldStartFirstRunMs": ts[0],
     "firstScreenPssKb": int(pss), "compile": compile_}
json.dump(r, open(out, "w"), ensure_ascii=False, indent=2)
print(json.dumps(r, ensure_ascii=False))
PY
