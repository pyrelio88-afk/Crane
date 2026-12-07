# R0 独立复审报告

- 复审对象：分支 `r0`（head `1f7267e`），对比基线 `cc4f1ce`（r-base）。`git diff --name-status` 只有 11 个新增文件（`A`）：`docs/architecture/*` 8 个、`docs/adr/*` 2 个、`scripts/arch-metrics.mjs`。`src/`、`ui/`、`desktop/`、`test/`、`assets/` 零改动（`git diff --quiet cc4f1ce..r0 -- src ui desktop` 退出码为 0）。
- 复审方式：只读。没有改代码，没有启动服务，没有读取账号数据或 `账号与凭证-私密`。按要求运行过 `node scripts/arch-metrics.mjs`（不带 `--deep`），并单独对新脚本跑了 eslint。
- 复审人：R0 Reviewer（全新上下文）。

## VERDICT：PASS-WITH-NITS

地图、指标和大部分 file:line 证据与代码一致。抽查 45 处，38 处 OK，7 处有偏差，都是行号差一或计数偏小，见 §1。指标脚本只读、可复现，数字与 METRICS.md 完全一致。

但 spec §七 的 R0 退出条件是“没有遗漏的超大文件和重复实现”，这一条**目前没有完全满足**：

1. 漏了 1 个超大文件：`desktop/launcher.cs`，868 行。
2. 漏了 4 组平行实现：快捷键分散在侧栏组件里、5 套 media-query 判断、两套群聊头像叠放、9 处各自硬编码的 User-Agent 字符串。
3. TASKS 中 2 条任务的验收条件不可执行或有歧义。

这些都是 should-fix，可以在本轮内修完。没有 blocker，也没有硬规则 VIOLATION。按 spec §六：修复 Builder 修完全部 should-fix 后，由新的 Reviewer 快速复审修复部分，之后 R0 才算达到退出条件。nit 可以进入任务池。

---

## 硬规则逐条（清单 A）

| 项 | 结论 | 证据 |
| --- | --- | --- |
| 数据格式只增可选字段，旧数据可读 | N/A | 本轮没有改任何数据结构或代码。 |
| 没有 UA 伪装或请求头改写，没有 Magpie | OK（本轮无变更） | diff 不涉及代码。存量问题已登记：Magpie 定时同步（`src/server.ts:254,737-743,3242-3243`，PENDING P-06）；Kimi 预设显式 UA（`src/providers/presets.ts:42-45`，P-07）。但 P-07 的清单不完整，见 S-05。 |
| 账号隔离、代理隔离、权限边界不变 | N/A | 本轮没有代码变更。 |
| 没有提交密钥或账号数据 | OK | 对 `git diff cc4f1ce..r0` 搜索 `sk-`、`api_key=`、`password`、`token=`、`cookie=`、`PRIVATE KEY`、手机号、`账号与凭证`：0 命中。截图、门禁日志和 madge/knip 原始输出都在仓库外（`/workspace/crane/shots/R0`、`/workspace/crane/logs/R0`）。knip 临时配置写到 `os.tmpdir()`（`scripts/arch-metrics.mjs:122-126`）。 |
| 内部 id、数据目录、环境变量、存储键没有改名 | OK | 只有新增，没有重命名或删除。 |
| 没有引入重型依赖，新依赖都有 ADR | OK | `package.json` 和 `ui/package.json` 没有变化。`--deep` 用 `npx -y madge@8 / knip@5` 临时拉包，不写入依赖（版本没有锁定，见 N-07）。ADR-0000 已建立模板。 |
| 冻结资产像素不变 | OK | 没有代码变更。冻结基线 `/workspace/crane/shots/R0/frozen/` 有 20 张 PNG 和 MANIFEST.json，从 master（`/workspace/crane/repo`）采集，r0 的代码树与它相同。 |

## 清单 B–J（docs-only 轮次）

| 项 | 结论 | 理由 |
| --- | --- | --- |
| B 闭环 | N/A | 本轮没有引入任何标准实现。 |
| C Deletion Test | N/A | 没有新增抽象层。`scripts/arch-metrics.mjs` 是独立的只读工具，封装了 10 多种指标的计算口径，不是转发层。 |
| D 依赖方向 | N/A（基线已核对） | 没有代码变更。madge 原始输出 `/workspace/crane/logs/R0/arch/madge-src.txt` 报 src 10 条环，`madge-ui.txt` 报 9 条且全部位于 `../../src/`，与 MAP §2.4、§3.2 一致。 |
| E 单一来源 | 部分适用：should-fix | 本轮的“概念”就是清单本身。DUPLICATES 漏了 4 组单一来源违例，见 S-02 至 S-05。 |
| F 测试 | N/A（基线 OK） | 没有改测试。基线日志 `/workspace/crane/logs/R0/summary.txt`：test:core 960（956/0/4），test:ui 75 文件 561 + 1 跳过，与 spec 一致。注意：这份日志是在 master 上跑的，没覆盖 r0 新增的脚本。我单独跑了 `eslint -c scripts/eslint.config.mjs --max-warnings 0 scripts/arch-metrics.mjs`，rc=0。合并前 Verifier 仍需在 r0 上重跑六项门禁，因为 `npm run lint` 会覆盖 `scripts/`。 |
| G 可访问性 | N/A | 没有 UI 变更。 |
| H 视觉 | N/A（基线存在性已核对，见“截图结论”） | 没有 UI 变更。 |
| I 性能 | N/A | 没有运行时代码。 |
| J 可维护性 | OK，附 nit | 新增脚本 178 行，没有 TODO 或调试残留。文档中有几处行号或计数偏差，见 N-01 至 N-04。 |

---

## 1. file:line 抽查（45 处）

| # | 声明位置 | 声明 | 结论 |
| --- | --- | --- | --- |
| 1 | MAP §1.1 | `main.mjs:312-313` 一次性密钥 `CRANE_DESKTOP_SECRET`；`:316-322` `utilityProcess.fork` + strip-types | OK |
| 2 | MAP §1.1 | `main.mjs:484` `win.loadURL(url)` | OK |
| 3 | MAP §1.3 | `main.mjs:440-462` 只拦截 F11、缩放、Mod+R | OK |
| 4 | MAP §1.3 | `main.mjs:554-560` mac 菜单 / 非 mac `setApplicationMenu(null)` | OK |
| 5 | MAP §1.2/§3.5 | `main.mjs:937-941` `crane-desktop:pty-*` IPC | OK |
| 6 | MAP §1.1 | `src/server.ts:53` `UI_DIST_DIR`；`:419-426` 回送 dist，index.html no-cache | OK |
| 7 | MAP §3.7 | `bot-accounts.ts:151-159` summary 过滤 pending | OK |
| 8 | MAP §3.7 | `bot-accounts.ts:162-182`（`:166-170` 已有账号原样返回，`:174` pending） | OK |
| 9 | MAP §3.7 | `completeLogin :194-202`、`cancelLogin :205-210`、`importCredential :213-225` | OK |
| 10 | DUP D-26 | `bot-accounts.ts:348-353` 与 `proxy-policy.mjs:8-12` 逐行相同 | OK |
| 11 | MAP §3.7 | `server.ts:2358-2390` 中 GET 过滤 pending、complete/import 广播、cancel 不广播 | OK |
| 12 | MAP §3.7 | `lib/bot-pool.ts:70-111`（`:105` confirm、`:106-109` cancel、`:110` complete） | OK |
| 13 | MAP §3.7 | `BotAccountsSection.tsx:26-38`，`:30` 没有 accountId | OK |
| 14 | MAP §3.6 | `App.tsx:283-292`、`:297-299`、`:300`、`:303`、`:305`、`:308-320`、`:325` | OK |
| 15 | MAP §3.6 | `lib/pane-shortcuts.ts:7-18`，`:9` 带 Shift 返回 null，`:12` 富文本让位 | OK |
| 16 | MAP §3.5 | `AgentWorkbench.tsx:214-255` ensureTerm，`:225-226` 只选 running，`:228-233` POST | OK |
| 17 | MAP §3.5 | “写 `crane_code_active_terms` 偏好（`:239`）” | **WRONG**：实际在 `:240`（`:239` 是 `list.push`） |
| 18 | MAP §3.5 | `AgentWorkbench.tsx:259` `!termId` 守卫；`:792`；`:941-942` disabled 条件 | OK |
| 19 | MAP §3.5/3.6 | `AgentModeWorkspace.tsx:162-165`、`:167-182`、`:578`、`:618` | OK |
| 20 | DUP D-02 | `AgentModeWorkspace.tsx:200-206` PR 合并撤销 toast | OK |
| 21 | MAP §2.4 #2 | “`types.ts:33,223` 类型引用 mcp” | **WRONG**：`:33` 是普通字段 `mcp?: {server…}`，不 import mcp.ts；只有 `:223` 是 |
| 22 | MAP §2.4 | `types.ts:40,46-47`（memory 内联类型）、`:292` `HttpError` | OK |
| 23 | MAP §2.4 | `providers/sse.ts:6`、`engine.ts:54`、`rooms.ts:24` | OK |
| 24 | DUP D-27 | `src/auth.ts:29` `writeJsonAtomic` | OK |
| 25 | DEV §9.7 / P-07 | `presets.ts:42-45` 显式 `User-Agent: Crane/0.10.1` | OK（但清单不完整，见 S-05） |
| 26 | DEV §9.1 / P-06 | `server.ts:254`、`:737-743`、`:3242-3243`；`magpie-usage.ts:58-60` | OK |
| 27 | DUP D-18 | `bots.ts:120-128` `PLATFORM_BOT_PRESETS` | OK |
| 28 | DUP D-16 | `bots.ts:17-32` 外观联合类型与翅膀互斥 | OK |
| 29 | DUP D-01 | `CraneDialog.tsx:35`、`:78` showModal、`:6-9` 框外判定 | OK |
| 30 | DUP D-01 | 14 处 `<CraneDialog` 生产调用（逐行比对 grep） | OK |
| 31 | DUP D-03 | 8 处手写 `role="menu"` | OK |
| 32 | DUP D-09 | 8 个 tablist 位置 | OK |
| 33 | DUP D-08 | `InlineFeedback.tsx:18/39/116/303` | OK |
| 34 | DUP D-05 | `usePopoverDismiss` “10 处调用” | **WRONG（计数）**：列出的位置与 grep 一致，但共 **11** 处（BotStage 169、170、739 三处 + UnifiedShell 61-63 三处） |
| 35 | DUP D-06 | `lib/place-popover.ts:15` | **WRONG（行号）**：函数 `placePopover` 在 `:13`，`:15` 是参数行 |
| 36 | DUP D-07 / D-02 | `use-drawer-layer.ts:35,82`、`deferred-delete.ts:7` | OK |
| 37 | DUP D-12 | `BotMotionAvatar.tsx:182/549/555`，组件的生产调用方为 0（只有 BotRosterSidebar:12、BotStage:12 取 Modal 和 `eyeColorIsDark`） | OK |
| 38 | DUP D-12 | “仅 10 个测试文件引用” | **WRONG**：12 个测试文件提到它。另有 `r177-bot-eye-safe-region.test.ts:26-27`、`r18-avatar-plump-anchor.test.ts:23-24` 直接 import `botMark3d.ts`/`botFaceMark.ts`，没有列入。见 S-03 |
| 39 | DUP D-18 | `presetId === "hermes"` “9 处” | **WRONG（计数）**：实际 **11** 处，漏了 `BotWorkbench.tsx:1091`；文中列了 10 个位置，却写“9 处” |
| 40 | DEV §2.1 | `system.css:425`；`BotStage.tsx:1065,1089,1151`；`RoomStage.tsx:654`；`StreamingMessage.tsx:86,122` | OK |
| 41 | DEV §3 | `main.tsx:6-16` 引入顺序；`BotStage.tsx:6`、`BotWorkbench.tsx:18`、`CraneBotAvatar.tsx:8` 重复 import | OK |
| 42 | DEV §2.2/§3.1 | `system.css:42-46,124`、`tokens.css:136`、`tokens.css:1922`、`r176.css:12,83-85,103,61-64`；抽查 4 个 keyframes 名在 TS/CSS 中无引用 | OK |
| 43 | DEV §4 | `av1-avatar-containment.test.ts:13,26`、`r18-avatar-svg-edge.test.ts:51` | OK |
| 44 | DUP D-23 | `memory.ts:350-360`、`bots.ts:703-704,710-720`、`role.ts:573-581` | OK |
| 45 | PENDING P-04 | `bot-views.mjs:177,183,196-201,218-219`；`main.mjs:784,804-809,832-836,868-871` | OK |

另有两处次要计数偏差：`role="status"` 实测 28 处（D-08 写 27）；MAP §3.3 写“模态开关 7 个布尔”，只列了 6 个。

## 2. 完整性

### 2.1 超大文件（独立 `wc -l`）
- src/：29 个，与 DEVIATIONS §5.1 完全一致。
- ui/src 非测试 TS/TSX：21 个；CSS：5 个；测试：9 个。与 §5.2–5.4 完全一致。spec 列出的 6 个行数也都对得上。
- desktop/：**3 个**，DEVIATIONS §5.5 写 2 个，漏了 `desktop/launcher.cs` 868 行（Windows 启动器，已被 git 跟踪，有 `test/desktop-launcher.test.ts`）。原因是 `scripts/arch-metrics.mjs:33` 的 desktop 正则 `/\.(mjs|cjs|js|ts)$/` 不含 `.cs`。`desktop/electron/package-lock.json`（3433 行）是锁文件，排除合理。见 S-01。

### 2.2 平行实现（独立 grep）
已列入且核对无误：弹窗（D-01）、菜单（D-03）、popover 关闭（D-05）、定位（D-06）、抽屉（D-07）、Toast/反馈（D-08）、Tabs（D-09）、Resizable（D-10）、头像（D-12）、图标（D-14：`reicon-react` 只在 `Icons.tsx` 中出现；手写 `<svg>` 只有 BotMotionAvatar、BrandIcons❄、CraneBotAvatar❄）、外观 schema（D-16）、平台描述（D-18）、额度（D-19）、账号状态（D-20）。

**遗漏的平行实现：**
1. **快捷键在侧栏组件里各自注册**（D-21 只列了 App 和 AgentModeWorkspace）。
   - `Ctrl+Shift+F` 聚焦搜索有 3 套：`UnifiedShell.tsx:76`、`ProjectSidebar.tsx:252`、`BotRosterSidebar.tsx:382`。
   - `Ctrl+N` 有 2 套：`ProjectSidebar.tsx:247` 新建会话、`BotRosterSidebar.tsx:381` 新建 Bot，靠 `embedded` 互斥。
   - 截图报告还记录了 `Ctrl+U` 同时被宣传为 Code 算力舱和 Bot 算力舱（`shots/R0/screens/index.md`）。
2. **视口 / media-query 判断有 5 套**（D-17 只覆盖主题）：`lib/use-drawer-layer.ts:16-22` `useMediaQuery`、`components/TopBar.tsx:7-14` `useDrawerViewport`、`modes/bot/BotStage.tsx:53-60` `useNarrowViewport`、`lib/layout.ts:70` `isDrawerViewport`、`store/app-store.ts:275-276,286-287` 内联 `matchMedia(BENCH_DRAWER_QUERY)`。
3. **群聊头像叠放有 2 个组件**：`components/CraneBotAvatar.tsx:685` `CraneAvatarStack`（BotWorkbench:126 使用）和 `modes/bot/BotRosterSidebar.tsx:1776` `RoomAvatarCluster`（:1496、:1838 使用）。两者结构相同，只有后者做了同色相邻分隔（`sameAvatarHue`），行为不一致。另外 `BrandIcons.tsx:89` `PersonaAvatar` 是第三个头像分派入口（印章 / 图片 / CraneBotAvatar），FlowDownKit 和 RoomStage 用它，其它地方直接用 CraneBotAvatar。D-12 没有记录这条分派路径。
4. **User-Agent 字符串分散 9 处、版本互相不一致**：`forge.ts:178,240,299`（`Crane/1.0`）、`plugins/installer.ts:380,570`、`plugins/registry.ts:696`（`Crane/0.10.1`）、`security/net.ts:206`、`tools/zotero.ts:233`（`Crane/0.2`）、`tools/roles.ts:178`（`Crane/1 (research check)`），再加上 `presets.ts:42-45`。这既是单一来源问题，也影响 P-07 的硬规则判断（见 S-05）。
5. 次要（nit）：
   - `prefers-reduced-motion` 判断有 4 处：`avatar/idleEngine.ts:116`❄、`CraneBotAvatar.tsx:398,464`❄、`lib/use-drawer-layer.ts:53`。
   - `botFaceMark.ts:589-590` 有第二个 `crane:/hebao:/botark:` 前缀解析器，与 `lib/bot-appearance.ts:133` `parseBotAvatarSpec` 重复。D-16 没提，R1-13 拆 botFaceMark 时要注意。

## 3. scripts/arch-metrics.mjs
- **只读：OK。** 只调用 `git ls-files` 和 `readFileSync`；唯一的写操作是 `--deep` 时把 knip 配置写到 `mkdtemp(os.tmpdir())`（`:121-126`）。运行前后 `git status --porcelain` 相同，工作区干净。
- **确定性：OK（静态部分）。** 连续运行两次输出逐字节相同。文件集来自 `git ls-files`，排序稳定。
- **与 METRICS.md 一致：OK。** 实测：3256 / 2115 / 2688；>400 行 29 / 21 / 5 / 2；CRLF 0；裸色 267 / 93；魔法圆角 1 / 6；轮次样式 6019；重复条目 30。`--logs /workspace/crane/logs/R0` 给出 960/956/0/4、75/561/1。全部与 METRICS 表一致。
- 问题：
  - desktop 口径漏了 `.cs`（S-01）。
  - `npx` 失败时 `catch` 只返回 stdout，指标会静默变成 `null` / “n/a”，不报错（`:86-91`、`:107`）。将来接门禁（R1-01 `--check`）时必须改成非零退出（N-06）。
  - `--deep` 用的 `madge@8`、`knip@5` 没锁小版本；脚本头注释写“约 1–2 分钟”，METRICS 写“约 25 s”（N-07）。

## 4. TASKS.md 评估
- 总体：R1 拆成 30 条，大多数有文件范围、风险、依赖和可测的验收。闭环组约定（同字母前缀同轮完成）符合 spec §五.6。通用验收写明了测试数不减和指标不劣化。❄ 标注基本正确：R1-05、R1-12 至 R1-14、R1-29 和 R5-02 都要求像素对比。R1-09 的气泡圆角不是冻结资产，标 ❄ 属于过度标注，但无害（N-08）。
- 没有发现会违反硬规则的任务：没有任务改内部 id、存储键或数据目录；删测试的任务都要求用例数不减；Magpie 和 UA 都挂在 PENDING 决策上。唯一需要提醒的是 R2-08 收敛 `store.mode`：`saveLayout(s.mode, …)`（`app-store.ts:277`）按 mode 写 localStorage 布局键，收敛时必须保留旧键可读（N-09）。
- 问题：
  - **R1-18a 验收不可执行**（S-06）：要求“CascadingMenu.tsx 删除”，但 `BotRosterSidebar.tsx:1650` 的 `<CascadingMenu label="移动到分组">` 排在 R1-18b 才迁移，18a 删不掉这个文件。
  - **R1-02 / R1-28 违规基线“7”有歧义**（S-07）：MAP §3.2 列了 7 条，但第 5 条写“可接受”，第 6、7 条明确写“方向正确”。按文件边计，真违规是 lib→components 1、lib→store 2、components→modes 2、agent→bot 2，共 7 条边，另有 stream→components 1 条待定。验收要写进机器规则，需要给出明确的边列表。
  - **R1-13 测试清单不完整**（S-03）：删除 `botMark3d.ts` 会让 `r177-bot-eye-safe-region.test.ts`（4 个用例）和 `r18-avatar-plump-anchor.test.ts`（8 个用例）编译失败。两者都 import `REST_POSE`；`m22-decluttering.test.tsx:17` 也按文件名排除了 `BotMotionAvatar.tsx`。
  - **R7-03 前提已经过时**（S-08）：截图集（`shots/R0/screens/index.md`）显示 1280×800 下“添加 Bot + 云主机 + 展开凭证”**不滚动**，真正的问题是 InstaBox 命令芯片被下方输入框挤压遮挡。我目视确认了 `add-bot-instabox-creds--1280x800--light.png`。任务要按实测改写。
  - 粒度（N-10）：R1-18b（风险 H，含 BotRosterSidebar 自定位和键盘）、R1-20（风险 H，6 个面板改 Sheet）很可能超过 30 分钟，建议再拆成 a/b。
  - 新发现的遗漏重复（§2.2 的 1 至 4）没有对应任务（S-02、S-04、S-05）。

---

## 问题清单

### blocker
无。

### should-fix（本轮内由修复 Builder 完成，再交新 Reviewer 快速复审）
| ID | 位置 | 问题 | 建议修法 |
| --- | --- | --- | --- |
| S-01 | `docs/architecture/DEVIATIONS.md:131-132`（§5.5）、`METRICS.md:13`、`scripts/arch-metrics.mjs:33` | 漏了超大文件 `desktop/launcher.cs`（868 行）；脚本的 desktop 口径不含 `.cs` | 正则加 `cs`（或改成“desktop 下除锁文件外的全部文本源码”）；§5.5 改为 3 个；METRICS 的 >400 行合计改为 58，基线表同步；TASKS R8-12 加入 launcher.cs 拆分或棘轮。 |
| S-02 | `DUPLICATES.md:49`（D-21） | 漏了侧栏内的快捷键注册：`Ctrl+Shift+F` ×3（`UnifiedShell.tsx:76`、`ProjectSidebar.tsx:252`、`BotRosterSidebar.tsx:382`）、`Ctrl+N` ×2（`ProjectSidebar.tsx:247`、`BotRosterSidebar.tsx:381`），以及 Ctrl+U 被两个算力舱同时宣传 | 把这些并入 D-21 的“处理”列；R2-01 的范围同步加上这些文件。 |
| S-03 | `DUPLICATES.md:29`（D-12）、`TASKS.md` R1-13 | 测试清单写 10 个，实际受影响 12 个以上：漏了 `r177-bot-eye-safe-region.test.ts:26-27`、`r18-avatar-plump-anchor.test.ts:23-24`（import `botMark3d` 和 `botFaceMark`）、`m22-decluttering.test.tsx:17`（按文件名排除） | 补全清单并写明每个文件的处置；R1-13 验收里列出这 12 个用例的迁移方式；同时在 D-16 注明 `botFaceMark.ts:589` 的第二个前缀解析器。 |
| S-04 | `DUPLICATES.md`（新增条目） | 漏了两组：① 视口 media-query 5 套（`use-drawer-layer.ts:16`、`TopBar.tsx:7`、`BotStage.tsx:53`、`layout.ts:70`、`app-store.ts:275,286`）；② 群聊头像叠放 2 套（`CraneBotAvatar.tsx:685` `CraneAvatarStack` 与 `BotRosterSidebar.tsx:1776` `RoomAvatarCluster`，同色分隔行为不一致），加上 `PersonaAvatar`（`BrandIcons.tsx:89`）分派入口 | 新增 D-31、D-32，并配 TASKS（media-query 并入 R1-20 的 `lib/use-media-query.ts`；头像叠放在 R1 或 R5 收敛为一个组件，❄ 只用不改，需像素对比）。重复条目数从 30 更新为实际值。 |
| S-05 | `PENDING.md:42-44`（P-07）、`DEVIATIONS.md:173`（§9.7）、`DUPLICATES.md` | P-07 只记录了 presets 中的 4 处 UA；另有 9 处显式 `user-agent`，版本不一（`forge.ts:178,240,299`、`plugins/installer.ts:380,570`、`plugins/registry.ts:696`、`security/net.ts:206`、`tools/zotero.ts:233`、`tools/roles.ts:178`）。这条直接关系到“不改写请求头”硬规则的判定范围 | P-07 补全全部位置，让用户一次性决策；新增重复条目“产品 UA 字符串”，收敛目标是从 `package.json` 版本生成的单一常量（归 R8，或并入 R8-07 config）。 |
| S-06 | `TASKS.md` R1-18a | 验收“CascadingMenu.tsx 删除”不可执行：`BotRosterSidebar.tsx:1650` 仍在用，而它排在 18b | 把 `BotRosterSidebar.tsx:1650` 移进 18a，或者把“删除 CascadingMenu.tsx”移到 18b 的验收；同时注明 `rb2-unified-shell.test.tsx` 引用了它。 |
| S-07 | `TASKS.md` R1-02 / R1-28、`MAP.md` §3.2 | “违规基线 = 7” 与 MAP 中“方向正确 / 可接受”的条目混在一起，无法写成机器规则 | 在 MAP §3.2 给出明确的违规边列表（from → to 文件对），并说明 `stream → components/Icons` 算不算；R1-02 验收引用这份列表。 |
| S-08 | `TASKS.md` R7-03 | 前提“1280×800 下会滚动”与 R0 截图实测不符：不滚动，问题是 InstaBox 命令芯片被遮挡挤压（`shots/R0/screens/index.md`、`add-bot-instabox-creds--1280x800-*.png`） | 按实测改写任务和验收：芯片不被遮挡、表单行不压缩，并附 1280×800 和 1280×720 截图。 |

### nit（可进入任务池）
| ID | 位置 | 问题 / 修法 |
| --- | --- | --- |
| N-01 | `MAP.md` §3.5 | `crane_code_active_terms` 写入行号 `:239` 应为 `:240`。 |
| N-02 | `MAP.md` §2.4 #2 | `types.ts:33` 不是 mcp 类型引用，删掉 `:33`。 |
| N-03 | `DUPLICATES.md` D-06 | `place-popover.ts:15` 应为 `:13`。 |
| N-04 | `DUPLICATES.md` D-05 / D-08 / D-18、`MAP.md` §3.3、`TASKS.md` R5-01 | 计数修正：`usePopoverDismiss` 10→11；`role="status"` 27→28；hermes 硬编码 9→11（补 `BotWorkbench.tsx:1091`）；“模态开关 7 个布尔”与所列 6 个不符。 |
| N-05 | `PROGRESS.md` | 写的是“未做冻结资产截图基线与全屏现状截图集”，但 `/workspace/crane/shots/R0/{frozen,screens}` 已经存在。应更新为指向这两个目录和 `/workspace/crane/tools/README.md`。 |
| N-06 | `scripts/arch-metrics.mjs:86-91,107,133` | npx 或 JSON 解析失败时静默返回 null。改成报错，或在输出里明确标“失败”；R1-01 `--check` 模式下必须非零退出。 |
| N-07 | `scripts/arch-metrics.mjs:3`、`METRICS.md:3` | `--deep` 耗时说法不一致（1–2 分钟 vs 25 s）；`madge@8`、`knip@5` 应锁到具体版本，保证可复现（R1-03/04 入库时一并处理）。 |
| N-08 | `TASKS.md` R1-09 | 聊天气泡圆角不是冻结资产，❄ 标注应去掉，保留“视觉变更需 Visual QA 认可”。 |
| N-09 | `TASKS.md` R2-08 | 加一条约束：收敛 `store.mode` 时保留 `saveLayout(mode…)` 的既有 localStorage 键，旧布局可读（硬规则：存储键不改名）。 |
| N-10 | `TASKS.md` R1-18b、R1-20 | 风险 H 且范围大，建议拆成 a/b，控制在 20–30 分钟。 |
| N-11 | `DUPLICATES.md` D-13 | 补充 `prefers-reduced-motion` 判断的 4 处（idleEngine❄、CraneBotAvatar❄、use-drawer-layer）。 |

---

## 截图结论

R0 只要求基线存在且合理，不对照逐屏目标验收。

- **冻结资产基线：通过（存在、完整、合理）。** `/workspace/crane/shots/R0/frozen/`：5 类（shapes、colors、expressions、accessories、brand-icons）× 亮/暗 × DPR 1/2 = 20 张 PNG。尺寸成对一致（例如 accessories 1x 为 1058×3128，2x 为 2116×6256）。MANIFEST.json 记录了源仓库、CSS 引入顺序和采集时间。我目视看了 2 张：
  - `avatar-expressions--light--1x.png`：6 种表情 × 4 种形状 × 30/56/126 px，毛绒材质、着色和眼睛正常。
  - `brand-icons--dark--1x.png`：154 个 id，framed/unframed × 14/20/28 px。
  - 已记录的冻结现状：暗色下若干单色品牌标（telegram、discord、forgejo、linear、wechat、weixin、whatsapp、stepfun、微信）几乎看不见。这属于冻结基线本身，不能在 R1 改动，只能作为 PENDING 候选交给用户。
  - harness 的确定性措施（假时钟、reduced-motion、固定 DPR 和字体标志、pixelmatch 阈值 0）合理。
- **全屏现状截图集：通过（存在、合理）。** `/workspace/crane/shots/R0/screens/`：320 张 PNG，覆盖 8 个规定宽度加 1440×900，云主机两项另有 1280×720，× 亮暗。`metrics.json` 共 328 条，0 失败，0 页面错误，没有 `--FAILED.png`。我目视看了 5 张：
  - `code-session--1280x800--light.png`、`code-session--1280x800--dark.png`：与 index.md 描述一致，会话标题在有空间时也被截断（“Fix flaky te…”），主区大片空白。
  - `sidebar-drawer--280x800--dark.png`：行操作常显，标题只剩 2–3 个字，与描述一致。
  - `home--280x800--light.png`：顶栏缺 “Crane” 字标，头部换成 3 行，与描述一致。
  - `add-bot-instabox-creds--1280x800--light.png`：InstaBox 命令芯片被下方输入框压住，不滚动，印证 S-08。
  - index.md 的人工观察详实，可以直接作为 R2–R7 的 Visual QA 对照基线。
- 说明：添加 Bot 预览头像每次随机（新 Bot 的 seed），这些屏幕不是像素稳定的。index.md 已经注明，冻结像素由 frozen harness 负责。

## 发布包需要排除的文件

建议用 `git archive`（只打包已跟踪文件）作为白名单的基础，再显式排除下列内容，打包后解压校验：

1. 依赖与构建产物：所有 `node_modules/`（根、`ui/`、`desktop/electron/`、`/workspace/crane/tools/`）、`dist/`、`ui/dist/`（工作区已存在构建产物）、`ui/dev/`、`desktop/electron/.generated/`、`android/.gradle/`、`android/**/build/`。
2. 账号与密钥：任何 `账号与凭证-私密` 目录；**输入附件 `Crane-完整源码+账号凭证.zip` 绝不能作为发布源，也不能被打进包里**；`.env`、`.env.*`（`.env.example` 除外）、`secrets/`、`state/`、`sessions/`、`workspaces/`、`usage/`、`.crane/`、`roles.d/`、`providers.json`、`settings.json`、`devices.json`、`prices.json`、`*.rules.json`（即 `.gitignore` 中的运行时数据）。
3. 日志与截图：`*.log`、`/workspace/crane/logs/**`（含 `R0/arch/` 下的 madge/knip 原始输出）、`/workspace/crane/shots/**`、`/tmp/crane-shots-home`、`/tmp/crane-shots-userhome`、`/tmp/crane-knip-*`。
4. 临时文件：`*.tmp`、`*.bak`、`*.plan.md`。
5. 可以保留：`test/fixtures/**` 是合成的测试代码（假 agent、PNG/QR 参考），不含真实数据，可随源码保留；如果发布包要求“不含测试数据”，就按白名单整体排除 `test/fixtures/`。`assets/brand-icons/*.png` 和 `ui/public/avatars/*.png` 是产品资产，属于冻结资产，**必须保留**。`docs/reviews/`、`docs/architecture/` 和 `scripts/arch-metrics.mjs` 可以随源码发布。

---

## 修复复审（R0-fix）

- 复审对象：`cacb199..6f6ff90`（8 个提交：`0a7631b`、`c4a4498`、`5ef3e0c`、`6bf1293`、`8339760`、`4cc3f93`、`86bb356`、`6f6ff90`）。PROGRESS 修复记录引用的 7 个提交号都存在。
- 方式：只读，全新上下文。没有改代码，没有提交，没有读取账号或凭证目录，也没有读取真实的 `~/.crane`。
- 代码零改动：`git diff --quiet cacb199..6f6ff90 -- src ui desktop test assets` 的退出码为 **0**。diff 只涉及 `docs/architecture/*`（7 个文件）和 `scripts/arch-metrics.mjs`。
- 指标：`node scripts/arch-metrics.mjs` 的 rc=0，运行前后 `git status` 不变。实测结果如下，与 METRICS.md 和 PROGRESS 中“修复后指标”逐项一致：
  - 最大文件 3256 / 2115 / 2688
  - >400 行 29 / 21 / 5 / **3**（合计 58）
  - CRLF 0，裸色 267 / 93，魔法圆角 1 / 6，轮次样式 6019
  - 重复条目 **33**（`grep -c '^| D-'` 也是 33）
  - 加 `--logs /workspace/crane/logs/R0` 时：960/956/0/4、75/561/1
  - 本轮没有重跑 `--deep`，madge/knip 数字沿用 R0 基线。
- 抽查修复新引入的 file:line，共约 70 处，全部 OK：
  - `launcher.cs` 868 行。
  - 侧栏快捷键：`UnifiedShell:76`、`ProjectSidebar:247,252`、`BotRosterSidebar:380-382`。
  - Ctrl+U 相关：`App:300`、`app-store:358`、`BotPoolModal:100`、`QuotaConsoleModal:1015`、`FlowDownKit:1053`。
  - D-31 共 5 套：`use-drawer-layer:14-16`、`TopBar:7-8,32`、`BotStage:53-54,735`、`layout:67-71`、`app-store:275-277,286-287,294`。
  - D-32：`CraneBotAvatar:685`、`BotWorkbench:126`、`BotRosterSidebar:1496,1776,1786,1838`、`avatar-hue:27`、`RoomStage:604,609,663,692`、`BrandIcons:89`、`FlowDownKit:278,324`、`r176.css:140-143`、`modes.css:385`、`r179.css:190`。
  - D-13 reduced-motion：`CraneBotAvatar:396,399,465`、`use-drawer-layer:53`、`idleEngine:117`、`BotMotionAvatar:251,256`。
  - D-16：`botFaceMark:575,587-592`、`bot-appearance:1,133`。
  - D-33 / P-07：13 处 UA 逐行 grep，取值与位置全部对上；`package.json:3` 为 0.10.1；`bot-views.mjs:397,694`。
  - MAP §3.2 V1–V7 与 A1 的 import 行：`bot-appearance:1`、`avatar-theme:2`、`deferred-delete:5`、`BotMentionMenu:3`、`BotPoolModal:13`、`AgentModeWorkspace:19`、`UnifiedComposer:23`、`StreamingMessage:4`。
  - 其他：`types.ts:33,223`、`place-popover:13`、`BotWorkbench:1091`、`app-store:162`（6 个模态布尔）、`layout:13` `crane_layout_v1`、`app-store:277,301-302`、`BotRosterSidebar:8,1159,1161-1163,1650`、`rb2-unified-shell.test:7`。
  - dialogRole 面板：`AgentWorkbench:926-928`、`CodeChrome:328-330`（文件在 `modes/agent/`）、`ProjectSidebar:496-498`、`BotRosterSidebar:825-827`、`BotWorkbench:112-114`。
  - `lib/bot-appearance:80,87,110,125`，`shots/R0/screens/index.md:13-15,21`，`/workspace/crane/tools/README.md`。
  - 计数复核：`usePopoverDismiss(` 11、`role="status"` 28、`presetId === "hermes"` 11。
  - D-12 §六：grep 命中的测试文件恰好是 13 个，与清单一致。逐文件 `it(`/`test(` 计数为 16/7/8/2/5/2/9/4/2/6/3/13/8，合计 **85**，与文档一致。

| ID | 结论 | 核对要点 |
| --- | --- | --- |
| S-01 | OK | 脚本 desktop 正则加了 `cs`；§5.5 改为 3 个，并写明口径和锁文件排除；METRICS 改为 58；R8-12 加入 launcher.cs 拆分或棘轮。实测 desktop=3。 |
| S-02 | OK | D-21 补全了 Ctrl+Shift+F ×3、Ctrl+N ×2、Ctrl+U 双重宣传，行号逐一核对无误；R2-01 范围和验收（每个组合键只有一个处理者、embedded 两态测试）可执行。 |
| S-03 | OK | 新增 §六，13 个文件、85 个用例，逐文件给出处置，计数核对无误；R1-13 验收按清单改写；D-16 和 R1-12 写明合并第二个前缀解析器；P-08 改为 13 个文件。 |
| S-04 | OK | D-31 的 5 套 media-query、D-32 的叠放 ×2 + 内联同色判定 + PersonaAvatar，行号全部对上；R1-20a 和 R1-32 的验收都是像素中性，❄ 文件只移不改。 |
| S-05 | OK | P-07、DEVIATIONS §9.7、D-33 三处一致，共 13 处、5 种取值，grep 无遗漏；R8-13 只声明真实身份，执行前以 P-07 决策为准。 |
| S-06 | OK | R1-18a 保留 CascadingMenu；删除动作移到 R1-18b2，并写明 `rb2-unified-shell.test.tsx:7` 的迁移。验收可执行。 |
| S-07 | OK | MAP §3.2 改为 V1–V7 边表，含 from、to、import 行和清零任务，另列 A1 放行项和机器规则；8 条 import 行逐一核对无误；R1-02 要求“恰好 7 条”，R1-12/27/28 引用对应的 V 编号。 |
| S-08 | OK | R7-03 按实测改写（不滚动，芯片被挤压遮挡），与 index.md:13-15 一致；验收用 4 张截图加包围盒探针。 |
| N-01 | OK | `:240` |
| N-02 | OK | 去掉了 `:33`，`:223` 的描述准确。 |
| N-03 | OK | `:13` |
| N-04 | OK | 11 / 28 / 11（含 `:1091`）/ 6 个布尔，实测全部一致；Top10、R5-01、R1-17a 已同步。 |
| N-05 | OK | PROGRESS 指向 frozen、screens 和 tools/README，三处路径都存在。 |
| N-06 | OK | `npx()` 在无 stdout 时记失败，`parseJson` 校验 JSON 结构，表格标“失败”，`process.exitCode=1`。R1-01 验收已沿用这套处理。（我没有复现伪造失败的场景，只读了代码。） |
| N-07 | OK（有残留） | 版本已锁定 `madge@8.0.0`、`knip@5.88.1`，MAP §6 同步。耗时说法仍不一致：脚本头注释写“约 25 s”，METRICS 写“约 30 s”，与 PROGRESS 所说“统一为约 30 s”不符。改一个数字即可。 |
| N-08 | OK | R1-09 去掉了 ❄，并写明不需要冻结像素对比。 |
| N-09 | OK | R2-08 约束 `crane_layout_v1` 及其 `code`/`bot` 子键，要求旧布局可读测试；行号 `layout:13`、`app-store:277,301-302` 核对无误。 |
| N-10 | OK | 拆为 R1-18b1/b2、R1-20a/b，并标明闭环组同轮完成。（小问题：R1-20b 把 `UnifiedShell.tsx:139` 算作 “dialogRole 面板”，但它是内联 `role="dialog"`，不是 `dialogRole` prop。验收“`dialogRole` 参数消失”不受影响。） |
| N-11 | OK | D-13 补齐 reduced-motion 判断 4 处，另外 2 处随 D-12 删除；收敛到 `usePrefersReducedMotion`。 |

### 新任务 R1-31（Magpie 定时器移除）专项核对
- 删除范围的行号都对：`server.ts:254`、`:259-265`、`:737-743`、`:3168`、`:3240-3244`；`magpie-usage.ts:58-61`、`:71-82`、`:174-218`、`:333-338`（CSV 增强调用，任务写 `:333-335`，实际是 `:336-338`，差 1–3 行，不影响执行）。验收 grep（`magpieTimer|runMagpieSync` = 0；magpie-usage.ts 中 `spawn` = 0，同时覆盖 `:8` 的 import）能完整覆盖：每次 `GET /api/usage` 都会触发 `getMagpieSyncView → discoverMagpieDataDir → spawnSync`，这条运行时 CLI 调用也会一并消除。
- **直接导入路径保留：OK。** 下面三条都不依赖定时器或 CLI，删除后仍可用：
  - `POST /api/usage/import-magpie`（`:733-748`，手动一次性）
  - `POST /api/pool/import-magpie`（`:847` 起，走 `syncMagpieUsage({file: <magpieDir>/usage.jsonl})`，`:970-971`）
  - CLI `crane usage import-magpie`（`cli.ts:305-316`，支持 `--file`）

  数据目录发现保留了 `CRANE_MAGPIE_DATA_DIR` 和 4 个固定候选目录，与 `profiles.ts:755-758` 的账号发现口径一致。`/api/pool/sync-magpie` 404 测试保持不变。
- **旧数据可读性：OK。**
  - `state/magpie-usage-sync.json` 的 `autoSync`、`fileSize`、`headHash`、`lastRouteId`、`totalImported` 都保持原样可读（`:97-114`），字段不删不改名。
  - 增量追尾和 `sourceId` 去重逻辑不变，旧账本中 `source:"magpie"` 的行不受影响，重复导入也不会重复计数。
  - 测试改写要求用例数不减；新增“旧 `autoSync=true` 状态启动后不建定时器、不起子进程”的测试。
- 建议补进 R1-31 的 nit（不阻塞）：
  - (a) 明确 `MagpieSyncView` 的 `binAvailable`、`autoSync` 两个字段**保留在 API 响应里**，恒为 `false`，因为 UI `QuotaConsoleModal.tsx:151-153` 读取它们，且硬规则要求数据格式只增不删。
  - (b) 删除 `magpie data` CLI 发现后，Magpie 数据放在非标准目录的用户不会再被自动探测到。应在任务和 UI 文案里写明替代办法：`CRANE_MAGPIE_DATA_DIR`、`magpieDir` 参数或 CLI `--file`。
  - (c) 去掉 CSV 成本增强后，新导入行的 `cost` 改走 `mapMagpieRecord` 的回退口径。旧行不受影响，这一点要在 PR 描述里写明。

### 结论
8 条 should-fix 全部修复。11 条 nit 中 10 条完全修复；N-07 只剩一处耗时数字不一致。代码零改动；指标可复现，并与文档一致；R1-31 保留了全部直接导入路径，不破坏旧数据可读性。spec §七 的 R0 退出条件（没有遗漏的超大文件和重复实现）现已满足。剩余的 4 个小问题（N-07 耗时数字、R1-20b 措辞、R1-31 的 a–c 补充、R1-31 行号差 1–3 行）可以带进 R1 任务池。

**VERDICT（R0）：PASS-WITH-NITS**，R0 达到退出条件，可以进入合并前 Verifier 六项门禁。
