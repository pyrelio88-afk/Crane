---
status: accepted
date: 2026-11-29
deciders: Builder（R1a）；待 R1a Reviewer 复核
---

# 0002 循环依赖用 madge、死代码用 knip（devDependencies，版本锁定）

## 背景与问题

R0 用 `npx -y madge@8.0.0` / `npx -y knip@5.88.1` 测出基线（环 src 10 / ui 0；knip 含测试口径 1/189/201，production 1/436/223）。npx 每次联网拉包、版本靠脚本常量、knip 配置写在临时目录，不能当门禁。R1-03/R1-04 要求入库并作为棘轮。

## 决策驱动

- 与 R0 基线同版本，结果可复现（不得因工具升级让基线漂移）。
- 门禁不联网；工具缺失或失败必须 rc≠0 并写明原因。
- knip 配置入库，一份配置给出两种口径。

## 考虑的方案

1. **madge 8.0.0 + knip 5.88.1 作为精确版本 devDependencies，knip.json 入库**（选中）
   - 代码量：`knip.json` 17 行；`scripts/arch/deep.mjs` 中 madge（API 调用）≈ 25 行、knip（spawn 本地 bin）≈ 25 行。
   - 概念数：2 个工具，各 1 个配置/调用点。
   - 依赖数：2 个直接依赖（增量见下）。
   - 迁移成本：无；实测结果与 R0 完全一致。
2. **继续 npx 拉取**：0 依赖，但门禁需要联网、首跑慢、缓存被清就失败；不满足“门禁不联网”。
3. **用 dependency-cruiser 同时数环、用 `tsc --noUnusedLocals` 代替 knip**：环的计数口径与 R0 的 madge 不同（基线要重测、不可比）；tsc 不报未使用的导出与文件，覆盖不了 knip 的 189/201。

总复杂度：方案 1 最低。

## 决策

- `devDependencies`：`"madge": "8.0.0"`、`"knip": "5.88.1"`（精确版本，`package-lock.json` 锁定）。
- `knip.json`：生产入口带 `!` 后缀，测试入口不带；不加 `--production` 时为“含测试”口径（1/189/201），加 `--production` 时为生产口径（1/436/223）。棘轮只锁含测试口径（R1-04），生产口径在 `--deep` 表格里展示。基线同时记录逐项名单（`fileList`、`exportList`=`文件#导出名`、`typeList`），按集合比较：新增任一未使用文件/导出/类型即失败，即使总数不变（R1a 复审 N1）。
- madge 通过 API（`madge(dir).circular()`）调用，ui 只计完全落在 ui/src 内的环（与 R0 相同）；环以“起点无关”的规范形式记入基线，**环数不得增加，且不得出现基线外的新环**（换一个环也算新增）；madge 无法解析的依赖（当前仅 `ui/src: tailwindcss`）也登记，新增项会让环静默漏检，所以同样棘轮。

### 后果

- 好处：`npm run arch` 不联网、约 25–40 s；与 METRICS 基线逐项一致。
- 代价：开发机 `node_modules` 增大。
- 替换并删除的旧实现：`scripts/arch-metrics.mjs` 中经 `npx -y` 运行 madge/knip 的代码与临时目录 knip 配置（R0）。
- 包体增量：发布包 0 KB（devDependencies 不进 `ui/dist`，也不在 Electron `files`/`extraResources` 与 `desktop/build.mjs` 的 `COPY` 中）。开发机 `node_modules` 增量（按 `package-lock.json` 依赖闭包统计、不含嵌套重复）：madge 独有 100 个包 ≈ 16 382 KB，knip 独有 52 个包 ≈ 14 592 KB，与 dependency-cruiser 共享 15 个包 ≈ 1 434 KB。（单独安装到空目录时 madge ≈ 50 MB、knip ≈ 47 MB，因各自带 typescript 等，仓库已有。）

## 验证

- `node scripts/arch-metrics.mjs --deep`：环 10 / 0；knip 1/189/201、production 1/436/223，与 METRICS.md 一致。
- 人为新增环（`src/bot-accounts.ts` 末尾 `import "./engine.ts"`）→ `循环依赖 src: 11 > 10` 与新增环 `bot-accounts.ts > engine.ts`，rc=1，已撤销。
- 隐藏 `knip.json` → `工具失败 — knip: 缺少 knip.json`，rc=2。
