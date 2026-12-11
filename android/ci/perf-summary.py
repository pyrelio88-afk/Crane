#!/usr/bin/env python3
"""汇总 Android 实测：冷启动 / 首屏 PSS（老版 vs 新版，debug 与 benchmark），对话区门槛（黑盒驱动）。只报实测值。
门槛口径（同一次运行、同一台模拟器、同一构建类型 benchmark 对比）：新版每项都不差于老版才算通过；老版超时记为老版不达成。"""
import json, os, sys

M = sys.argv[1]
def load(name):
    try:
        return json.load(open(os.path.join(M, name)))
    except Exception:
        return None

st = {v: load(f"startup-{v}.json") for v in ["legacy-debug", "new-debug", "legacy-benchmark", "new-benchmark"]}
pl, pn = load("perf-legacy.json") or {}, load("perf-new.json") or {}
seed = load("seed.json") or {}
up = load("upgrade.json") or {}

lines = ["### Android 实测（GitHub ubuntu runner，API 34 x86_64 模拟器，swiftshader；只作同机对比）", ""]
lines.append(f"长会话：{seed.get('eventsEach', '?')} 个持久事件 × {len(seed.get('sessions', []))} 个会话，全量 JSON {seed.get('fullJsonBytes', {})}")
lines.append(f"真升级（老版写 → 覆盖安装新版 → 新版读出、令牌可用、首次启动零写入）：**{up.get('upgrade', '未运行')}**")
lines.append("")
lines.append("| 构建 | 冷启动中位（后 9 次） | 首次 | 首屏 PSS |")
lines.append("|---|---|---|---|")
for v, r in st.items():
    if r: lines.append(f"| {v}（{r.get('compile','')}） | {r['coldStartMedianMs']} ms | {r['coldStartFirstRunMs']} ms | {r['firstScreenPssKb']} KB |")
lines.append("")

def g(d, *ks):
    for k in ks:
        if not isinstance(d, dict) or k not in d: return None
        d = d[k]
    return d

def ratio(d):
    f = g(d, "streamFrames")
    if not f or f.get("totalFrames", -1) <= 0: return None
    return f["framesOver33ms"] / f["totalFrames"]

rows = [
    ("打开长会话到最新一条可见", g(pl, "openLongSessionMs"), g(pn, "openLongSessionMs"), "ms"),
    ("跳到最早历史", g(pl, "jumpToEarliestMs"), g(pn, "jumpToEarliestMs"), "ms"),
    ("来回切换会话 中位", g(pl, "switchMedianMs"), g(pn, "switchMedianMs"), "ms"),
    ("来回切换会话 最大", g(pl, "switchMaxMs"), g(pn, "switchMaxMs"), "ms"),
    ("流式 600 段 首段出现", g(pl, "streamFirstSegmentMs"), g(pn, "streamFirstSegmentMs"), "ms"),
    ("流式 600 段 全部出现", g(pl, "streamAllSegmentsMs"), g(pn, "streamAllSegmentsMs"), "ms"),
    ("流式期间 >33 ms 帧数", g(pl, "streamFrames", "framesOver33ms"), g(pn, "streamFrames", "framesOver33ms"), "帧"),
    ("流式期间总帧数", g(pl, "streamFrames", "totalFrames"), g(pn, "streamFrames", "totalFrames"), "帧"),
    ("流式期间 P90 帧时间", g(pl, "streamFrames", "p90Ms"), g(pn, "streamFrames", "p90Ms"), "ms"),
    ("流式期间 P99 帧时间", g(pl, "streamFrames", "p99Ms"), g(pn, "streamFrames", "p99Ms"), "ms"),
    ("PSS 配对后", g(pl, "firstScreenPssKbAfterPair"), g(pn, "firstScreenPssKbAfterPair"), "KB"),
    ("PSS 打开长会话后", g(pl, "pssAfterOpenKb"), g(pn, "pssAfterOpenKb"), "KB"),
    ("PSS 流式结束后", g(pl, "pssAfterStreamKb"), g(pn, "pssAfterStreamKb"), "KB"),
]
lines.append("| 对话区场景（benchmark 构建，黑盒驱动） | 老版 Java | 新版 Compose |")
lines.append("|---|---|---|")
fmt = lambda v, u: "—" if v is None else ("超时" if isinstance(v, (int, float)) and v < 0 else f"{v} {u}")
for name, a, b, u in rows: lines.append(f"| {name} | {fmt(a, u)} | {fmt(b, u)} |")
ra, rb = ratio(pl), ratio(pn)
lines.append(f"| 流式期间 >33 ms 帧占比 | {'—' if ra is None else f'{ra:.1%}'} | {'—' if rb is None else f'{rb:.1%}'} |")
lines.append("")

# 门槛判定
checks = []
def better_or_equal(name, a, b):
    if b is None or (isinstance(b, (int, float)) and b < 0): checks.append((name, False, "新版没有数据或超时")); return
    if a is None or (isinstance(a, (int, float)) and a < 0): checks.append((name, True, "老版超时/无数据，新版完成")); return
    checks.append((name, b <= a, f"老版 {a} / 新版 {b}"))
for name, a, b, u in rows[:3] + rows[5:7]:
    better_or_equal(name, a, b)
if ra is not None or rb is not None:
    better_or_equal("流式 >33 ms 帧占比", ra, rb)
lb, nb = st.get("legacy-benchmark"), st.get("new-benchmark")
if lb and nb:
    better_or_equal("冷启动中位（benchmark）", lb["coldStartMedianMs"], nb["coldStartMedianMs"])
    better_or_equal("首屏 PSS（benchmark）", lb["firstScreenPssKb"], nb["firstScreenPssKb"])
better_or_equal("PSS 流式结束后", g(pl, "pssAfterStreamKb"), g(pn, "pssAfterStreamKb"))
def absolute(name, v, limit, scale=1, unit="ms"):
    if v is None or (isinstance(v, (int, float)) and v < 0): checks.append((name, False, "新版没有数据或超时")); return
    checks.append((name, v <= limit, f"新版 {v*scale:.2f}{unit}（线 {limit*scale:g}{unit}）" if scale != 1 else f"新版 {v} {unit}（线 {limit} {unit}）"))
absolute("绝对线：打开长会话 ≤1500 ms", g(pn, "openLongSessionMs"), 1500)
absolute("绝对线：流式 >33 ms 帧 ≤1%", rb, 0.01, 100, "%")
absolute("绝对线：跳到最早 ≤500 ms", g(pn, "jumpToEarliestMs"), 500)
absolute("绝对线：切换会话中位 ≤150 ms", g(pn, "switchMedianMs"), 150)
lines.append("| 门槛项（新版不差于老版 + 绝对线） | 结果 | 依据 |")
lines.append("|---|---|---|")
for name, ok, why in checks: lines.append(f"| {name} | {'通过' if ok else '**未通过**'} | {why} |")
allok = all(ok for _, ok, _ in checks) and bool(checks)
lines.append("")
lines.append(f"**门槛总评：{'通过' if allok else '未通过'}**")
for side, d in (("老版", pl), ("新版", pn)):
    for n in d.get("notes", []) or []: lines.append(f"- {side}：{n}")
print("\n".join(lines))
json.dump({"checks": [{"name": n, "pass": ok, "detail": w} for n, ok, w in checks], "pass": allok}, open(os.path.join(M, "gate.json"), "w"), ensure_ascii=False, indent=2)
