# 任务池（R0 生成，基线 `r-base` = `cc4f1ce`）

约定
- ID：`R<轮>-<序号>`。**R1 每条控制在一个 Builder 20–30 分钟可提交的量**；标 “闭环组” 的若干条必须在同一轮内全部完成后才能过审（spec §五.6：引入标准实现的同一批迁移完旧调用方并删除旧实现）。
- 风险：L 低 / M 中 / H 高。❄ = 触及冻结资产（spec §二），只允许像素不变的重构，验收必须附冻结资产像素对比（亮/暗，30/56/126 px 头像矩阵，14/20/28 px 品牌图标表）。
- 通用验收（每条都隐含）：六项门禁串行 rc=0；test:core ≥960、test:ui ≥562（75 文件）且不弱化断言；`node scripts/arch-metrics.mjs --deep` 指标不劣化；madge 不新增环。
- 依赖库：每引入一个库都要 ADR（`docs/adr/`），写明替换了什么、体积增量，并在同批删除被替换代码。

---

## R1 设计 token 与 ui 原语层

### 1A 门禁与基线（先做）
状态（R1a，分支 `r1a`）：R1-01～R1-05 已实施；R1a 复审 PASS-WITH-NITS，S1/S2 与 N1、N3–N6、N8、N9 已修（N2 保留并在 ADR-0004 记理由，N7 并入 S2），待新 Reviewer 快速复审修复部分；记录见 PROGRESS.md “R1a 修复记录”，决策见 ADR-0001～0004。
| ID | 范围 | 文件 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- | --- |
| R1-01（R1a 已实施，复审修复完成，待快速复审） | 新增 `npm run arch`：调用 `scripts/arch-metrics.mjs --check`，对 max-lines（按文件棘轮，起点=当前值）、裸色、魔法圆角、CRLF=0、未使用 keyframes 设棘轮，超出即非零退出；棘轮数据存 `scripts/arch-baseline.json` | scripts/arch-metrics.mjs、scripts/arch-baseline.json、package.json | L | — | 在 r-base 上 rc=0；人为加一个裸色 rc≠0；madge/knip 拉包或解析失败时 rc≠0 且 stderr 写明原因（沿用 R0 `--deep` 的失败处理，不得把失败当作 0 或跳过）；接入 Verifier 门禁清单 |
| R1-02（R1a 已实施，复审修复完成，待快速复审） | dependency-cruiser（或 eslint-plugin-boundaries，二选一写 ADR-0001）+ ui 层规则：`lib/`、`store/` 不得 import `components/`、`modes/`、`stream/`；`modes/agent` ↔ `modes/bot` 禁止互引；现存违规按 MAP §3.2 的边表 V1–V7（from 文件 → to 文件）逐条登记为 known-violations；`stream/StreamingMessage.tsx → components/Icons.tsx` 按 A1 写成显式 allow，不计入违规 | ui 依赖规则配置、package.json、docs/adr/0001-* | M | R1-01 | `npm run arch` 含该检查；规则在 r-base 上恰好报出 V1–V7 这 7 条边（逐条与 MAP §3.2 比对，多一条或少一条都不通过）；新增任一反向边 rc≠0 |
| R1-03（R1a 已实施，复审修复完成，待快速复审） | madge 入 devDependency，锁 `8.0.0`（与 R0 基线同版本；ADR-0002 合并记录 knip `5.88.1`）；`arch` 检查循环数 ≤ 基线（src 10、ui 0） | package.json、docs/adr/0002-* | L | R1-01 | 新增环 rc≠0 |
| R1-04（R1a 已实施，复审修复完成，待快速复审） | knip 正式配置（入库）+ 基线（含测试口径 1/189/201）作为棘轮 | knip.json、package.json | L | R1-03 | `arch` 输出与 METRICS 一致 |
| R1-05 ❄（R1a 已实施，复审修复完成，待快速复审） | 冻结资产截图基线测试进仓库可执行脚本（Playwright，产物写仓库外），覆盖头像矩阵与品牌图标表、亮暗 | tests 脚本、package.json（`test:frozen`） | M | — | 在 r-base 上 0 像素差；修改 `CraneBotAvatar` 一个像素会失败 |
| R1-33 ❄（R1e 已实施，待复审） | `npm run test:frozen` 偶发差异（`avatar-shapes` 2x 1760–1823 / 1x 864–927 行）：找根因并只在 harness 侧确定化；不改冻结资产、不放宽为容差 | scripts/frozen/capture.mjs、scripts/frozen/stable.ts、test/frozen-stable.test.ts、ADR-0003 | M | R1-05 | 连续 10 次（≥3 次在并发负载下）全部 20/20；眼睛 cx +1 报差异；基线 JSON 不变（或证明只因 harness 确定化而重采）；见 PROGRESS “R1e” |

### 1B 设计 token（tokens.css 为唯一来源）
| ID | 范围 | 文件 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- | --- |
| R1-06 ✅ R1c | （**已完成** R1c：`@theme static` 为唯一圆角定义；`var(--cr-r-*)` 全部改为 `var(--radius-*)`；冻结 `BrandIcons.tsx` 未改，保留唯一别名 `--cr-r-1: var(--radius-sm)`）圆角 token 单源：把 `system.css:42-46,124` 的 `--cr-r-*` 与对 `--radius-*` 的覆盖并入 `tokens.css`（值不变），全仓 `var(--cr-r-*)` 改为 `var(--radius-*)` | tokens.css、system.css、引用文件 | M | R1-01、R1-05 | `var(--cr-r-` 引用 = 4（冻结 `BrandIcons.tsx` 3 处 + `tokens.css` 别名定义 1 处；R1c 修复起 arch 拒绝其他文件新增引用）；冻结与全屏截图无差 |
| R1-07 ✅ R1c | （**已完成** R1c：system.css 的 token 块原样移到 tokens.css 末尾；删除被 re-point 覆盖的 182 条 @layer 根元素声明；CSS 裸色 267→210。R1c 修复：最后一条 re-point `--code-muted` 也移入 tokens.css，system.css 不再定义任何 token；`@supports light-dark()` 中 31 条从未生效的声明、`--code-muted` 分层副本 6 条、无人引用的 `*-light/*-dark` 源变量 60 个一并删除）颜色 token 单源：`system.css` 的裸色 token 定义（57 个）并入 tokens.css 同名或别名；裸色计数下降 | tokens.css、system.css | M | R1-06 | CSS 裸色 ≤210；截图无差 |
| R1-08 | 补齐 z-index、阴影、动效时长/曲线、间距 token 清单，并把 `modes.css`/`r177.css` 中可直接替换为 token 的裸色替换（每批 ≤60 处）；另（R1c 复审 N-5）：删除轮次文件中约 278 条从未生效的未分层旧 token 定义（modes 80、r176 64、r177 128、r178 6，选择器为 `:root`、`[data-mode-stage=…]` 及暗色变体，全部被 tokens.css 末尾的 `:root:not(#\#)` re-point（特异度 (1,1,0)/(1,2,0)）覆盖；`.crane-terminal-plate`、`.crane-shape-cell` 两条元素级定义除外，需逐条确认），并把断言这类死声明的测试（`design-system-craft.test.tsx:39-47` 的 `--selection-bg-*`/`--caret-color`、`:84-85` 的 `--raise-*`）改为断言生效值，之后删掉 tokens.css 中仅为这些测试保留的 `--accent-*/--selection-bg-*/--raise-*` light/dark 源变量；计算样式 A/B 0 差。另（R1f 复审 N-8）：评估 `--dur-hover`（170ms，R1f 为保值新增）能否并入 `--dur-quick`（180ms），合并属视觉变更，交 Visual QA（tokens.css:66 注释已按时长升序重排）；另（R1g 复审 N-4）：`--dur-avatar-work: 1800ms`（tokens.css）自 R1-14 删除 `crane-avatar-work` 后已无引用，随本任务的动效时长 token 清单删除或收编 | tokens.css、modes.css、r177.css | M | R1-07 | 裸色 CSS ≤120 |
| R1-09 ✅ R1c | （**已完成** R1c：新增 `--radius-bubble: 18px` 保值；审批卡 14px→`--radius-lg`；StreamingMessage 代码块 12px、表格 11px→新增 `--radius-code: 12px`（代码块保值；表格 11→12px 的 1px 变化经 Orchestrator 允许，留 Visual QA）；`.crane-brand-raster` 22.5% 列入 arch 豁免）魔法圆角清零：`BotStage.tsx:1065,1089,1151`、`RoomStage.tsx:654`、`StreamingMessage.tsx:86,122` 改 token；`system.css:425` 列入冻结豁免 | 上述文件 | L | R1-06 | 魔法圆角 TSX=0；聊天气泡截图差异可解释（18→14px 属视觉变更，需 Visual QA 认可或改为新增 token 保值）。聊天气泡不是冻结资产，不需要冻结像素对比 |
| R1-10 ✅ R1c | （**已完成** R1c：51 个死类删除；仅测试引用 18 个中删 10、留 8（理由见 PROGRESS R1c）；删 4 个 keyframes：计划 2 个 + 删死类后失去引用的 `crane-bot-spark`、`crane-bot-idle-alive`）删除 51 个死 CSS 类与 2 个非头像死 keyframes（`crane-drawer-right-in`、`crane-mark-pop`）；“仅测试引用”的 18 个逐个判定（改测试或保留） | styles/*.css | L | R1-05 | 死类=0；全屏截图无差 |

### 1C 死路径清理（D-12，闭环组 A）❄
| ID | 范围 | 文件 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- | --- |
| R1-11 ✅ R1b | 删除零引用的 `components/hebaoMark.ts`（**已完成** R1b：grep 源码/测试/动态 import 均 0 后删除；knip 未使用文件 1→0） | hebaoMark.ts | L | — | knip 未使用文件=0 |
| R1-12 ✅ R1d | （**已完成** R1d `a1340f1`/`abb6b88`：V1 清零 7→6；唯一前缀解析 `lib/bot-appearance.ts` `splitBotAvatarSpec`；三前缀测试 `r1d-avatar-spec.test.ts`；计算结果逐字节等价）把 `BotAppearanceModal`、`eyeColorIsDark`、`cropAvatarFileToDataUrl` 移到 `features/bot-appearance/`；把形状表、`fnv1a` 从 `botFaceMark.ts` 移到 `lib/bot-appearance.ts`（消除 MAP §3.2 V1：`lib/bot-appearance.ts:1` → `components/botFaceMark.ts`）；`resolveBotFaceShape` 内的前缀解析（`botFaceMark.ts:587-592`）与 `parseBotAvatarSpec`（`lib/bot-appearance.ts:133-137`）合并为一个解析器，`crane:/hebao:/botark:` 三种前缀兼容不变 | BotMotionAvatar.tsx、botFaceMark.ts、lib/bot-appearance.ts、BotRosterSidebar.tsx:12、BotStage.tsx:12、CraneBotAvatar.tsx:4 | M | R1-02 | V1 消失（违规 7→6）；仓库内只剩一处 `hebao:` 前缀解析；三种前缀旧数据可读测试；冻结像素无差 |
| R1-13 ✅ R1d | （**已完成** R1d `3e8071a`：三个文件删除；13 个测试文件 85→85 例（运行 97→102），逐文件处置见 PROGRESS R1d；knip production 中相关导出全部消失）删除 Canvas 组件 `BotMotionAvatar` 及 `botMark3d.ts`、`botFaceMark.ts` 的 Canvas 渲染。受影响测试 **13 个文件、85 个用例**，逐文件处置按 DUPLICATES §六：只改 import 的 2 个（`r8-selection-polish`、`r9-polish`）；删名单项的 1 个（`m22-decluttering.test.tsx:17`）；其余 10 个含 Canvas 渲染、Canvas 几何或经 `BotMotionAvatar.tsx` 再导出的 import，需改 import 来源并把 Canvas 专属断言改写为 SVG/数据等价断言（`bot-mode`、`codex-audit-ui`、`r10-avatar`、`r14-bot-mark`、`r15-presence-and-glass`、`r17-bot-face`、`r177-bot-hex-color`、`r8-appearance-hex`，以及删除 `botMark3d.ts` 后会编译失败的 `r177-bot-eye-safe-region.test.ts:26-27`（4 例）与 `r18-avatar-plump-anchor.test.ts:23-24`（8 例）） | 上述源文件 + 13 个测试文件 | M | R1-12 | production knip 中 BotMotionAvatar 相关 24 个导出消失；13 个文件用例合计仍 ≥85，PR 描述逐文件写 “前/后用例数 + 处置”；test:ui ≥562；`grep -rn "botMark3d\|BotMotionAvatar" ui/src` 只剩迁移说明注释或 0 |
| R1-14 ✅ R1g | （**已完成** R1g，见 PROGRESS “R1g”：`idleEngine.ts` 新增导出 `BODY_MOTION`，原地替换同值字面量、运算顺序不变，新旧引擎 DOM 写入逐字节一致；包络 = 呼吸 × 思考摆动；talk/眨眼挤压未纳入，见 PROGRESS 延后项）av1/r18 测试改从 `avatar/idleEngine.ts` 导出的振幅常量计算包络（只读导出，不改数值），然后删除 `r176.css:84-125` 中 10 个未用头像 keyframes（wing-flap/idle-trim 仅保留类名钩子） | av1-avatar-containment.test.ts:13-26、r18-avatar-svg-edge.test.ts:51,82-86、idleEngine.ts（仅加导出）、r176.css | M | R1-05 | 未使用 keyframes=0；头像矩阵像素无差 |
| R1-33 | `test:frozen` 偶发差异：`avatar-shapes--{light,dark}--{1x,2x}` 同一行段（2x 行 1760–1823 / 1x 行 864–927）在未改动的 r1a-pass 上 3 次中 1 次不一致，R1d 分支 3 次中 2 次不一致（同位置）；查明是哪一个形状/尺寸（疑似位图解码或首帧时序），让采集等待到确定状态；不改基线与冻结资产 | scripts/frozen/capture.mjs、tools/frozen/capture.mjs | M | R1-05 | 连续 10 次 20/20 0 差 |
| R1-34 | （R1c 修复：带代码块与表格的 Code 记录场景 `code-transcript` 已由本任务的 harness 工作加入 tools/screens（`fixup-home.mjs` 写合成记录），R1c 修复用它补了表格 11→12px 的截图证据 `/workspace/crane/shots/R1c-fix/`；请随本任务一起定稿并纳入全集）全屏截图 harness 去掉两个噪声源（R1d 复审 N11 / VQA nit 2）：① 采集前冻结待机动画——给截图页面进入 `still` 模式或固定引擎时钟（共享调度器暂停在确定帧，眨眼/视线/扫视不随墙钟走），只在 harness 侧注入，不改冻结组件；② `newBotAppearance()` 在截图环境用固定种子（harness 侧 stub `Math.random`/种子注入，不改生产默认的随机行为）。目标：固定外观场景（home、sidebar-drawer、bot-native、bot-webview、bot-appearance-modal）与 add-bot-* 新建外观场景在同代码重拍时 0 像素差，冻结资产相关的全屏对比可以直接判“零差”而不是“可以解释” | 截图采集脚本（`/workspace/crane` 下 R1d 使用的全屏 harness）、必要时 `ui/src/test-setup` 以外的 harness 注入文件 | M | R1-33 | 同一提交连拍 3 次，26 张全部 0 差；DIFF.md 不再需要“噪声对照”段 |
| R1-35 | R1d 复审中涉及生产代码的 nit（像素中性，按需并入相邻任务）：① N6 导出配饰拟合常量（`CraneBotAvatar.tsx:556` 的 `0.86`），让 `r18-avatar-plump-anchor.test.ts` 不再硬编码——冻结文件，只允许加导出、不改值；② N8 `tokens.css:18` 两个 `--crane-swatch-check-*` 声明拆成独立行（行数棘轮需同步），并让 `r178.css:142` `.crane-swatch[data-light]` 的 `#1d1d1f` 与 `--crane-swatch-check-on-light`（`#17181c`）收敛为同一 token——值不同，统一属视觉变更，交 Visual QA（并入 R1-07/R1-08）；③ N9 `CraneBotAvatar.tsx:2,4` 同一模块两次 import 合并（冻结文件允许 import 整理时；**R1g 已完成**，随 R1-27 新增 store import 一并整理）；④ N10 `BotRosterSidebar.tsx:22-24` 超长 `import type` 行在拆分该文件时恢复多行（②的拆行与④已在 R1c 修复中完成：tokens.css 每行一个 token，`import type` 恢复每行一个，行数上限经 `--allow-raise` 1838→1846，理由见 `arch-baseline.json` raised；②的 `#1d1d1f`/`#17181c` 收敛仍待办）；⑤（R1g 复审 N-2）`lib/avatar-theme.ts` 现只剩 7 行的 `parseSealSpec`，文件名名不副实——并入 `lib/bot-appearance.ts` 或改名会改动冻结文件 `BrandIcons.tsx:4` 的 import，待冻结文件允许 import 整理时一并处理；⑥（R1h 复审，arch-baseline `--allow-raise` 接受时附带的条件）R1-15b 迁移 import 让 4 个文件的 max-lines 各 +1：`AgentModeWorkspace.tsx` 652、`CodeChrome.tsx` 685、`ProjectSidebar.tsx` 710、`UnifiedComposer.tsx` 498（见 `arch-baseline.json` raised 第 3 条）。拆分这些文件时，必须把这 4 项额度降回（低于 R1-15b 前的值，或至少回到原值）。后续轮次不能再拿「迁移 import」当理由上调同一批文件 | CraneBotAvatar.tsx、tokens.css、r178.css、BotRosterSidebar.tsx | L | R1-05 | 冻结资产像素 0 差；①③④ 全屏截图 0 差；② 经 Visual QA |

### 1D ui 原语（`ui/src/components/ui/`）
每个原语一条，含：组件 + 单测 + a11y（键盘、focus-visible、aria、reduced-motion）+ 迁移全部调用方 + 删除旧实现/旧选择器。迁移量大的拆成 a/b/c，同一字母前缀为闭环组。

| ID | 范围 | 旧实现（迁移来源） | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- | --- |
| R1-15a | `Button`、`IconButton` + 迁移 `components/` 下全部按钮 · **◐ R1f 已实施，复审 PASS-WITH-NITS，修复后待快速复审**（`35c167f`、`d36b555`、`5b8544f`；components/ 旧四类按钮 r1c-pass **109 行 / 111 处 → 0**；方案 ADR-0005；记录见 PROGRESS R1f） | `.crane-primary/secondary/icon-button/danger`（D-11） | M | R1-06 | components/ 内旧类=0 |
| R1-15b ✅ R1h | （**已完成** R1h，见 PROGRESS「R1h」：`modes/agent` 7 个文件 50 个调用点迁到 `Button`/`IconButton`，四类 + `crane-ghost` + `crane-btn-sm` **=0**（`r1-15b-button.test.tsx` 源码扫描守住）；`confirmClassName` 删除；截图 26/26 一致。子项：① ✅ `confirmClassName` 与裸 `<button>` 分支删除。AgentWorkbench 两处「丢弃」确认最初改走默认 `confirmLook`，复审 S-1 判定这会丢失红色，属于本轮造成的回归。R1h 修复后，两处共用 `discardGuard`，显式传 `confirmLook: { variant: "danger", size: "sm" }`（实心红，与删除线程确认一致），`r1-15b-button.test.tsx`「R1h S-1」在真实渲染上断言这个 danger 类。截图见 `shots/R1h/DIFF.md`。默认 `confirmLook` 不生效的根因交 R1-15c，见该行「R1h 复审登记」；② ✅ `loading`：吞掉点击（指针/键盘均为 click）+ `aria-busy` + `aria-disabled`，loading 的 submit 不提交表单（spinner 覆盖全部 variant 未做，ghost 仍无 spinner，归 R1-15c 视觉项）；③ ✅ 默认 IconButton 触发器路径 `ariaLabel` 类型必填；④ ✅ asChild：DEV 下父/子 `onClick`/`ref`/`style` 冲突 `console.warn`，`disabled` 映射为子元素 `aria-disabled`，R1h S-2 起与 loading 一致吞掉点击（preventDefault，不转发 onClick，`<a href>` 不跳转，仍可聚焦），有测试覆盖；⑤ ✅ IconButton 接受非空 `aria-labelledby`；⑥ ✅ depcruise `ui-primitives-no-components`（0 违规）+ `test/arch-gate.test.ts` 夹具用例；⑦ ✅ 测试补齐（asChild onClick 取舍、`isDev()=false` 生产路径无名 IconButton 只 `console.error`；新增 `components/ui/is-dev.ts` 作为可 mock 的接缝）；⑧ ◐ knip 结论（`npx knip --production`）：`RoleCardPicker.tsx` **文件仍被生产使用**（`UnifiedComposer.tsx:10`、`BotStage.tsx:18` import `RoleCardMenuBody`/`useRoleCards`，8 处 Button 中 7 处在 `RoleCardMenuBody` 内），只有导出 `RoleCardPicker`（`:143-173`，1 处 IconButton）无生产 importer（knip production 报 unused export，唯一使用方 `bot-mode.test.tsx:14,666`）。结论：只删 `RoleCardPicker` 组件，不删文件；`bot-mode.test.tsx:665-666` 的内联校验用例改为渲染 `RoleCardMenuBody`（用例数不减）。本轮未删，转 R1-15c；⑨ ☐ 未做（视觉变更）：IconButton 作「图标+文字」仍有 `ExecutionPicker.tsx:111`（modes/agent）与 `RoleCardPicker.tsx:123-124`，转 R1-15c 交 Visual QA）迁移 `modes/agent/` 按钮。R1f 后剩（按处，PCRE 边界 `(?![\w-])`，不含 `__tests__`/CSS）：四类 **49 处**（primary 10 / secondary 15 / icon-button 23 / danger 1）+ `crane-ghost` **1 处** + `crane-btn-sm` **20 处**（随宿主一起迁）。附带（R1f 复审）：① **S-1**：迁完 `AgentWorkbench.tsx:440-492` 后删除 `ConfirmActionButton` 的 `confirmClassName` 属性（及 `InlineFeedback.tsx` 中对应的裸 `<button>` 分支）；② N-1 `loading` 语义：`Button.tsx:46` 只设 `aria-busy`，键盘 Enter/Space 仍可触发、`ghost` 无 spinner（`button.css:151-173`）——第二个 loading 调用方出现前决定：`loading` 时同时 `disabled`（或 `aria-disabled` + 拦截 onClick），spinner 覆盖全部 variant；③ N-2 `InlineFeedback.tsx:213,250` 名称回退到 `confirmLabel`（「确认删除」）：默认 IconButton 路径的 `ariaLabel` 在类型上必填；④ N-3 asChild：DEV 下检测父/子 `onClick`/`ref`/`style` 冲突时警告，asChild 时把 `disabled` 映射为 `aria-disabled`（docstring 已写明取舍）；⑤ N-4 `Button.tsx` IconButton 运行期检查同时接受非空 `aria-labelledby`；⑥ N-5 depcruise 加规则：`components/ui/` 不得 import `components/`（非 ui）的业务组件（当前 0 违规，先加先守）；⑦ N-9 测试补两例：asChild 子元素 onClick 被父 onClick 替换的取舍；生产路径（`import.meta.env.DEV=false`）无名 IconButton 只 `console.error` 不抛；⑧ N-11 `RoleCardPicker.tsx` 生产代码无 importer（只有 `bot-mode.test.tsx:666`），knip 确认后决定删除（连同其 8 处 Button）；⑨ N-12 `IconButton` 被用作「图标+文字」紧凑按钮（`RoleCardPicker.tsx:123-124` 等沿用旧 `crane-icon-button` 的用法）：迁移时改用 `Button size="sm" variant="ghost"`，IconButton 只用于纯图标（视觉变更交 Visual QA） | 同上 | M | R1-15a | modes/agent 旧按钮类（四类 + `crane-ghost` + `crane-btn-sm`）=0；`ConfirmActionButton` 不再有 `confirmClassName` |
| R1-15c | 迁移 `modes/bot/`、`stream/`、`features/` 按钮；删除 7 个 CSS 文件中的旧按钮规则。R1f 后剩（按处，口径同 R1-15b）：四类 `modes/bot` **61 处 / 60 行** + `features/bot-appearance` **2 处**（`BotAppearanceModal.tsx:324,371`）；`crane-ghost` **15 处**（`modes/bot` 14 + **`stream/StreamingMessage.tsx` 1**——stream/ 只有这一处，也是放宽 depcruise 的唯一理由）；`crane-btn-sm` **38 处**（`modes/bot` 37 / 36 行 + `features` 1，随宿主一起迁）；`crane-round-btn` **并入本任务（D-11 范围扩展，Orchestrator 定）**：`modes/bot` **21 处** + `UnifiedShell.tsx:124,153` **2 处**，改 `IconButton`（或新 variant，按 Visual QA）。**S-1**：`ConfirmActionButton` 的 `className` 旧路径删除，或收窄为显式的「文字链接」外观（Button `variant="link"`/`bare`，或 `look="link"`），现调用方 `FlowDownKit.tsx:889`、`PluginStoreModal.tsx:352`、`BotWorkbench.tsx:813,1020,1225` 随之改。R1f 复审 nit：N-6 `button.css` 的 `700ms`、`2s` 换成动效 token（或新增 `--dur-spin`，视觉变更）；N-7 `button.css` 中 `--r7-*` 换成它们在 tokens.css 中实际别名到的 `--cr-*`（有效值不变，像素中性），删 r177 前完成；N-10 `FlowDownKit.tsx:795-800` 主题导入 input `className="hidden"`（display:none，键盘不可达，既有问题）改 `sr-only`，并给 asChild `<label>` 加 `:focus-within` 焦点环（`RoleCardPicker.tsx:124` 同理）；`__tests__` 中 9 处旧类断言（`m22-decluttering.test.tsx:152`、`r17-7-material-icons.test.tsx:28-32`、`r18-f1-sidebar.test.tsx:155`）随删规则同步改。附带（R1f 交接，详见 PROGRESS R1f）：① stream/ 迁移前放宽 depcruise `ui-stream-no-components`，显式允许 `stream/ → components/ui/`；② 修禁用态 IconButton 悬停底色（分层 `:hover` 缺 `:not(:disabled)`，视觉变更）；③ 清理调用点上不生效的工具类；④ 同批删除 r177 `r7-spin` 与 system.css 中指向 `.crane-icon-button` 的上下文选择器（随调用方改指）。**R1h 复审登记**：㉠ 默认确认态红色不生效的根因：`ConfirmActionButton` 默认 `confirmLook` 的 `text-[var(--err)]` 在 `@layer utilities` 中，被未分层的 `.crane-ui-button--secondary { color }` 压住，默认确认按钮和「取消」外观相同。修法二选一：默认值改 `danger`，或在 `button.css` 用同层规则加 `tone="danger"`。波及默认值的 **15 处**（`ComposerApprovalDeck`、`FlowDownKit`、`PluginStoreModal`、`QuotaConsoleModal`、`BotWorkbench`），要全量截图并交 Visual QA；修完后改 `InlineFeedback.tsx` 的 docstring，并把 `r1-15a-button.test.tsx:132,147` 的类名断言改成能反映实际效果的断言。同批处理 **N-3**：取消按钮 `className="text-[var(--fg-2)]"`（`InlineFeedback.tsx:227`）同样不生效。同批处理 **N-7**：删除 `system.css:205` 的过渡双选择器 `:is(.crane-icon-button, .crane-ui-icon-button)`，只留新类。㉡ **N-1** `components/ui/is-dev.ts` 可以改用 `vi.stubEnv("DEV", false)` 来 mock，可删掉这个浅模块，或修正 docstring 里「唯一原因」的说法（depcruise 夹具同步改）。㉢ **N-2** `ExecutionPicker.tsx:111` 的 IconButton 被当成「图标+文字」按钮用，`aria-label` 覆盖了可见文字（label-in-name），改为 `Button size="sm" variant="ghost"`，与 ⑨ 同批交 Visual QA。㉣ 暗色 danger 是白字配 `#ff6b60`，对比度约 2.79:1，低于 AA，属于 `--r7-danger`/`--cr-on-danger` token 问题，波及所有 `variant="danger"`，交 Visual QA | 同上 | M | R1-15b | 全仓旧按钮类（四类 + `crane-ghost` + `crane-btn-sm/-lg` + `crane-round-btn`）=0；`ConfirmActionButton` 不再接受任意 `className` 渲染裸 `<button>`；截图差异经 Visual QA 认可 |
| R1-16 | `Input`、`Textarea`、`Select`、`Checkbox`、`Switch` + 迁移 `.crane-field`、`.crane-select` | tokens.css/r176/r178 中的规则 | M | R1-06 | 旧类=0 |
| R1-17a | `Popover`：合并 `lib/use-popover-dismiss.ts`、`lib/place-popover.ts`、overlay 计数；迁移 11 处 `usePopoverDismiss`（D-05 列表） | D-05/D-06 | M | R1-02 | 两个 lib 文件删除 |
| R1-17b | 迁移手写浮层：`CodeChrome.tsx:69-74,120-125,296-305`、`ExecutionPicker.tsx:121`、`ProjectSidebar.tsx:527`、`UnifiedComposer.tsx:385`；删除 5 个浮层 class 家族中被替代的规则 | D-05/D-06 | M | R1-17a | `document.addEventListener("pointerdown")` 仅存在于原语内 |
| R1-18a | `Menu` + `Submenu`（开/关延时 + 安全三角，取 `CascadingMenu.tsx` 逻辑）；迁移 `UnifiedShell.tsx:107,126,157,195`。`CascadingMenu.tsx` 本条**保留**（`BotRosterSidebar.tsx:1650` 仍在用，归 R1-18b2） | D-03 | M | R1-17a | 键盘/指针/触屏测试；`UnifiedShell.tsx` 不再 import `CascadingMenu`；`CascadingMenu.tsx` 只剩 `BotRosterSidebar.tsx:8,1650` 一个生产调用方 |
| R1-18b1 | 迁移 `CodeChrome.tsx:88,383,418`、`ProjectSidebar.tsx:464` 的手写 `role="menu"` | D-03/D-06 | M | R1-18a | 这两个文件中 `role="menu"` 为 0；键盘测试 |
| R1-18b2 | 迁移 `BotRosterSidebar.tsx:1601`（portal 行菜单）与其中的 `:1650-1706` “移动到分组” 子菜单（`CascadingMenu` → `Submenu`），含 `:407-486` 自定位与键盘；**删除 `CascadingMenu.tsx`**；`rb2-unified-shell.test.tsx:7` 改为从 `ui/Menu` 导入 `DESKTOP_CASCADE_QUERY`/`isInSubmenuTriangle`（用例数不变） | D-03/D-06 | H | R1-18b1 | 全仓 `role="menu"` 只出现在原语内；`CascadingMenu.tsx` 删除；闭环组 R1-18a/b1/b2 同轮完成 |
| R1-19 | `Dialog`：`CraneDialog.tsx` 迁入 `ui/Dialog`，14 处调用改 import；保留 `closedby`、退出动画、`trackOverlay` | D-01① | L | R1-17a | CraneDialog.tsx 删除 |
| R1-20a | `Sheet/Drawer` 原语：吸收 `lib/use-drawer-layer.ts`（`useReversibleDrawer`、`useModalLayerGuard`）；新建 `lib/use-media-query.ts`（`useMediaQuery`、非 hook `matchesQuery`、`usePrefersReducedMotion`）并收敛 D-31 的 5 套 media-query：`TopBar.tsx:7-17`、`BotStage.tsx:53-65`、`app-store.ts:275-276,286-287`、`lib/layout.ts:70-71` 改用它；`use-drawer-layer.ts:53` 的 reduced-motion 判定改用 `usePrefersReducedMotion`（❄ 文件 `CraneBotAvatar.tsx:399,465` 本条不动）；迁移 Code 侧 3 个 `dialogRole` 面板（`AgentWorkbench.tsx:926-928`、`CodeChrome.tsx:328-330`、`ProjectSidebar.tsx:496-498`） | D-01②、D-07、D-31 | H | R1-19 | 仓库内 `window.matchMedia(` 只出现在 `lib/use-media-query.ts`、`lib/appearance.ts`（主题，D-17）与 ❄ `CraneBotAvatar.tsx`；Code 侧窄屏截图通过 |
| R1-20b | 迁移 Bot/Shell 侧 3 个 `dialogRole` 面板（`BotRosterSidebar.tsx:826`、`BotWorkbench.tsx:113`、`UnifiedShell.tsx:139`）；删除 `dialogRole` 参数与 `lib/use-drawer-layer.ts` | D-01②、D-07 | H | R1-20a | `dialogRole` 参数消失；`use-drawer-layer.ts` 删除；8 宽度窄屏截图通过；闭环组 R1-20a/b 同轮完成 |
| R1-21 | `Toast` + `InlineBanner` 定稿；删除组件私有 `msg/note/error` 状态（22 个文件，先做 ≤8 个文件/批，拆 a/b/c） | D-08、D-02 | M | R1-15a | 私有反馈 state=0 |
| R1-22 | `Tabs`（含 segmented 变体）迁移 8 个 tablist | D-09 | M | R1-15a | 5 个 tab class 家族删除 |
| R1-23 | `Tooltip`、`Kbd`（快捷键提示从 R2-01 注册表读取，先接口） | — | L | — | 单测 |
| R1-24 ✅ R1i | （**已完成** R1i，ADR-0006：`lib/attention.ts`（`Attention` 5 值、`ATTENTION_LABEL`、旧值唯一映射 `toAttention`、`sessionAttention`）；`components/ui/StatusDot`、`Badge`；迁移 ProjectSidebar / CodeChrome / BotRosterSidebar / BotWorkbench / InspectorSection；`.crane-thread-dot`、`.crane-sr-idle`、`.crane-thread-pill`、`.crane-isec-count`、`.crane-unread` 全部删除；测试 `r1-24-attention` 11 例）`Badge`、`StatusDot` + `lib/attention.ts` 统一注意力枚举（进行中/需要你/完成未读/出错） | D-13 | M | — | 旧 `data-state` 值映射表 + 测试 |
| R1-25 | `Resizable`：`ResizablePane.tsx` 迁入 `ui/`；5 处挂载暂不动（R2 由 Shell 统一） | D-10 | L | — | 文件移动、截图无差 |
| R1-26 ✅ R1i | （**已完成** R1i，ADR-0006：`Skeleton`、`EmptyState`（头像由调用方经 `media` 传入，BotPoolModal 空状态用毛绒头像）；**ScrollArea 不建**——Deletion Test 不通过，滚动条外观已由 tokens.css 全局规则统一；测试 `r1-26-primitives` 7 例；其余手写空状态与加载/出错状态见 R7-02）`ScrollArea`、`Skeleton`、`EmptyState` | — | L | R1-06 | 单测；EmptyState 用毛绒头像（❄ 只用不改） |
| R1-27 ✅ R1g | （**已完成** R1g：`useResolvedTheme` 删除，读者改读 `store.resolvedTheme`；`lib/appearance.ts` `systemDarkMedia()` 为唯一 matchMedia，`watchSystemTheme()` 为唯一订阅）主题解析单源：`lib/avatar-theme.ts` `useResolvedTheme` 改读 store，删除 `lib/appearance.ts:23` 外的 matchMedia 重复 | D-17 | L | — | 主题切换测试；MAP §3.2 V2 消失 |
| R1-28 ✅ R1g | （**已完成** R1g：`modes/bot/types.ts` 整个文件 `git mv` 为 `lib/types/bot.ts`，不留转发；`deferred-delete` 改为 `DeleteHost` 参数注入；known-violations 6 → 0）修剩余反向依赖：`components/BotMentionMenu.tsx`、`BotPoolModal.tsx`、`modes/agent/*` 对 `modes/bot/types.ts` 的依赖下沉到 `lib/types/bot.ts`；`lib/deferred-delete.ts` 去 store 依赖 | MAP §3.2 V3–V7 | L | R1-02 | 违规基线→0（V1–V7 全部消失，known-violations 列表清空） |
| R1-29 ❄ | `generated/brand-icons.ts` 移出 `ui/src`（audit 改为现场读 assets）；lint 禁止绕过 `Icons.tsx` 直接 import `reicon-react` | D-14、D-15 | L | R1-02 | 品牌图标像素无差 |
| R1-30 | 轮次样式收尾：r176–r179、modes.css、workspace.css 中已被原语替代的选择器全部删除；空文件删除并更新 `main.tsx:6-16` | DEVIATIONS §3 | M | 1D 全部 | 轮次样式行数显著下降并写入 METRICS |

### 1E 硬规则修复（高优先级，可与 1A 并行、最先做）
放在 R1 而不是 R6 的理由：这是现存的硬规则违例（“不得把 Magpie 用作运行时依赖”），不是体验优化；只改服务端和一个设置开关，与 UI 原语无依赖、无冲突，20–30 分钟可完成；推到 R6 等于带着已知违例再过 5 轮审查（每轮清单 A 都要重复标注）。PENDING P-06 已按方案 A 定案，R8-11 取消。

| ID | 范围 | 文件 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- | --- |
| R1-31 ✅ R1b | （**已完成** R1b，见 PROGRESS “R1b”。复审补充：API 响应保留 `binAvailable`/`autoSync` 字段恒为 false；文案写明 `CRANE_MAGPIE_DATA_DIR`/`magpieDir`/`--file` 替代；PR 说明成本计算变化；CSV 调用实际行 `:336-338`）删除 Magpie 定时同步与 CLI 运行时依赖，保留一次性直接导入：① `src/server.ts` 删 `magpieTimer`（`:254`）、`runMagpieSync`（`:259-265`）、`/api/usage/import-magpie` 中启停定时器的分支（`:737-743`）、`stopScheduling` 里的 `clearInterval(magpieTimer)`（`:3168`）、启动时按偏好恢复定时器（`:3240-3244`）；② `src/magpie-usage.ts` 删 `commandSpec`（`:58-61`）、`discoverMagpieDataDir` 中 `spawnSync(magpie data)`（`:71-82`）、`loadMagpieCsvCosts` 的 `spawn(magpie usage --csv all)`（`:174-218`）及其调用（`:333-335`），数据目录发现只保留 `CRANE_MAGPIE_DATA_DIR` 与固定候选目录读 `usage.jsonl`；③ 保留：`POST /api/usage/import-magpie`（`server.ts:733-748`，手动一次性导入）、`POST /api/pool/import-magpie`（`:847` 起）、CLI `crane usage import-magpie`（`src/cli.ts:305-316`）；④ 兼容：同步状态文件里的 `autoSync` 字段保持可读（`magpie-usage.ts:104`），不再生效、API 恒返回 `false`，不删字段不改名；⑤ UI：`QuotaConsoleModal.tsx:2008-2009` 自动同步开关删除或改为说明文字（`:983` 不再发送 `autoSync`） | src/server.ts、src/magpie-usage.ts、ui/src/components/QuotaConsoleModal.tsx、test/magpie-usage.test.ts | M | — | `grep -n "magpieTimer\|runMagpieSync" src/server.ts` 为 0；`grep -n "spawn" src/magpie-usage.ts` 为 0；新增测试：开启旧 `autoSync=true` 状态启动服务后不创建定时器、不启动任何子进程；`test/magpie-usage.test.ts:134-139`（mock bin CSV 增强）与 `:165-170`（autoSync 持久化）改写为文件导入与 “autoSync 被忽略” 的断言，用例数不减；`/api/pool/sync-magpie` 404 测试（`test/objective-auditor.test.ts:84-85`）保持；DEVIATIONS §9.1 与 PENDING P-06 标记已修复 |

### 1F 头像叠放收敛（D-32，像素中性）❄ 只用不改
| ID | 范围 | 文件 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- | --- |
| R1-32 | `CraneAvatarStack`（`CraneBotAvatar.tsx:685-706`）与 `RoomAvatarCluster`（`BotRosterSidebar.tsx:1776`）合并为 `features/avatar/AvatarStack`（外观由调用方传入，`separateSameHue` 参数）：`BotWorkbench.tsx:126` 传 false、`BotRosterSidebar.tsx:1496,1838` 传 true，**保持各处现有像素**；`RoomStage.tsx:604` 的内联同色判定改用同一个 helper；在 D-12 记录 `PersonaAvatar`（`BrandIcons.tsx:89`）为唯一分派入口，本条不改其调用方。`.crane-avatar-stack*`（`r176.css:140-143`）与 `.crane-room-cluster*`（`modes.css:385-392,512-517`、`r176.css:256-257`、`r179.css:190-203`）只在计算样式完全相同时合并 | CraneBotAvatar.tsx（只移出组件，不改其余渲染）、BotRosterSidebar.tsx、BotWorkbench.tsx、RoomStage.tsx、新 features/avatar/AvatarStack.tsx | M | R1-05 | 冻结资产像素对比 0 差；全屏截图中 Bot 工作台头部与侧栏群聊行 0 像素差（亮/暗）；是否所有叠放都启用同色分隔不在本条范围，作为视觉变更另交 Visual QA |

R1 退出：设计系统 lint 上线；全仓按钮、弹窗、菜单、popover、抽屉走新原语，旧实现删除；冻结资产像素不变。

---

## R2 Shell、面板与命令面板
| ID | 范围 | 文件 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- | --- |
| R2-01 | 快捷键单一注册表 `lib/shortcuts.ts`，驱动 `App.tsx:279-322`、`AgentModeWorkspace.tsx:167-182`、`lib/pane-shortcuts.ts`、命令面板（`FlowDownKit.tsx:374-379`）、速查表（`:1053-1062`）、Kbd；**收编侧栏组件自注册的全局 keydown**：`UnifiedShell.tsx:73-84`、`ProjectSidebar.tsx:243-259`、`BotRosterSidebar.tsx:376-386`（Ctrl+Shift+F 三套、Ctrl+N 两套）；Ctrl+U：注册表里为 Code 与 Bot 算力舱各给出一个明确的绑定或一个合并入口，`BotPoolModal.tsx:100`、`QuotaConsoleModal.tsx:1015` 的标题提示从注册表读取 | D-21 | M | R1-23 | 三处文案来源合一；`grep -rn "addEventListener(\"keydown\"" ui/src/components ui/src/modes` 中不再有处理 Mod 组合键的全局监听（输入框内局部 keydown 除外）；每个组合键在注册表里只有一个处理者，测试覆盖 Ctrl+Shift+F、Ctrl+N 在 embedded/非 embedded 下各触发一次；两个算力舱标题不再同时宣传同一个快捷键 |
| R2-02 | Ctrl+B/J/Shift+P/`` ` `` 端到端测试：Playwright `_electron` 真窗口焦点下验证可见效果（非 `window.keydown` 模拟）；无活动线程时 Ctrl+J 给出反馈 | MAP §1.3/§3.6 | M | R2-01 | 4 个快捷键 e2e 通过 |
| R2-03 | 外壳与统一侧栏（依 PENDING P-01 及 2026-11-30 细化；ADR-0007）。分五步：**P0 ✅（R2a）** 列表模型 `features/sidebar/model.ts`（纯函数拼合 Code 会话 / Bot 对话 / 群聊 / 项目）、`sources.ts`（workspace 发布只读快照与行操作）、可选归档字段 `projectId` / `pinned` / `forkedFrom`（`src/filing.ts` 唯一校验器）、depcruise `ui-sidebar-no-modes`；**P1 ✅（R2a）** 外壳挂载新列表：Bot → 项目 → 群聊 → 最近 同一区头 / 同一行，Bot 库折叠在底部，行菜单（重命名 / 置顶 / 移到项目 / 归档）、键盘导航、折叠沿用旧键，头像 / 品牌图标 / 行菜单按需加载（首屏 index 78.8 kB）；**P1 复审修复 ✅（R2a 复审修复轮）** 行菜单补回「延后 1 小时」「删除…」（沿用旧列表确认框，经 `DELETE_SESSION_EVENT`）、Bot 行未读点（`lib/bot-seen`，键 `crane_bot_seen_v1`）、会话筛选（`features/sidebar/filter.ts`，键 `crane_code_session_filter_v1` 与取值不改，原 P2 ③ 提前完成）、「…」再点关闭、roving tabindex 与改名回焦、事件名收进 `lib/nav-slots.ts`、行尾时间 + 状态点（mock ③）、空分区无占位文字（mock ⑧）；**P2（到期 R2b）** ① 新对话选对象（顶部「新对话」主按钮，选 Code agent 或 Bot，取代「+」菜单）；② 拆 Bot 库（Bot 管理移出侧栏：添加 / 文件夹 / 导入进设置或对话框，`BotRosterSidebar` 不再作为侧栏宿主）；③ ~~恢复会话筛选~~（R2a 复审修复轮已完成）；④ Code 行真实 agent 品牌图标（按会话的 role / runtime 解析，`RoleInput.runtime`，合成数据当前全部回落通用图标）；⑤ mock 视觉对齐（`shots/R2a-fix/DIFF.md` 中标「留 R2b」的各条：①新对话主按钮与宽搜索、②区头细体无图标与每区「+」、④Code 行品牌图标底框、⑤Bot 行平台标记取舍、⑥项目文件夹图标、⑩抽屉贴边全高、⑪Bot 库、⑫顶栏模式标题；③行尾时间 + 状态点、⑦群聊 3 头像、⑧空分区已在 R2a 完成；取舍见 PENDING P-11）；**P3** 给已有对话加 Bot 时分叉为群聊：新群聊写 `forkedFrom`（`{ kind, id, botId?, uptoTs? }`），原对话不变；窄应用栏 / 标签页主区 / 状态栏（图例与工作区行，mock 底部）；宽度按对象类型记忆；吸收 5 处 ResizablePane 挂载；**P4（到期 R2d）** 删除旧列表：`ProjectSidebar` 的列表部分与对话框宿主、`nav-slots` portal、`crane-sb-code-extras`（已归档 / 延后并入新列表），`AgentModeWorkspace` 回落到 651 行以下（撤销 R2a 的 +9 与复审修复轮的 +6（`snoozeThread` 提出 +1 净、侧栏 action 一行一个 +5），共 652→667 的 +15 棘轮，回到 652；再连同 R1-35 的 R1-15b import +1 回到 651），`CodeChrome` 回到 685；复审修复轮 S-4 给 `BotStage`（1239→1240）、`BotWorkbench`（1551→1552）各加的 1 行 nav-slots import 随 R3 对话视图拆分回落（最晚 R2d 与 P4 一并复核）；复审 2 S-3 给 `ProjectSidebar`（675→676）加的 1 行 `FilterFields` import 随旧列表删除回落 | UnifiedShell、TopBar、`features/sidebar/`、两个 *ModeWorkspace、`ProjectSidebar`、`BotRosterSidebar`、`lib/nav-slots.ts` | H | P-01、R1-25 | P2–P4 各自：1440/420 × 亮暗截图对照 mock（`shots/R2a/DIFF.md` 差距表逐条关闭）；P4：ui/src 中无旧列表行组件，AgentModeWorkspace ≤651，`raised` 中 R2a 条目对应项回落 |
| R2-03b | R2a 复审 2 遗留 nit（`docs/reviews/R2a-review.md`，本轮未修的项）：**N-5** 「按时间」分组下「项目」区只剩空区头（未筛选时），应隐藏该区或区头注明「按时间」；**N-6** 筛选弹层打开时焦点不进入 dialog、单选项每个都是 Tab 停靠点没有方向键（旧列表原样搬来），并入 R2b Popover 原语；**N-8** harness 未模拟触屏（`hasTouch` / `pointer: coarse` 下「…」常显的布局无截图；筛选弹层展开态已在复审 2 补拍）；**N-9** `BotStage.tsx:415/433` 触发按钮 `aria-disabled`（busy）时再点不再关闭已打开的弹层；**N-11** `filter.ts` `update` 基于调用方自己的 `latest.current` 合并，两个实例同一帧先后更新时后者可能覆盖前者，改为模块级当前值；另：确认「删除」后行消失、原生 dialog 把焦点还给已卸载的行（落到 `<body>`），取消 / Esc 已回到该行（复审 2 S-2），确认删除后的邻行聚焦并入 P2 / P4 | `features/sidebar/`、`modes/bot/BotStage.tsx`、`/workspace/crane/tools/screens/` | L | R2-03 | 各条有测试或截图；N-6 随 R2b Popover 原语 |
| R2b-2 | 浮层 **视觉** 合并（R2b-1 遗留，ADR-0009 后果；DUPLICATES D-06 剩余部分）：行为已统一到 `components/ui/`（Popover / Menu / Dialog / Sheet + 层栈），外观仍是 5 套 class 家族——`crane-pop-menu`（CodeChrome / ProjectSidebar）、`crane-shell-menu`（外壳 + 行菜单）、`crane-composer-popover`（UnifiedComposer / ExecutionPicker）、`crane-sr-popover`（旧 Code 列表）、`crane-bot-menu`（Bot 库）。合并为原语自带的一套外观（tokens：圆角、内边距、项高、分隔、危险项、勾选、kbd），删除其余四套；顺带统一 `--z-dropdown` / `--z-floating` 的使用（锚定菜单 vs fixed 菜单） | `components/ui/overlay.css`、`styles/{system,r176,r177,tokens}.css`、各调用方 className | M（像素变化，需 VQA 逐张对照 R2b-1 after） | R2b-1 | 一套浮层 class；`r2b-overlay-primitives` 断言原语自带外观类；截图对照；**`ui/src/styles/tokens.css` 降回 ≤ 2439**（撤掉 R2b-1 S-2 `--z-toast` 的 +1，对应 `scripts/arch-baseline.json` raised 2026-12-02 一条）；**决定「已归档」上方 +18 CSS px 空白**（R2b-1 快审 Q-1：`code-extras` 宿主 47→65 px 源自 `modes.css:151` 代码树内边距）保留还是收紧，截图对照 |
| R2b-3 | R2b-1 原语未覆盖项：菜单 typeahead（按首字跳项）、RTL 翻转不做（ADR-0009 已登记）；`Submenu` 在窄屏 `onCompactClick` 之外的内联展开动效；Toast / Tabs / Tooltip / Kbd 原语（HANDOFF §七 R2b 其余部分） | `components/ui/` | M | R2b-1 | 各原语单测 + 删除平行实现 |
| R2b-4 | 延后视图行布局（R2b-1 遗留，截图 `/workspace/crane/shots/R2b-1/after/bu03-snoozed--1440--light.png`）：BU-03 修好槽位样式后，延后 / 归档视图的行仍为 4 个隐藏的悬停按钮预留宽度，标题只剩约 57 px 就被截断；应在按钮隐藏时让标题占满，或改成悬停时浮在行上 | `features/sidebar/`、延后视图宿主 | S | R2-03 P4 | 1440 / 420 截图标题不被提前截断；单测断言隐藏按钮不占宽 |
| R2b-5 | 420 宽 Bot 菜单两种变体（R2b-1 遗留）：Bot 库「…」分组菜单与行菜单在 420 抽屉里的位置 / 层级探针脚本报错（`/workspace/crane/logs/R2b-1/browser-checks.txt` 的 `triggerUncaughtException`），本轮没有测；修好探针后核对左缘 = trigger.right − 24、不出视口、在层栈最上层 | `/workspace/crane/audit` 探针、`components/ui/Menu` | S | R2b-1 | 420 亮暗各两张截图 + 探针数值 |
| R2b-6 | 点 Bot 库「…」时侧栏滚动列先跳到 `scrollTop` 50 再跳到底（R2b-1 评审 S-3 重拍时发现；**修复前 feddd64 已存在**，不是 R2b-1 引入）：1440 宽、侧栏未滚到底时点「设计师 的操作」，`.crane-shell-scroll` 先到 50 再到底，菜单落点因此随点击前的滚动位置变化。推测是打开菜单时的聚焦 / `scrollIntoView` 与 Bot 库区展开后的布局变化叠加（未定位）。R2b-1 的截图脚本 `tools/screens/capture-overlays.mjs` 为此在点击前先把滚动列滚到底，两版停在同一位置 | `features/sidebar/`（Bot 库区、`.crane-shell-scroll`）、`components/ui/Menu` 打开时的聚焦 | S | — | 点「…」前后滚动列 `scrollTop` 不变（或只做一次最小 `scrollIntoView`）；单测或 Playwright 探针记录 scrollTop 序列 |
| R2b-7 | R2b-1 快审 Q-3：`ui/src/__tests__/r2b-1-review-fixes.test.tsx:234-243`（N-4）只覆盖设置页路径；App 启动路径 `App.tsx:107` 没有测，「保存不写回 en」只经 store 间接断言。补启动路径用例，或直接对 `lib/appearance.ts` `applySavedLanguage` 做单测 | `ui/src/__tests__/`、`lib/appearance.ts` | L | R2b-1 | 新用例在去掉 `App.tsx` 的 `applySavedLanguage` 调用时失败 |
| R2b-8 | R2b-1 快审 Q-4：`ui/src/components/ui/Popover.tsx:13`（160 字符）、`ui/src/components/ui/Sheet.ts:14`（150 字符）注释行未按约 120 字符折行（格式问题，不算压行） | `components/ui/` | L | R2b-1 | 两行折到 ≤120 字符；arch 行数不超基线 |
| R2b-9 | R2b-1 快审 Q-5：`ui/src/components/InlineFeedback.tsx:57` 对 `[0, null]` 这类数组仍显示「0」（目前无调用方）。改为判断 `toArray` 后每一项都是 `""`/`0`/假值时回落错误文案，或明确不做 | `components/InlineFeedback.tsx` | L | R2b-1 | 单测：children=`[0, null]` 时显示错误文案 |
| R2-04 | 注意力状态接线到侧栏、标签页、命令面板、Dock 角标。R1i 遗留：① `toAttention`（`lib/attention.ts`）目前只有一个生产调用方（`BotWorkbench` 检查器 `task.state`，R1i 复审 S-1），本条把其余服务端/头像/工具调用的旧状态值经它接入，并删除各处剩余的 `data-state` 状态字符串；② Bot 侧栏「有新消息」现用 `needsYou`（琥珀色，保持 R1i 前外观），按 spec 词汇应为 `doneUnread`（完成未读）还是 `needsYou` 需定（R1i 复审 N-6）；③ 已读追踪落地后，已读的“完成”改为 `idle`（R1i 起所有完成项暂映射为 `doneUnread`）；④ R1i 复审 N-7：`Badge` 的 `count` 形态在 `count > max` 时显示并朗读 `99+`，用作 Dock / 标签角标时补可读名称（如 `aria-label="超过 99 条"` 或带实际数字） | R1-24 | M | R2-03 | 同一枚举；`toAttention` 至少有一个生产调用方；「有新消息」语义有测试固定 |
| R2-04a | 状态点收敛（R1i 复审 S-3、N-3；DUPLICATES D-13 ⑥⑦）：账号健康点 `.crane-botpool-dot`（`BotPoolModal.tsx:225`、`BotAccountsSection.tsx:54`，`tokens.css:1655-1657`）与终端进程点 `.crane-terminal-strip-dot`（`AgentWorkbench.tsx:824`，`r179.css:133-135`）改用 `StatusDot`（或给 StatusDot 增加不属于注意力的“健康/进程”变体，需先定词汇），删除旧规则；同批处理 N-3：`status-dot.css` 的 `doneUnread` 未清 `border-color`，绿点外仍有 1px `--line-2` 描边（与旧 `done` 一致），统一为 `transparent` | `components/BotPoolModal.tsx`、`modes/bot/BotAccountsSection.tsx`、`modes/agent/AgentWorkbench.tsx`、`components/ui/status-dot.css`、`styles/tokens.css`、`styles/r179.css` | M（7→6px 及描边为视觉变化） | R2-04 | ui/src 中无 `crane-botpool-dot` / `crane-terminal-strip-dot`；对应屏 1440/420 × 亮暗截图经 Visual QA 接受 |
| R2-05 | 收件箱铃铛（会话完成通知，点击跳转） | 新 feature | M | R2-04 | 测试 + 截图 |
| R2-06 | 命令面板：⌘K 全局、⌘J 最近（需要处理的置顶）、⌘1–6、行内动作、空结果“新建…”、Cmd+/ 速查表 | FlowDownKit.tsx 拆出 `features/palette` | M | R2-01 | FlowDownKit 行数下降 |
| R2-07 | 面板布局按会话/worktree 记忆 | lib/layout.ts | M | R2-03 | 测试 |
| R2-08 | `store.mode` 与“选中对象”双概念收敛（`app-store.ts:102`、`App.tsx:296`）。约束（硬规则：存储键不改名）：布局持久化键 `crane_layout_v1`（`lib/layout.ts:13`）及其按模式的子键 `code`/`bot`（`saveLayout(s.mode, …)` `app-store.ts:277`、`:301-302`）保持原名原结构，收敛后仍按这两个子键读写；`openAccountPool`（`app-store.ts:358`）按 mode 选弹窗的逻辑改由选中对象推导 | store、lib/layout.ts | M | R2-03 | 单一来源；旧 `crane_layout_v1` 数据（含 `code`/`bot` 两份宽度与开合）升级后原样恢复的测试 |

## R3 Code 会话与 Composer
| ID | 范围 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- |
| R3-01 | 拆分 `AgentWorkbench.tsx`（976）：Diff / 终端 / forge 三个 feature | M | R1 | 每文件 ≤400 或棘轮记录 |
| R3-02 | `AgentThreadView`：工具调用折叠卡、连续工具+思考合并、“思考了 N 秒”、回合改动摘要“N 个文件 +x −y”可展开 | M | R3-01 | 全状态截图 |
| R3-03 | 权限卡：允许一次/总是允许（范围）/拒绝/告诉 agent，数字键作答（`ComposerApprovalDeck.tsx`） | M | R1-15 | 键盘测试 |
| R3-04 | Plan 逐段评论；Todo 固定在输入框上方；子 agent 状态带；回退/分叉入口 | M | R3-02 | 截图 |
| R3-05 | `ui/Combobox`（cmdk 类，ADR）统一命令面板、`/`、`@`（D-04，含 `RoomStage.tsx:65`） | M | R1-17 | 三个 listbox 删除 |
| R3-06 | 共享 Composer 外壳（D-22）：药丸（附件/模型/推理/模式）、排队消息（编辑/排序/Cmd+Enter 插队）、上下文环 >50% | H | R3-05 | `UnifiedComposer` ≤400 |
| R3-07 | 新建会话：后台建 worktree、对话框立即关闭、进度行可重试 | M | R1-19 | 测试 |
| R3-08 | 会话列表行：AI 标题、agent 官方图标（❄ 只用）、分支/worktree、+x −y、状态点、相对时间；悬停重命名/归档；分组筛选（`ProjectSidebar.tsx` 709 拆分） | M | R1-24 | 截图 |

## R4 终端与 Diff
| ID | 范围 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- |
| R4-01 | 复现并修复“重开终端/第二终端”：重点 `AgentWorkbench.tsx:259` `!termId` 守卫与 `:941-942` disabled 条件、`ensureTerm` 失败路径（`:251-253`）；先写失败用例 | M | R3-01 | 回归测试（UI + Core） |
| R4-02 | xterm `addon-webgl`/`addon-search`/`addon-web-links`（ADR，写体积） | L | R4-01 | 首屏包体变化记录 |
| R4-03 | 坞内左右/上下分屏、竖向可调高度（复用 `ui/Resizable`） | M | R1-25 | 截图 |
| R4-04 | Chat ↔ TUI 切换（依 PENDING P-03） | H | P-03 | e2e |
| R4-05 | 删除 Electron `pty-host.mjs` 与 `crane-desktop:pty-*` IPC（D-24），测试迁到 Core 版 | L | — | 测试数不减 |
| R4-06 | Diff：文件树（`DiffFileTree.tsx`）、统一/分栏切换、行评论批量回传、按块接受/拒绝；明确 `diff.worker.ts` 边界 | H | R3-01 | 测试 + 截图 |

## R5 Bot 侧栏、聊天、工作台、群聊
| ID | 范围 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- |
| R5-01 | 平台描述单源（D-18）：每平台一个描述（id/名称/URL/transport/能力/tab），服务端下发，删除 `platform-capabilities.ts` 与 `inspector-model.ts` 中重复表及 11 处 `hermes` 硬编码（D-18 ④） | H | — | 新增平台=描述+图标+测试 3 处 |
| R5-02 ❄ | Bot 外观 schema 共享（D-16）：`shared/bot-appearance.ts` 被 `src/bots.ts` 与 `ui/src/lib/bot-appearance.ts` 共用；保留 `avatarAccessory` 与 `hebao:/botark:` 兼容 | M | R1-12 | 旧数据可读测试；像素无差 |
| R5-03 | 拆分 `BotRosterSidebar.tsx`（1845）：列表/行/菜单/分组/归档/新建 | H | R1-18b | ≤400 或棘轮 |
| R5-04 | 拆分 `BotWorkbench.tsx`（1550）：按 tab 拆 feature；⌘I 工作台随平台变化 | H | R5-01 | 同上 |
| R5-05 | 拆分 `BotStage.tsx`（1239）：聊天主栏、原生网页、导入 | H | R3-06 | 同上 |
| R5-06 | 拆分 `RoomStage.tsx`（806）：圆桌/手动 @、轮数上限、停止、共识卡、缺账号可见反馈 | H | R3-05 | e2e |
| R5-07 | 侧栏：置顶、按平台/账号分组、⌘[ ⌘]、未读与投递状态、重命名 | M | R5-03 | 测试 |
| R5-08 | 无模型“去配置”入口；消息发送状态与幂等重试 | M | R5-05 | 测试 |

## R6 账号与额度、网络、设置
| ID | 范围 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- |
| R6-01 | 算力舱账号数端到端复现（合成数据，按 MAP §3.7 六项假设逐一验证），先写失败测试 | M | — | 复现报告 + 失败用例 |
| R6-02 | 修复真实状态转换与刷新链路（不得简单把 pending 计入 summary）；`BotAccountsSection` 与 `BotPoolModal` 共用登录流程 hook | M | R6-01 | `/api/bot-accounts` 与 UI 数一致；取消/失败不计入 |
| R6-03 | `quotaSlice`、`botAccountsSlice` 唯一写入点（D-19/D-20） | M | R6-02 | 写入点各 1 个 |
| R6-04 | 拆分 `QuotaConsoleModal.tsx`（2115） | H | R6-03 | ≤400 或棘轮 |
| R6-05 | 状态栏按服务商显示最紧额度窗口，≥80% 警告；弹出层按紧张度排序、重置倒计时 | M | R2-03、R6-03 | 截图 |
| R6-06 | 账号接入面板：登录窗口、浏览器授权、粘贴 token/cookie/API key、批量导入并列；每账号显示隔离与代理状态 | M | P-04 | 截图 |
| R6-07 | 设置左侧导航：通用/外观/Agents/聊天/账号/网络/通知/快捷键；每 agent 选 Chat/CLI 与默认权限 | M | R1-22 | 截图 |
| R6-08 | 账号隔离与代理隔离契约测试 | M | — | 测试 |
| R6-08a ◐ A9 已修主路径（2026-12-03 Linux 轮）：`providers/sse.ts` 的 `postStream` 对带 `proxyUrl` 的槽位改走 `src/net/proxied-fetch.ts`（零依赖：复用 local-proxy-bridge 的 HTTP CONNECT / SOCKS5 拨号，https 目标在隧道内 TLS），代理不可用即 503 且不直连；openai / anthropic / responses 三个适配器都传 `proxyUrl`。测试 `test/a9-isolation-audit.test.ts`（A9-1/1b/1c：N 个槽位 N 个假代理各收到且只收到自己的隧道，代理宕机上游 0 请求，SOCKS5 带认证）、`test/a9-headless-features.test.ts` A9-H2（角色号池整条链路）。**仍未接线**：插件账号槽位（`runPlugin` 不传代理）、ChatGPT 登录槽位的 token 刷新与模型列表、`POST /api/pool/:id/test` 与模型列表探测（`server.ts` 自己 `makeProvider`/fetch，不带槽位代理）、号池槽位多于代理数时多出的槽位仍直连（`planProxyPoolAssignment` 的 unassigned，需产品决定是否改为 fail-closed）。原记录： | **号池每槽位 `proxyUrl` 疑似从未在出口生效**：`vault.expand` 给 API Key 与插件账号槽位分配 1:1 代理（`AccountConfig.proxyUrl`，`types.ts:107`「Dedicated 1-to-1 proxy URL」），UI/视图也显示已分配；但 RL1 修复轮核实 `proxyUrl` 在 `src/providers/**`、`src/accounts.ts`、`src/net/**` 无任何读取方：`providers/sse.ts` 用全局 `fetch` 不带 dispatcher，插件槽位 `runPlugin(id, handle, req)` 不传代理，`git log -S proxyUrl -- src/providers src/accounts.ts` 为空（从未接线），根包无 `undici` 依赖，Node 22 的 fetch 不读代理环境变量。需端到端核实（合成号池 + 本机假代理计数，断言每个槽位的请求确实经它的代理出口、插件 worker 同样）后修复：模型请求按槽位走各自代理（HTTP/HTTPS/SOCKS5），代理不可用时 fail closed（RL1 N-9 已对「配置了但读不到」fail closed）；不改账号/代理隔离之外的行为，不改写请求头。引入代理库需 ADR | H | R6-08 | 端到端契约测试：N 个槽位 N 个假代理各收到且只收到自己槽位的请求；代理宕机时该槽位 config 失败、不直连 |

## R7 引导、空状态与全尺寸
| ID | 范围 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- |
| R7-01 | 2–3 步引导，可重新打开 | L | R2 | 截图 |
| R7-02 | 所有列表/面板的空、加载骨架、出错状态。R1i 延后项（`RoomStage.tsx` 已在 R1i 复审 S-2 迁移；`tokens.css` 的 `.crane-empty-sub` 死规则已在 S-4 删除）：`BotStage.tsx`（「和 {bot.name} 开始对话」）、`AgentThreadView.tsx`（「想做什么改动？」，含 `text-[16px]` 覆盖）迁到 `EmptyState`；各列表的加载态改用 `Skeleton` | M | R1-26 | 截图 |
| R7-03 | 修复 “添加 Bot” 弹窗选 InstaBox 时的挤压遮挡（R0 实测：1280×800 与 1280×720 下弹窗体**不滚动**，`scrollHeight = clientHeight`；问题是表单行被压缩，`npx instabox@latest sh` 命令芯片 `BotRosterSidebar.tsx:1159` 被下方 InstaBox 网关 URL / 会话标识输入框 `:1161-1163` 挤压并部分遮住，见 `/workspace/crane/shots/R0/screens/index.md:13-14`、`add-bot-instabox-creds--1280x{800,720}--{light,dark}.png`）。修法方向：行不压缩（`flex-shrink:0` / 固定行高），内容超出时弹窗体内部滚动 | M | R5-03 | 1280×800 与 1280×720 × 亮/暗 4 张截图：命令芯片完整可见、不与任何输入框重叠（元素包围盒不相交的探针断言），各表单行高度不小于其内容高度；超出时弹窗体出现内部滚动而不是压缩；≤540 px 底部抽屉下 “承载主机” 选项不被页脚遮挡（index.md:15）；VPS + 凭证在两种高度下保持现状 |
| R7-04 | 8 宽度 × 亮暗完整矩阵 Visual QA | M | 全部 | 逐张通过 |
| R7-05 | 算力控制台「用量账单」页签视觉打磨（R1b VQA nit 5、6）：1280 宽表格最后一行到弹窗底边约 30px，底部内边距与顶部/左右统一；暗色下表头灰字对比度约 4.5:1 临界，提亮一档；420 宽用量表格费用列在横向滚动容器内被截断（既有） | L | R1-08 | `compute-console-usage--{1280x800,420x800}--{light,dark}` 截图：底部留白与其余内边距一致，暗色表头对比度 ≥4.5:1 且目测不偏暗 |

## R8 服务端模块边界
| ID | 范围 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- |
| R8-01 | 消除 `types.ts` 内联 `import()` 反向类型（`types.ts:40-59,91-95,200-225,290`），把相关类型下沉到各自 L0 类型文件；目标环数 10→≤2 | M | R1-03 | madge src 环数下降；**✅ R8a（ADR-0008）**：叶子 `src/types/{memory,session,routing,ego}.ts` + 窄端口 `ToolMemory`/`ToolEgoSpaces`，`safePath` → `tools/workspace-path.ts`，环 10→1 |
| R8-02 | dependency-cruiser 覆盖 `src/`：分层规则（MAP §2.1）+ gateway/net/platform/providers/channels 无环 | M | R8-01 | arch 通过；**✅ R8a**：层定义 `scripts/arch/layers.cjs`，规则 `src-layer-l0..l3-no-upward`、`src-types-leaf-only`、`src-layer-unassigned(-target)`；现存 22 条登记 knownViolations（清理 R8-15） |
| R8-03 | `server.ts`（3256）按资源拆路由模块（bot-accounts、pool、terminals、bots…），保留单一 `json/readBody` | H | R8-07 | HTTP 契约测试不变；R8a 上调待降回：R8-06 让 server.ts +1（3227→3228，`writeJsonAtomic` 改单独一行从 `fs/atomic.ts` 引入） |
| R8-04 | `engine.ts`（3232，出度 57）拆门面 + 子服务 | H | R8-03 | 同上；**R8a 起承接最后一条 src 环 rooms ↔ engine**（`rooms.ts` 的 `import type { Crane }`，type-only）：给 rooms 一个窄端口后消除；同时降回 R8-01 对 engine.ts 的 +2 上调（3249→3251） |
| R8-05 | `AppError` 与单点状态映射（D-29） | M | — | 测试 |
| R8-06 | `src/fs/atomic.ts`（D-27），`writeJsonAtomic` 移出 `auth.ts` | L | — | auth.ts 入度 35→设备相关；**◐ R8a**：`src/fs/atomic.ts` 承接、34 个调用方改指向、`auth.ts` 旧实现删除（剩余见 R8-06b） |
| R8-07 | `src/config.ts` 单一环境变量/路径入口（D-30） | M | — | `process.env` 只在 config 读取 |
| R8-08 | 统一冷却/重试（D-28） | H | R8-05 | 路由测试不变 |
| R8-09 | 桌面与 Core 共享 `redact` 规则与 `decideMountProxy`（D-25/D-26） | L | — | 单份实现 |
| R8-10 | HTTP/SSE 对外契约测试（`/api/*`、`/api/events`、网关） | M | — | test:core 不减；**✅ R8a**：`test/r8-10-api-contract.test.ts` 55 例 + `test/r8-10-sse-gateway-contract.test.ts` 13 例 |
| R8-11 | ~~Magpie 定时同步去留~~ 已取消：P-06 定案，提前为 R1-31 | — | — | — |
| R8-13 | 产品 UA 单一常量（D-33）：从 `package.json` 版本生成 `CRANE_USER_AGENT = "Crane/<version>"`（放 `src/version.ts` 或并入 R8-07 `src/config.ts`），替换全部 13 处：`forge.ts:178,240,299`、`plugins/installer.ts:380,570`、`plugins/registry.ts:696`、`providers/presets.ts:42-45`、`security/net.ts:206`、`tools/zotero.ts:233`、`tools/roles.ts:178`（用途后缀如 `(research check)` 可保留在常量之后）。**只声明真实身份，不得模仿浏览器或第三方客户端，不改写调用方传入的其他请求头**；执行前以 PENDING P-07 的决策为准（若选 B 则改为删除显式 UA） | M | P-07 | `grep -rniE "user-agent\"?\s*:\s*\"Crane/" src` 为 0（只经常量）；单测：常量版本 = `package.json` 版本；各调用点请求头快照测试；**✅ R8a（ADR-0008）**：`src/version.ts`，13 处全部改用；MCP/ACP/external clientInfo 版本同源 |
| R8-06b | D-27 余项：手写 tmp+rename 的 `memory.ts`、`profiles.ts`、`session-recovery-index.ts`、`bot-delivery.ts`、`security/secret-store.ts`、`vault.ts`（多文件事务）、`tls.ts`（多文件）、`tools/zotero.ts`、`tools/guard.ts` 改用 `src/fs/atomic.ts`；按需补“多文件事务”API（先写全部临时文件再依次 rename，失败回滚） | M | R8-06 | 各文件写入语义（权限、fsync、编码）逐一保持；相关测试不减 |
| R8-15 | 清 R8-02 登记的 22 条 src 向上依赖（`arch-baseline.json` knownViolations）：L1→L2 的 `providers/presets.ts`、`runtimes/catalog.ts` 目录/预设类数据与 `accounts.ts` 的 `keyFingerprint`、`routing.ts` 的校验函数下沉到 L0/L1；`role.ts`、`bot-compute.ts` 对 `AccountPool`、`tools/index.ts`、`runtimes/external.ts` 的依赖改由 L3 注入；`usage.ts` 的 `AttemptRecord`、`session.ts` 的 `RouteTrace` 类型移入 `src/types/routing.ts`；L3→L4 的 `engine.ts` → `gateway/server.ts`、`gateway/scheduler.ts` 改由 L4 启动时注入 | M | R8-02 | knownViolations 逐条减少直至 0；测试不减 |
| R8-14 | 拆 `src/accounts.ts`（号池路由/错误分类/状态持久化）、`src/role.ts`（角色加载/归一化/按角色隔离）、`src/plugins/registry.ts`（安装记录/路径解析/市场）；三者都在 1000 行以下，R8-12 名单未覆盖。RL1 为凭证锁定、插件相对路径、标记身份与丢失代理 fail closed 各有上调（见 `arch-baseline.json` raised「RL1」），拆分后降回 r1i 合并时的值（accounts 802、role 895、registry 893）以下 | M | R8-03 | 棘轮降回；相关 test:core 用例数不减；R8a 又有两项上调待一并降回：R8-01 accounts +1（832→833）、R8-13 registry +1（912→913） |
| R8-12 | 拆 `video.ts`、`profiles.ts`、`tools/zotero.ts`、`gateway/server.ts`、`bots.ts`、`vault.ts` 等 >1000 行文件；桌面侧 `desktop/launcher.cs`（868 行，Windows 启动器）按职责拆分（参数/进程启动/错误提示），或在 `arch-baseline.json` 记棘轮不再增长 | M | R8-03 | 棘轮下降；launcher.cs 拆分后 `test/desktop-launcher.test.ts` 用例数不减；R8a 上调待降回：R8-13 让 `tools/zotero.ts`、`provider-instances.ts`、`runtimes/external.ts`、`plugins/installer.ts`、`mcp.ts` 各 +1 行 import（zotero 相对 r8a 起点仍 −1） |

## RL1 真实账号实测暴露的凭证 bug（插队轮，分支 `rl1`）
状态：#1/#2/#3/#6/#7 与「重置本机凭证库」已实施（`2264380`、`4aadb86`）；复审 `docs/reviews/RL1-review.md` PASS-WITH-NITS，S-1…S-6 与 N-1、N-5、N-7、N-9 已在修复轮完成（见 PROGRESS「RL1」）；修复复审 PASS-WITH-NITS 的 R-1 与 R-3/R-5/R-6 已在第二次修复完成（RL1-18、RL1-19），R-2 登记为 RL1-20，待快速核对与 Visual QA；其余 nit 与未做的实测项登记如下。依据：handoff `reports/LIVE-REPORT.md` 第 3 节 bug #1–#8。

| ID | 范围 | 风险 | 依赖 | 验收 |
| --- | --- | --- | --- | --- |
| RL1-01 ✅ | LIVE #1 凭证库解不开时整个 Crane 启动失败 → 锁定的 Key 保留为 `credentialLocked` 槽位（config 失败，不休息不标记），`loadRoles` 按角色隔离，`/api/pool` 显示「需重新登录」；写入仍 fail closed。复审 S-5：Windows DPAPI 拒绝解密按信封字节负缓存（60 s 重试，字节变化/重置即失效，spawn 错误不缓存） | — | — | `rl1-live-recovery` #1 四例；`rl1-fix-secrets` S-5 两例 |
| RL1-02 ✅ | LIVE #2 插件存 Windows 绝对路径 → `installed.json` 新增可选 `installRel`/`entryRel`（CRANE_HOME 相对，复审 N-5 起只允许 `plugins/` 内），fork 前预检报 `plugin_missing` | — | — | `rl1-live-recovery` #2 三例；`rl1-fix-secrets` N-5 |
| RL1-03 ✅ | LIVE #3 凭证缺失被判 model_not_found 并拉黑约 24 h → 401 `credential_missing`/config；用户保存凭证时清标记。复审 S-1：标记记录插件凭证身份（`unsupportedCred`），号池编辑把插件账号换到新 handle 时清除并持久化；S-2：OAuth 自动续期（`updateAccountSecret`）不清合法标记 | — | — | `rl1-live-recovery` #3 两例；`rl1-fix-marks` 四例 |
| RL1-04 | LIVE #4 额度/健康判定失真：`/api/quotas/unified` 的 healthy 应同时满足「凭证 present（`credential` 字段，RL1 已在 `/api/pool` 提供）+ 最近一次探测成功」；插件探测失败生成带 error 的段，不静默丢弃；`supportsQuotaProbe` 的插件没有额度条时给出原因；二进制缺失的平台不得显示 healthy | M | RL1-01 | 合成数据契约测试：凭证缺失/锁定的账号不计 healthy；探测失败有 error 段；`quota-aggregator` 现有用例不减 |
| RL1-05 ◐ | LIVE #5 `/v1/models` 与可调用一致并去重（**RB1 已完成「只列可路由」**：provider-instance 的 `<instance>/<model>` 不再列出，插件模型的 `<provider>/<m>` 与裸名只在有供应商能路由时列出；网关不再 fan-out，未知模型 404 `model_not_found`，见 RB1 / BC-02；**仍待做**：凭证存在/未锁定/插件可加载/unsupported 判定与按 id 去重）：列模型用与路由相同的「可服务」判定（凭证存在、未锁定、插件可加载、未被 unsupported 标记），按 id 去重（provider 与插件 owned_by 重复、裸名重复） | M | RL1-01 | 合成号池：列表里每个 id 调 `/v1/chat/completions` 都不会是 `No enabled provider serves model`；id 唯一 |
| RL1-06 ✅ | LIVE #6 失败账号列表在报错里出现两遍 → `turnErrorText` 只留一份 | — | — | `rl1-live-recovery` #6 |
| RL1-07 ✅ | LIVE #7 keys.json 锁定时 `/v1/*` 500 → 401 `credentials_locked`，`rotateToken` 409。复审 N-7：`gateway.json` 新增可选 `tokenFp`（token 的 sha256），锁定时只有出示本网关 token 的调用方看到锁定原因，其余为普通 401（`src/gateway/token.ts`） | — | — | `rl1-live-recovery` #1 网关例；`rl1-fix-secrets` N-7 |
| RL1-08 | LIVE #8 跨机凭证迁移（P-14 默认⑤：口令保护的导出包）：原 Windows 机器上导出一次（DPAPI 解密 → scrypt + AES-256-GCM 重新加密，复用 `src/bot-workspace-archive.ts` 的现成实现），新机器导入并以本机后端重新加密；覆盖 `CREDENTIAL_STORE_FILES` 全部 10 个库；导出包与口令绝不进日志、审计、截图；导入不覆盖解得开的现有库（冲突逐库确认） | H | RL1-01、P-14 | 合成往返测试；错口令不写任何库；审计只记库名与数量；包内无明文（字节扫描） |
| RL1-09 ✅ | 「重置本机凭证库」：显式两步确认，锁定库原样移到 `secrets/locked-backup-<UTC 时间>/`（不覆盖、固定名单防穿越、审计无明文）。复审 S-6：名单为 `secret-store.ts` 的 `CREDENTIAL_STORE_FILES`（号池 Key、插件账号、Bot 代理、频道、ChatGPT、Hermes、Room MCP、Bot 账号凭证/代理、Bot 运行时凭证），测试扫描 `src/` 防漏登记；N-1：确认常量只在 `src/security/reset-confirmation.ts`；N-9：重置/锁定后读不到的专属代理 fail closed，视图 `proxyCredential` + 界面「需重新填写代理」 | — | — | `rl1-credential-reset` 三例；`rl1-fix-secrets` S-6 两例、N-1、N-9；ui `rl1-credential-reset`、`rl1-fix-proxy-lost` |
| RL1-10 | 复审 N-2：`src/server.ts:822` 的 `views` 超长单行（RL1 又加了 `credential` 字段）在 R8-03 拆 pool 路由时展开，不再往这一行里堆 | L | R8-03 | 拆分后该逻辑多行、`/api/pool` 契约测试不变 |
| RL1-11 | 复审 N-3：三种「容忍锁定地读凭证」写法（`secret-store.tryReadSecrets`、`ProviderVault.readableSecrets`、`PluginHost.readAllSecrets`）收成一个：vault 只保留 draft 分支，PluginHost 区分 locked 与缺失 | L | — | 只剩 `tryReadSecrets` 一处判定；相关测试不减 |
| RL1-12 | 复审 N-4：`Crane.roleLoadErrors` 只写不读——在 `/api/roles`（或 health）返回被跳过的角色与原因（不含路径/明文），界面给出「凭证来自另一台机器，请重新登录或导入」提示（LIVE #1 建议③） | M | RL1-01 | API 契约测试 + ui 测试 |
| RL1-13 | 复审 N-6：旧 `installed.json` 只有 Windows 绝对路径（LIVE 用户手里正是这种）：目录不存在时按 `plugins/imported/<basename>` 重新定位（仍限 `plugins/` 内，basename 过 SAFE 校验） | M | RL1-02 | 合成旧数据：搬家后能找到插件；`..`/盘符/非 plugins 路径仍拒绝 |
| RL1-14 | 复审 N-8：重置时 `refreshPools()` 抛错不应让已完成的搬移与审计返回 500：try/catch 后 200 + `refreshError` | L | — | 测试：refresh 失败时 200、文件已备份、审计已写 |
| RL1-15 | 复审 N-10 + N-7 补充：锁定横幅文案缩成一句（「旧凭证会备份到 secrets/locked-backup-…，之后需重新登录」）；重置后网关 token 会重新生成，成功提示里提醒外部客户端更换 token | L | R7-02 | ui 测试 + Visual QA |
| RL1-16 | 复审 N-11：插件商店、Bot 模式算力舱显示「需重新登录」的地方也给出重置入口或指向 Code 算力舱「API 渠道」页 | M | R6-06 | ui 测试 + 截图 |
| RL1-17 | 复审 H（Visual QA 未出结论）：「需重新登录」「需重新填写代理」胶囊与锁定横幅的亮/暗、1440/420 截图 | L | — | Visual QA 结论 |
| RL1-18 ✅ | 修复复审 R-1：「配置了 1:1 专属代理但本机读不到」的判定收成唯一一处 `src/pool-guard.ts` 的 `slotBlockedReason`，四个入口共用：`AccountPool.run`、网关 `/v1/*`（`src/gateway/candidates.ts` 排序时按 config 失败跳过、记账、不惩罚，全部被拒时 503 + `PROXY_UNAVAILABLE`）、`Crane.testAccounts`（config 行）、`POST /api/pool/:id/test` 插件分支（`src/pool-plugin-test.ts`，读 `vault.view` 账号行的同名可选字段 `proxyUnavailable`）。都不向上游发请求 | — | — | `rl1-fix2-proxy-guard` R-1 三例（网关 / accounts test / pool test，各断言假上游与插件宿主 0 次请求，并有代理可读时的正向对照） |
| RL1-19 ✅ | 修复复审 nit：R-3 测试约束 `src/security/reset-confirmation.ts` 无任何 import/require/re-export（UI 值导入它的前提）；R-5 token 指纹写 `gateway.json` 失败时 try/catch（`gateway/token.ts` `rememberTokenFingerprint`），只读 home 不让鉴权变 500，指纹留在内存、下次写配置时落盘；R-6 `vault.view` 只读一次代理表 | — | — | `rl1-fix2-proxy-guard` R-3、R-5 |
| RL1-20 | 修复复审 R-2：`SlotState.unsupportedCred` 每槽位只有一个值，记录最后一次 model_not_found 时的凭证身份；同一槽位先在 handle A 下标记模型 X、换到 handle B 后又标记 Y，X 也会算在 B 名下。实际换 handle 会经 `reboundPluginAccounts` 清除，属理论情况；改为按模型记身份（`unsupported[model] → cred`）或换身份时只丢旧身份的条目，旧数据兼容 | L | RL1-03 | 合成测试：A 下标 X、B 下标 Y，再换回/换新 handle 时只清对应身份的标记；`rl1-fix-marks` 不减 |
| RL1-21 ✅ | 第二次修复复审 F-1（RB1 完成：网关端口错误体按白名单 `model_not_found`/`proxy_unavailable` 输出 `error.code`，`src/gateway/errors.ts`；`rl1-fix2-proxy-guard` R-1 例与 `rb1-bc01-status` 「RL1-21 unit」断言）：网关 503 的 `code: "proxy_unavailable"` 未进响应体（最外层错误处理只写 message）；按白名单输出 code 并补断言，或删 code 与文档表述 | L | RL1-18 | 测试断言响应体 code |
| RL1-22 | F-2：`slotBlockedReason(slot: object)` 参数类型收窄为只含 `proxyUnavailable?`/`credentialLocked?` 的类型，字段名写错时编译失败 | L | RL1-18 | typecheck |
| RL1-23 | F-3：`vault.ts` 中 expand 的 `pxLost` 与 view 的 `pxState` 抽成同一私有判定 | L | RL1-18 | 现有测试不减 |
| RL1-24 | F-4：`POST /api/pool/:id/test` 的 Key/keyless 分支（`server.ts` 约 1043-1063）也走 `slotBlockedReason`；并入 R6-08a 验收（代理出口接线后不得直连） | M | R6-08a | 假上游 0 次请求测试 |

相关：号池 1:1 代理出口疑似从未生效 → R6-08a（高优先级；接线时四个入口已统一经 `pool-guard.ts`，见 RL1-18）；修复复审 R-4（旧 home 无 `tokenFp` 时对任意 `crg_` token 说明锁定）已接受，见 PROGRESS「数据格式」；RL1 让 `accounts.ts`、`role.ts`、`plugins/registry.ts` 上调的棘轮 → R8-14。

## RB1 / BUG-AUDIT 服务端 bug 热修（插队轮，分支 `rb1`，依据 `/workspace/crane/audit/core/BUG-AUDIT-CORE.md`）
状态：BC-01/02/03/04/10/11/12/13 与追加的安全热修 BC-22/BC-28（审计第二部分）已在 `rb1` 修复并各有回归测试 `test/rb1-*.test.ts`（见 PROGRESS「RB1」），待 Reviewer / Verifier。

| ID | 范围 | 状态 | 测试 |
| --- | --- | --- | --- |
| RB1-22 ✅ | BC-22（high，安全）号池 Key 未注册脱敏：上游 401 回显无前缀 Key 时明文进网关错误响应与 `usage/*.jsonl`。修法：`ProviderVault` 读出/写入凭证库时每个值 `registerPoolSecrets`（`security/redact.ts`，标签 `pool`，凭证变更即时生效）；主端口统一 catch 与网关 `writeGatewayError` 的错误文本过 `redactText`。未覆盖：插件 OAuth 凭据（存于 PluginHost 的独立库，worker 内使用）与 provider-instance 凭据 → 并入 R8（插件宿主边界）复核。评审修复（M-1/S-4/S-5）：`/api/pool/:pid/test` 两处错误回包先 `redactText` 再截断；补「重启后读取路径登记」测试；插件账号凭据登记（余项见 RB1-G2） | 已修 | `rb1-bc22-pool-key-redact` 前两例 + 评审修复 4 例 |
| RB1-28 ✅ | BC-28（low）`crd_`/`crg_` 令牌不在脱敏规则里：RULES 加 `crane-token`（`\bcr[dg]_[A-Za-z0-9_-]{30,}`），网关令牌在 `ensureToken`/`rotateToken` 时 `registerSecret(…, "gateway")` | 已修 | `rb1-bc22-pool-key-redact` 「BC-28」例 |

审计第二部分的其余条目（BC-15…BC-21、BC-23…BC-27）不在本轮范围，未在此登记，待编排方按 `BUG-AUDIT-CORE.md` 第二部分分派。下表是第一部分里本轮**未修**的条目与疑点，按归属登记（疑点 1–10 在第二部分已核实为 BC-15…BC-21、BC-27 等，见该文件）。

| ID | 范围 | 风险 | 归属 | 验收 |
| --- | --- | --- | --- | --- |
| RB1-05 | BC-05 取消信号到不了插件 worker：`host-worker.ts` `completeAccount` 不用 `req.signal`，IPC 无 `cancel` op；客户端断开/会话取消后上游照跑到结束或 180 s 超时。加 `{op:"cancel",id}`，worker 端每调用一个 `AbortController` 经 `ctx.signal` 交给插件、包装的 `fetch` 默认带上；超时也发 cancel | M | R8（插件宿主边界）/ RL1 后续 | 改写 `bc-plugin.ts` C 段：中止后 worker 端计数不再增长 |
| RB1-06 | BC-06 插件 `egressAllow` 只包了 `fetch`，`node:http`/`net`/`tls` 可绕过。先在 UI/文档如实说明；正解为 worker 只经本机出口代理出网 + Node `--permission`（需 ADR） | H | R8（安全） | 改写 `bc-plugin.ts` B 段：白名单外主机 0 次命中 |
| RB1-07 | BC-07 取消外部 agent 回合只关 stdin + 一次 SIGTERM：无 SIGKILL 升级、不杀进程组/树，`Crane.close()` 不回收；Windows `.cmd` 经 `cmd.exe /c` 只杀外壳。`detached` + `kill(-pid)` + 升级，Windows `taskkill /T /F`，引擎维护活跃子进程表 | M | R4 / R8-04 | 改写 `bc-agent-orphan.ts`：取消 5 s 后 CLI 与孙进程都不在；`close()` 后同样 |
| RB1-08 | BC-08 终端 DELETE/`closeAll` 只 SIGTERM 外层 shell（前台程序成孤儿）；`runOneShot` 会话退出后永不淘汰；kill 不通知 SSE 订阅者 | M | R4 | 改写 `bc-terminal.ts`：kill 后子程序不在；30 个已退出一次性终端被淘汰；订阅者收到 `closed` |
| RB1-09 | BC-09 删 Bot 后主对话 `bots/<id>.json` 与 `bot-delivery.jsonl`（含 prompt/回复正文）残留；同 id 新建 Bot 继承旧对话与投递记录；「清空对话」不清投递日志。与 P-02/④「删 Bot 连同其对话」相反 | M | R2e（回收站 P-02）+ R5-08 | 改写 `bc-bot-residue.ts`：删除/清空后同 id 新 Bot 看不到旧内容；投递记录不含正文 |
| RB1-14 | BC-14 主端口 `/v1/*` 除 `model_not_found` 外的错误体仍是 `{"error":"<string>"}`（独立网关端口为 `{error:{message}}`；`/v1/messages` 两端都不是 Anthropic 形状）。RB1 只统一了 `model_not_found`（两端口、两协议）。`handleHttpRequest` 自己按路由协议格式化全部错误 | L | R8-10 | 契约测试：两端口、三协议的错误体形状一致 |
| RB1-Q1 | 疑点 1：首字节超时/`ECONNRESET` 按 `server` 切号，非流式上游可能已在执行 → 重复计费；至少对非流式与首字节超时标 `outcome unknown` | M | R8-08 | 合成测试：首字节超时不换号重发，返回 outcome unknown |
| RB1-Q2 | 疑点 2：Gemini 类 429 "Quota exceeded for metric …"（分钟级限流）命中 `CREDIT_RE`，被判 `no_credit` 休息 30 分钟 | L | R8-08 | classify 单测 |
| RB1-Q3 | 疑点 3：`writeJsonAtomic` 不 fsync、失败不清 tmp；Windows `renameSync` EPERM；`devices.json` 坏掉被当空（所有设备注销，同 BC-10 模式，可接 `src/store-guard.ts`） | M | R8-06 | 单测 + Windows 实测（用户） |
| RB1-Q4 | 疑点 4：`crane accounts reset`（CLI 进程）写的 `pool-<role>.json` 被运行中 Core 的 `saveState` 覆盖 | L | R8-08 | CLI 经 HTTP 调 `/api/pool/reset`，或 Core 监听文件 |
| RB1-Q5 | 疑点 5：网关流式与 `/api/events` 忽略 `res.write` 背压 | M | R8-10 | 慢客户端合成测试内存有界 |
| RB1-Q6 | 疑点 6：Windows DPAPI 同步 `spawnSync(powershell)` 最长 30 s 阻塞事件循环 | M | R6 / R8 | 改异步 + 缓存；用户 Windows 实测 |
| RB1-Q7 | 疑点 7：跨午夜 `rateWindows` + `days` 时午夜后一段用了第二天的星期判定（`routing.ts:283-296`） | L | R6 | routing 单测（周五 22:00-02:00 覆盖周六 00:00-02:00） |
| RB1-Q8 | 疑点 8：新建 worktree 失败回滚时留下 `-b` 新建的分支，同会话再建一直失败（`worktrees.ts:466-475`） | L | R4 | 单测：失败后分支与目录都清掉 |
| RB1-Q9 | 疑点 9：会话 SSE 同时带 `?since=` 与 `Last-Event-ID` 时用 since（`server.ts` streamSession），改成长期 token 后会重放 | L | R8-10 | 契约测试：Last-Event-ID 优先 |
| RB1-Q10 | 疑点 10：`bot-delivery.jsonl` 无界增长、启动全量载入（随 RB1-09 处理保留期） | L | R5-08 | 保留期测试 |

RB1 已知缺口（合并 r8a 后仍在，交编排方分派）：

| ID | 缺口 | 风险 | 归属 | 验收 |
| --- | --- | --- | --- | --- |
| RB1-G1 | `GatewayServer` 的 `instances`（`ProviderInstanceStore`，`src/gateway/server.ts` 构造时 `this.instances = deps.instances`）在去掉 instance 模型列表后只被赋值、不再读取（knip 未报私有字段）。为 provider instance 补网关路由，或删掉该依赖与 `Crane` 侧的传参 | L | RL1-05 余项 / R8-03 | 删除或接线后 knip/typecheck 无未读字段；若接线，契约测试覆盖 instance 路由 |
| RB1-G2 | BC-22 未覆盖（评审 S-5 后收窄；快审 SH-1：插件凭据字段名白名单漏登 access/refresh/jwt/pat、子串误登 keyId/author/authUrl 等，建议改为 payload 字符串全登记仅排除 label/email/username/type/token_type/scope/expires*/*url；N-13：实例 args 可能含 --api-key 未登记）：① 插件 OAuth 凭据——**评审修复已做**：`PluginHost` 启动、读出、写入（登录/导入/后台刷新）时 `registerPluginSecrets` 登记 payload 里凭据类字段（`rb1-bc22-pool-key-redact`「BC-22 (RB1 S-5)」）；余项：插件 worker 进程内自己的日志/错误不经主进程脱敏，以及 payload 里字段名不像凭据（不含 token/secret/key/pass/cookie/session/credential/auth/bearer/sid）的秘密值不登记。② provider-instance 凭据——**本轮不做，理由**：`ProviderInstance` 记录里没有凭据字段，令牌在各 CLI 自己的 profile 目录（claude/codex/gemini/antigravity 各自格式），Crane 按设计「不复制、不读取令牌」（`provider-instances.ts` `importT3Antigravity` 注释）；要登记就得在 Core 里新增按 CLI 解析第三方凭据文件的代码，扩大了凭据接触面，不是低成本修。外部 CLI 的输出进会话前已过规则层 `redactText`；无前缀令牌仍可能漏 | M（评审修复后由 H 降：插件库已登记） | R8（插件宿主边界）/ R8-12 | ① 余项：worker 内错误经 IPC 回主进程前脱敏的测试；② 若做：仿 `rb1-bc22-pool-key-redact`，provider instance 上游回显无前缀令牌时会话事件与 home 下文件均无明文，且不新增读取第三方凭据文件的代码路径（需 ADR 定夺） |
| RB1-G3 | 评审 S-6：BC-12 只修了一半——网关仍不执行号池 Key 的 `expiresAt`、`keyModels`（`vault.expand` 会给槽位带上，`src/gateway/` 无处读取），限定模型的 Key、已过期的 Key 仍会被网关派单；`maxImages` 同。修法：从 `AccountPool.unusable()` 抽出 `usableFor(cfgId, model, now)` 公共判定，角色池与网关候选共用 | M | R8-08（与 D-28 统一冷却一起） | 合成测试：网关端口请求非 `keyModels` 内的模型、或 `expiresAt` 已过的 Key，0 次命中该槽位；角色池行为不变 |
| RB1-G4 | 评审 N-6：网关 `sharedPools`（`src/gateway/server.ts`）只增不减；供应商删改后旧池留在内存。设上限或在 vault 变更时按 provider 清理 | L | R8-03 | 单测：删除 provider 后 `sharedPools` 不含其池；反复增删内存有界 |
| RB1-G5 | 评审 N-8：BC-10 损坏/读不出的 store 只有 `console.error`，重启后 store 从空表开始、备份留在原处，用户看到的是数据「不见了」。在 `/api/health` 增可选字段（如 `storeIssues: [{file, backup?}]`）并在 UI 提示 | M | R8-06（store 统一）+ R6（设置/状态栏提示） | 合成测试：坏 `bots.json` 启动后 health 列出该文件与备份名；UI 测试出现提示 |
| RB1-G6 | 评审 N-1 / N-2 余项：`isPlainObject` 在 `http-status.ts`，`store-guard.ts` 为它依赖 HTTP 模块，方向别扭；`store-guard.ts` 宜移到 `src/fs/`（与 `fs/atomic.ts` 同组）。`rooms.ts` 的 store-guard / http-status import 仍插在 `node:` 内置之间（bots.ts/projects.ts 已在评审修复中调好；rooms.ts 因 RB2 并行改动该文件暂不动，避免冲突） | L | R8-06 | 移动后 arch/depcruise rc=0，L0 内无 store→http 依赖；rooms.ts import 分组为先 `node:` 后本地 |
| RB1-G7 | 评审 N-7：BC-13 之后，主端口没有 `status` 的内部异常仍以 500 回内部 TypeError 原文（审计建议的后一半） | L | R8-05 | 契约测试：路由内抛无 status 的 TypeError → 500 体为通用文案 + 请求 id，不含堆栈/内部文本 |
| RB1-G8 | 评审 N-9：`currentDateLine()` 把 IANA 时区名与偏移发给上游模型（隐私上可只发偏移，需产品决定）；`usage.ts` 的 `monthKey` 仍单独实现，未进 `local-date.ts`（「本地日期单一来源」的余项） | L | R8-05 / R6 | `monthKey` 改用 `local-date.ts` 后 usage 测试不变；时区名去留由产品决定后加单测 |
| RB1-G9 | 评审 N-5：网关禁用 TTL 30 分钟（`gateway/candidates.ts` `GATEWAY_DISABLE_TTL_MS`）意味着真正被吊销的 Key 每 30 分钟被重试一次（每槽位一次失败请求 + 一条账本失败记录），是有意取舍；与 R8-08 统一冷却对齐 | L | R8-08 | 统一冷却后同一判定覆盖角色池与网关 |
| RB1-14 | 同上表：BC-14 主端口 `/v1/*` 除 `model_not_found` 外的错误体形状仍不统一（`{"error":"<string>"}` vs 网关 `{error:{message}}`，`/v1/messages` 非 Anthropic 形状） | L | R8-10 | 同上表 |

RB1 上调的 max-lines（`bots.ts`、`rooms.ts`、`server.ts`、`vault.ts`；合并 r8a 后按真实行数重记一次，见 `scripts/arch-baseline.json` raised「RB1 merge r8a」；评审修复 S-1 再把 `bots.ts` 1096→1108，raised 最后一条）随 R8-06 / R8-03 / R8-05 降回。降回时注意（评审 N-10）：「RB1 merge r8a」那条与前两条 RB1 raised 重复列出了 `rooms.ts`、`vault.ts`，是同一批行的重记，不要重复计数。RB1 新文件已按 R8-02 归层：`http-status.ts`、`local-date.ts`、`store-guard.ts` → L0，`pool-reset.ts` → L2（`scripts/arch/layers.cjs`、MAP §2.1），未新增 knownViolations。

## RB2 / BUG-AUDIT Bot 回合终态与群聊/网关热修（插队轮，分支 `rb2`，依据 `/workspace/crane/audit/live/BUG-AUDIT-LIVE.md` 与 UI 审计 BU-*）
状态：10 项已在 `rb2` 修复，各有回归测试（core `test/rb2-*.test.ts` 22 例、ui `rb2-bot-room-state` 4 例；见 PROGRESS「RB2」），ADR-0010；已 merge integration `f020be8`（rb1-pass），待 Reviewer / Verifier。
评审（`docs/reviews/RB2-review.md`，PASS-WITH-NITS，`2ebb6c9`）修复：S-1～S-4 与 N-1/N-2/N-4/N-5/N-6/N-7 已在 `rb2` 修（`b4c04b4`..本文档提交，新增 core 13 例：`rb2-bot-turn-state` +8、`rb2-gateway-contract` +4、`rb2-rooms` +1；S-4 只在原例末尾加断言）；N-3、N-8 登记为 RB2-G7、RB2-G8；评审修复中发现的插件 auth.loader 路径参数丢弃登记 RB2-G9。arch 调高 3 项已经快审认可。
快审（同文件末「快审」节，PASS-WITH-NITS，`7d890a8`）：S-1′（工具后上游 429/503/400/断连仍判 failed_not_accepted）已修（engine.ts:2038 跑过工具即打 `accepted: true`，core +4 例）；N-9、N-10 并入 RB2-G9，N-11 并入 RB2-G5。见 PROGRESS「RB2 · 评审修复」。

| ID | 范围 | 状态 | 测试 |
| --- | --- | --- | --- |
| RB2-BL01 ✅ | BL-01（high）停止/失败后 user 行留在模型上下文被重放：会话日志 `done{contextDropFrom}` 剔出、崩溃回合 `closeOpenBotTurn`（`src/bot-turn.ts`） | 已修 | `rb2-bot-turn-state` BL-01 ×3、`rb2-rooms`「BL-01 room」 |
| RB2-BU09 ✅ | BU-09 停止/500 后投递恒「待确认」、部分回复不入库：停止 → done+cancelled 保留部分回复（标「已停止」）、bot-api 失败 → failed_not_accepted 可幂等重试（requestId 记行）、原生 Bot 按本地转写核对 | 已修 | `rb2-bot-turn-state` BU-09 ×4、ui `rb2-bot-room-state` BU-09 ×2 |
| RB2-BL02 ✅ | BL-02（high）清空对话不清模型上下文：会话日志追加 `compaction{reset}`，运行中 409 | 已修 | `rb2-bot-turn-state` BL-02 ×2 |
| RB2-BL03 ✅ | BL-03（medium）bot-api 直连不记账不查预算：账本 `bot-<id>`、可选 `BotRecord.budget` 请求前检查（订阅 CLI 分支见 RB2-G4） | 已修 | `rb2-bot-turn-state` BL-03 ×2 |
| RB2-BL05 ✅ | BL-05（high）网关 `/v1/messages` 流式 `message_start` 缺 usage（官方 SDK 抛 TypeError） | 已修 | `rb2-gateway-contract` BL-05 ×2 |
| RB2-BL06 ✅ | BL-06（medium）网关丢 stop/stop_sequences/top_p/tool_choice：双向透传（`providers/request-params.ts`），做不到的 response_format/n>1/logprobs 回 501 | 已修 | `rb2-gateway-contract` BL-06 ×5 |
| RB2-BL08 ✅ | BL-08（medium）群聊讨论 Bot 成员用量不计、tokenCap/costCap 失效 | 已修 | `rb2-rooms` BL-08 |
| RB2-BU10 ✅ | BU-10 新建群聊 mode 为空、顶栏与工作台不一致：新建写 `mode:"auto"`，UI 统一 `roomMode()` | 已修 | `rb2-rooms` BU-10、ui BU-10 ×2 |
| RB2-BU11 ✅ | BU-11 每轮回复上限截断点名成员无说明：停止行列出未发言成员 | 已修 | `rb2-rooms` BU-11 |

RB2 已知缺口（交编排方分派）：

| ID | 缺口 | 风险 | 归属 | 验收 |
| --- | --- | --- | --- | --- |
| RB2-G1 | 删除 Bot、删除派生会话时不清 bot-memory 下的会话日志（模型上下文文件）；id 不复用所以风险低，但与「删 Bot 连同其对话」（④/P-02）不符 | L | R2e（回收站 P-02） | 删除（回收站到期清除）后会话日志随之删除；同 id 新建 Bot 的首个上游请求不含旧内容 |
| RB2-G2 | Hermes Bot 未改：停止/失败/清空仍按远端会话判定，本地不写剔出/截断标记；清空不动 Hermes 远端会话 | M | R5（平台统一描述）/ Hermes 接入 | Hermes 合成远端：停止后下一回合不重放、清空后远端会话也重置或界面如实说明 |
| RB2-G3 | BC-09 残留：删 Bot / 清空对话后 `bot-delivery.jsonl` 投递记录（含 prompt/回复正文）仍在，同 id 新 Bot 继承（= RB1-09） | M | R2e + R5-08 | 同 RB1-09 |
| RB2-G4 | 订阅 CLI 分支（外部 runtime）的 Bot 回合不进用量账本、不查 Bot 预算（BL-03 只修了 bot-api 分支） | M | R6（额度/用量） | 订阅 CLI Bot 回合在账本 `bot-<id>` 有记录（CLI 报 usage 时），超预算请求前拒绝 |
| RB2-G5 | 投递记录仍为 uncertain 的回合（订阅 CLI / Hermes 失败等；评审 S-1/S-1′ 后 agent 模式「已跑过工具再失败」的 bot-api 回合也停在 uncertain）界面只有「重新核对 / 移除」，没有「放回输入框」。并入快审 N-11：`ui/src/modes/bot/BotStage.tsx:1106-1146` 原生（owned）Bot 的 uncertain 卡片「重新核对」恒为空操作，应加「放回输入框」 | L | R3（投递状态 UI） | ui 测试：uncertain 卡片（含原生 Bot）有「放回输入框」，点后输入框为原文 |
| RB2-G6 | 失败横幅仍显示上游英文原文（`all accounts failed … openai 500 …`），属 BU-07 本地化 | L | BU-07 / R7 | ui 测试：上游 500 横幅为中文摘要，原文折叠在详情里且已脱敏 |
| RB2-G7 | 评审 N-3：`src/providers/request-params.ts` 仍静默丢弃 Anthropic `tool_choice.disable_parallel_tool_use` 与 OpenAI `parallel_tool_calls` | L | R8-12（网关协议）/ 下一轮网关热修 | 契约测试：`parallel_tool_calls:false` ↔ `disable_parallel_tool_use:true` 双向互转到上游；做不到的线路（Responses 等）回 501 而非丢弃 |
| RB2-G8 | 评审 N-8：BU-10 顶栏证据只有关闭工作台前的截图（工作台打开时顶栏状态文字被挤出可见区），顶栏一致性目前靠运行日志 innerText 与 ui 测试 | L | Visual QA（下次 RB2 相关截图时） | `/workspace/crane/shots/RB2/after/` 补一张关闭工作台、1440×900 light/dark 的群聊顶栏截图，显示「自动接力」 |
| RB2-G9 | 评审修复 S-3 时发现：插件走 `auth.loader` 默认线路（`src/plugins/worker-runner.ts` `executeOpenCodeWireFetch`）时请求体只写 temperature/max_tokens，`stop/topP/toolChoice` 已传到插件但仍被丢弃（自带 `translateAndFetch` 的插件仅**无 Vault 账号**路径能收到）。并入快审 N-9：`src/plugins/worker-runner.ts:200` 插件 Anthropic 线路解析不取 `stop_sequence`，N-2 在插件线路不生效（仍报 end_turn）；并入快审 N-10：`src/plugins/host-worker.ts:325-334`（`completeAccount`）**有 Vault 账号**的插件调 `translateAndFetch` 只传 temperature/maxTokens，stop/topP/toolChoice 被静默丢弃 | L | R8-12 | 契约测试：auth.loader 插件与有 Vault 账号的 translateAndFetch 插件经网关带 stop/top_p/tool_choice，上游请求体含对应字段；插件 Anthropic 线路停在 stop 序列时网关回 `stop_reason: "stop_sequence"` + 序列；openai-responses 线路带 stop 回 501 |

RB2 上调的 max-lines（9 项，raised「RB2 热修 …」；合并 rb1 后 bots.ts 按真实行数 1127 重记，raised「RB2 merge rb1 …」）随 R8-03/R8-05/R8-06 降回；bots.ts 的 RB2、RB1 S-1、合并重记三条是同一批行，不要重复计数。 评审修复另调高 3 项（raised「RB2 评审修复 …」：server.ts 3263→3272、gateway/server.ts 1115→1121、bots.ts 1127→1129），同随 R8-03/R8-12 降回，已经快审认可。

## R9 收敛轮（候选）
- R9-01 knip 剩余死导出清理（含测试口径 189 / 201）。
- R9-02 去掉代码中的轮次标签注释（`R17.6`、`RB2`、`rv-fix` 等）与轮次命名文件。
- R9-03 更新 `DESIGN.md`（字体栈、圆角档位）与过期文档（`src/subscriptions.ts` 引用、video-studio.md 的 Magpie 号池）。
- R9-04 拆分 >400 行的测试文件（9 个 ui、22 个 test/）。
- R9-05 `lib/` 单调用方模块内联（7 个）。
- R9-06 根包/ui 包依赖归属（knip unlisted 24 处）。
- R9-07 生产代码中的演示数据（`inspector-model.ts` demo、`TopBar.tsx:56`）移出或加开关。

| RB1-G10 | 快审 N-11：PluginHost 启动同步解密插件凭据库，Windows 多起一次 PowerShell（可接受，记录）；N-12：bots 派生会话索引读坏当空表、下次保存覆盖，同 BC-10 类 → 并入 RB1-G5 / R8-06 | L | R8 | — |
