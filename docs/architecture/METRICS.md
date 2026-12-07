# 收敛指标（spec §七 R9）

生成：`node scripts/arch-metrics.mjs`（静态，<1 s）；`--deep` 追加 madge / knip / dependency-cruiser（R1a 起为精确版本 devDependencies：`madge 8.0.0`、`knip 5.88.1`、`dependency-cruiser 18.9.0`，不再经 npx 联网，约 25 s）；`--logs <门禁日志目录>` 追加测试数量；`--json` 输出 JSON。

门禁（R1a，ADR-0004）：`npm run arch` = `node scripts/arch-metrics.mjs --check`，`npm run lint` 末尾调用它。棘轮数据 `scripts/arch-baseline.json`：
- 逐文件 max-lines（基线登记 58 个 >400 行文件的当前值；未登记文件上限 400）；逐文件裸色（CSS 除 tokens.css / TS·TSX）与魔法圆角（CSS / TSX）；CRLF 恒为 0；未使用 keyframes 名单（12）；madge 环（src 10 / ui 0，规范化环列表 + madge 无法解析项）；knip 含测试口径 1/189/201（逐项名单按集合比较）；依赖方向 known-violations V1–V7（`.dependency-cruiser.cjs`，ADR-0001）。
- 超出基线 → rc=1，逐条打印“指标 文件: 当前 > 上限”；工具失败（未安装、运行失败、输出无法解析、基线无法读取）→ rc=2，stderr 写明原因。
- `npm run arch:update`（`--update-baseline`）只允许下调；任何一项调高 → rc=1，除非加 `--allow-raise --reason="<理由>"`（缺理由 rc=2）；调高记入基线 `raised` 数组，Verifier 合并前检查基线 diff 中的上调（ADR-0004）。`--check --only=…` 部分检查通过时 rc=3（不是门禁结果）。
- 冻结资产像素：`npm run test:frozen`（ADR-0003，单独的第七项门禁，需要 Chromium）。

## 基线（r-base = `cc4f1ce`，R0 测量于 2026-11-29）

| 指标 | 定义 | r-base | 目标方向 |
| --- | --- | --- | --- |
| 最大文件行数 src/ | `src/**/*.{ts,js,mjs}` | **3256**（src/server.ts） | ↓ |
| 最大文件行数 ui/src | 非测试 TS/TSX，排除 `generated/` | **2115**（components/QuotaConsoleModal.tsx） | ↓，组件 ≤400 |
| 最大文件行数 ui CSS | `ui/src/**/*.css` | 2688（styles/tokens.css） | ↓ |
| >400 行文件数 | src / ui TS·TSX / ui CSS / desktop（`desktop/**/*.{mjs,cjs,js,ts,cs}`，不含锁文件） | **29 / 21 / 5 / 3**（合计 58） | ↓ |
| 循环依赖 | madge@8.0.0 `--circular`；src / ui/src 自身 | **10 / 0**（ui 报告的 9 条全部位于 ../../src，见 MAP §2.4） | ↓，gateway/net/platform/providers/channels 之间保持 0 |
| knip 死文件 / 死导出 / 死类型导出（含测试入口） | knip@5.88.1，测试计为使用方 | **1 / 189 / 201** | ↓ |
| knip `--production` | 只认生产入口 | **1 / 436 / 223** | ↓ |
| 裸十六进制色值 | CSS（tokens.css 以外）/ TS·TSX（非测试、非 generated） | **267 / 93**（合计 360） | ↓ 至仅冻结资产豁免 |
| 魔法圆角 | CSS 字面量 / TSX `rounded-[Npx]`·`borderRadius` | **1 / 6** | 0（冻结豁免除外） |
| 轮次样式总行数 | tokens/system/r176/r177/r177-bot-net/r178/r179/modes/workspace | **6019** | 轮次文件清空或删除 |
| 死 CSS 类（估计） | 见 DEVIATIONS §3 | 51 死 + 18 仅测试 / 655（10.5%） | 0 |
| 未使用 @keyframes | 无 CSS `animation`/`animation-name` 或 TS 内联 animation 引用 | 12 | 0 |
| CRLF 文件数 | tracked 文本文件含 `\r` | **0** | 保持 0 |
| 重复实现条目 | DUPLICATES.md `D-nn` 行数 | **33**（R0 初版 30；复审补 D-31 media-query、D-32 头像叠放、D-33 UA 字符串） | ↓ |
| test:core | node:test | **960 = 956 通过 / 0 失败 / 4 跳过** | 只增不减 |
| test:ui | vitest | **75 个文件；562 = 561 通过 + 1 跳过** | 只增不减 |

门禁基线（来自 `/workspace/crane/logs/R0/summary.txt`，串行，`NODE_OPTIONS=--max-old-space-size=1024`）：build:ui rc=0（6 s）、typecheck rc=0（13 s）、lint rc=0（13 s）、ui-typecheck rc=0（13 s）、test:core rc=0（75 s）、test:ui rc=0（240 s）。

## 每轮记录（Verifier 填写）

| 轮次 | 提交 | 最大行 src/ui | >400 合计 | 环 src/ui | knip 文件/导出/类型 | 裸色 css/ts | 魔法圆角 | 轮次样式行 | 重复条目 | core | ui |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R0 | r-base `cc4f1ce` | 3256 / 2115 | 58 | 10 / 0 | 1 / 189 / 201 | 267 / 93 | 1 / 6 | 6019 | 33 | 960 (956/0/4) | 75f · 561+1 |
| R1d | r1d `abb6b88`（代码；起点 r1a-pass `b82482d`） | 3233 / 2109 | 57 → 54（29/17/5/3） | 10 / 0 | 含测试 0/187/201 → **0/144/192**；production 0/436/223 → **0/351/214** | 267 / 89 → 84 | 1 / 6 | 6019 → 6018 | 33（其中 D-12 ✅、D-16 ◐，未完全关闭 32）¹ | 977 (973/0/4) | 76f · 574+1 |
| R1c（Builder 实测，`npm run arch`） | r1c `5589496`（未合并 integration） | 3233 / 2109 | 56（29/20/4/3） | 10 / 0 | 0 / 187 / 201 | 210 / 89 | 0 / 0（`.crane-brand-raster` 冻结豁免） | 5514 | 33 | 978 (974/0/4) | 75f · 562+1 |
| R1c 修复（Builder 实测，`node scripts/arch-metrics.mjs`） | r1c `5da7cab`（已合并 integration `07f4c78`） | 3233 / 2109 | 53（29/17/4/3） | 10 / 0 | 0 / 144 / 192 | 210 / 84 | 0 / 0（`.crane-brand-raster` 冻结豁免）；`var(--cr-r-` 4（BrandIcons 3 + 别名 1，arch 固定名单） | 5466 | 33 | 984 (980/0/4) | 76f · 575+1 |
| R1f（Builder 实测，`npm run arch`） | r1f `5b8544f`（起点 r1c-pass `012364e`；未合并） | 3233 / 2080 | 53（29/17/4/3） | 10 / 0 | 0 / 144 / 192 | 209 / 84 | 0 / 0 | 5404 | 33（D-11 ◐） | 984 (980/0/4) | 77f · 590+1（新增 `r1-15a-button` 15 例） |
| R1g（Builder 实测，`node scripts/arch-metrics.mjs` / `npm run arch`） | r1g `dc8259e`（起点 r1c-pass `012364e`） | 3233 / 2109 | 53（29/17/4/3） | 10 / 0 | 0 / 143 / 192 | 210 / 84 | 0 / 0 | 5466 → 5425 | 33（D-17 ✅） | 984 (980/0/4) | 77f · 579+1 |
| R1h（Builder 实测，`node scripts/arch-metrics.mjs` / `npm run arch`） | r1h `49fa87f` + 基线提交（起点 r1f-pass `bc9b266`，已合并 integration `412ba09`） | 3233 / 2080 | 53（29/17/4/3） | 10 / 0 | 0 / 143 / 192 | 209 / 84 | 0 / 0 | 5363 | 33（D-11 ◐） | 985 (981/0/4) | 79f · 603+1（新增 `r1-15b-button` 8 例）⁴ |
| R1i（Builder 实测，`node scripts/arch-metrics.mjs` / `npm run arch`） | r1i `fd738b0`（起点 r1g-pass `412ba09`；未合并） | 3233 / 2080 | 53（29/17/4/3） | 10 / 0 | 0 / 143 / 192 | 209 → 205 / 84 | 0 / 0 | 5363 → 5305 | 33（D-13 ◐） | 984 (980/0/4) | 80f · 613+1（新增 `r1-24-attention` 11、`r1-26-primitives` 7）⁵ |
| R8a（Builder 实测，`node scripts/arch-metrics.mjs --deep` / `npm run arch`） | r8a `64a860b`（起点 `47b8b7a` = R8-10 WIP + integration `feddd64`；未合并） | 3249 → 3251 / 2086 | 53（29/17/4/3） | **10 → 1** / 0 | 0 / 143 / 191 → **0 / 141 / 184**；production 0/358/215 → 0/358/209 | 205 / 84 | 0 / 0 | 5295 | 33（D-27 ◐、D-33 ✅） | 1105 (1101/0/4) | 88f · 679+1 |

¹ 重复条目为 R1d 修复轮 `node scripts/arch-metrics.mjs` 实测（表行数口径，与 R0 相同）。production 死导出实测 351（PROGRESS 中 352 为 `abb6b88` 之前的值，`splitBotAvatarSpec` 改为模块私有后 −1）。core/ui 测试数取自 R1d 最终门禁 `/workspace/crane/logs/R1d-final/summary.txt`。

² R1f：门禁由 Orchestrator 另跑，测试数待其 summary 填入。依赖方向违规 6（均已登记；R1c 记录为 7）。CSS 裸色 210→209 为 r177 `.crane-danger` 的 `#fff` 改用 `--cr-on-danger`；轮次样式行 5466→5404 为 tokens.css 删除从未生效的分层按钮规则（tokens.css 2514→2452 行）。

³ R1g：依赖方向违规（dependency-cruiser known-violations）6 → **0**；未使用 @keyframes 10 → **0**；轮次样式行 5466（r1c-pass 实测）→ 5425（r176.css −41）。

⁴ R1h：test:ui 79 文件 = `ui/src` 63 + `test/vitest` 16（vitest 实际运行文件数）。棘轮上调 4 项（modes/agent 4 个文件各 +1 行 import，`raised` 第 3 条），同时 AgentWorkbench 976→970。依赖方向违规 0，新增规则 `ui-primitives-no-components`。日志 `/workspace/crane/logs/R1h-final/`。

⁵ R1i：base 列为 r1g-pass `412ba09` 同脚本实测（导出副本 `git init` 后运行）。CSS 裸色 209 → 205（modes.css 63→60、r177 82→81）；轮次样式行 5363 → 5305（modes −25、r176 −10、r177 −2、r178 −7、r179 −8、tokens −5、workspace −1）；ui CSS 最大行 tokens.css 2452 → 2447。门禁：`/workspace/crane/logs/R1i-final/summary.txt`。

⁶ R8a：依赖方向违规 0 → **22** 是 R8-02 新增 src 分层规则（`src-layer-l0..l3-no-upward`）落地时测出的既有向上依赖，全部登记 `knownViolations`（只减不增，清理 R8-15），ui 与原 src 无环规则仍 0。src 最大行 +2 为 R8-01 engine.ts 改从叶子类型引入（raised）；本轮 raised +4 条（R8-01 engine/accounts、R8-06 server、R8-13 六个文件各 +1 行 import、R8-02 登记 22 条）。“前”列为 `47b8b7a` 用同一脚本重测：`/workspace/crane/logs/R8a/arch-deep-before.txt` 记的轮次样式 5297、production 导出 354 取自合并 integration 之前，重测为 5295、358；本轮未改 ui/，两项不变。门禁 `/workspace/crane/logs/R8a/summary.txt`。

## 指标口径说明
- “>400 行” 用 `wc -l` 口径（换行数），与 spec 列出的 6 个文件行数一致。
- 裸色正则排除 `&#…;` 实体与 URL 片段（前一个字符为 `\w & / -` 时不计）。`generated/brand-icons.ts`（323）与服务端 `accentColor`（7）不计入。
- knip 两种口径并列：含测试口径对应“删了会让测试编译失败”的导出；production 口径对应“产品里没用到”的导出（如 `BotMotionAvatar`）。
- 收敛判定（spec §七 R9）：连续两轮上述指标无实质下降、且任务池无高价值项。
