---
status: accepted
date: 2026-11-29
deciders: Builder（R1a）；R1a 复审后补充调高约束与 Verifier 检查步骤
---

# 0004 arch 门禁接入 `npm run lint`；test:frozen 为单独的第七项

## 背景与问题

spec §五.7：约束“接进 `npm run lint` 或单独的 `npm run arch`，并成为门禁的一部分”。门禁目前由 Verifier 用 `/workspace/crane/gates.sh` 串行跑六项（build:ui、typecheck、lint、ui-typecheck、test:core、test:ui），脚本在仓库外。

## 考虑的方案

1. **`lint` = eslint && `npm run arch`**（选中）：门禁仍是六条命令，`gates.sh` 不需要改，任何人跑 lint 就跑了 arch；lint 时间从约 13 s 增加到约 40 s。
2. **单独 `npm run arch` 作为第七项**：需要改仓库外的 `gates.sh` 与所有派单模板；漏跑风险高。
3. **两者都做**（lint 不含 arch，另加第七项）：同方案 2。

## 决策

选方案 1：`"lint": "eslint … && npm run arch"`，同时保留独立的 `npm run arch`（= `node scripts/arch-metrics.mjs --check`）和 `npm run arch:update`（只降不升）。

- 门禁：六项命令不变，其中 lint 含 arch（arch 的输出在 lint 日志末尾）。
- `npm run test:frozen` 需要 Chromium、约 50 s，作为**单独的第七项**：凡触及冻结资产（❄）或样式/token 的轮次必须跑；Verifier 合并前跑。
- arch 在 `NODE_OPTIONS=--max-old-space-size=1024` 下实测通过（knip 两种口径各约 8–10 s）。

### 棘轮的调高与部分检查（R1a 复审 S1、N1、N3 后补）

- 基线只能经 `npm run arch:update` 下调。确需调高时必须 `node scripts/arch-metrics.mjs --update-baseline --allow-raise --reason="<理由>"`；缺 `--reason` 或理由为空白 → 退出码 2，基线不写。调高的条目、理由与日期追加到 `scripts/arch-baseline.json` 的 `raised` 数组（之后下调也保留），`npm run arch` 每次输出 raised 条数与最近一条。
- **Verifier 合并前必查一步**：`git diff <上一轮 pass 提交>..<head> -- scripts/arch-baseline.json`，其中任何数值上升、名单（maxLines、rawHex、magicRadius、unusedKeyframes、cycles、knip 名单、knownViolations）新增条目、或 `raised` 新增记录，都必须有对应 ADR 或 PROGRESS 中的书面说明，否则不合并。手改基线绕过 `--allow-raise` 的情况也由这一步发现。
- knip 按逐项名单（文件、`文件#导出名`、`文件#类型名`）做集合比较，与环、依赖违规同一口径：总数不变但换了一项也算新增。
- `--check --only=…`（部分检查，诊断用）即使没有超出项也以退出码 3 结束，并注明“部分检查，不是门禁结果”；`npm run arch` 不带 `--only`，不受影响。
- 静态指标只统计 `git ls-files` 中的文件（R1a 复审 N2，保留）：门禁在提交后的 head 上运行，此时所有源码都已被跟踪；只统计已跟踪文件可避免把本地草稿、生成物和未提交的实验算进棘轮，结果与提交一一对应、可复现。

### 后果

- 好处：现有门禁脚本自动覆盖棘轮；arch 失败即 lint 失败。
- 代价：lint 变慢约 30 s；lint 失败时需看日志末尾区分 eslint 与 arch。
- 包体增量：0。
