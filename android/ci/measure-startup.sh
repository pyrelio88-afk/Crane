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
mi=$(adb shell dumpsys meminfo "$PKG" | tr -d '\r')
pss=$(echo "$mi" | awk '/TOTAL PSS:/{print $3; exit} /^ *TOTAL /{print $2; exit}')
# App Summary 分项（Java Heap / Native Heap / Code / Stack / Graphics / Private Other / System），供定位内存去处
summary=$(echo "$mi" | awk '/App Summary/{f=1;next} f&&/TOTAL/{exit} f&&/:/{sub(/^ +/,""); split($0,a,":"); gsub(/^ +/,"",a[2]); split(a[2],b," "); printf "%s=%s;", a[1], b[1]}')
api=$(adb shell getprop ro.build.version.sdk | tr -d '\r')
python3 - "$OUT" "$LABEL" "$api" "${pss:-0}" "$COMPILE" "$summary" "${times[@]}" <<'PY'
import json, statistics, sys
out, label, api, pss, compile_, summary, *ts = sys.argv[1:]
ts = [int(t) for t in ts]
warm = ts[1:] if len(ts) > 1 else ts
r = {"label": label, "apiLevel": int(api), "coldStartTotalTimeMs": ts,
     "coldStartMedianMs": statistics.median(warm), "coldStartFirstRunMs": ts[0],
     "firstScreenPssKb": int(pss), "compile": compile_,
     "pssBreakdownKb": {k.strip(): int(v) for k, v in (x.split("=") for x in summary.split(";") if "=" in x) if v.strip().isdigit()}}
json.dump(r, open(out, "w"), ensure_ascii=False, indent=2)
print(json.dumps(r, ensure_ascii=False))
PY
