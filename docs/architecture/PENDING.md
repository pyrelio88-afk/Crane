# 待用户确认的产品决策（R0）

> 每项写明冲突/现状证据（file:line）、可选方案与影响范围。未决定前，相关任务只做与决策无关的部分。

## P-01 Shell：窄应用栏 + Code/Bot 切换 vs 单一外壳无切换
- **新规格**（spec §四.1，SPEC.md:63）：“窄应用栏（Code/Bot 切换、收件箱、设置）→ 可折叠侧栏 → 带标签页的主区 → 细状态栏。宽度按模式记忆。”；R2 退出条件要求删除 UnifiedShell/TopBar/CodeChrome 中被替代部分（SPEC.md:241）。
- **用户上一版明确要求**（NEXT_AGENT_PROMPT.md:171-182）：“一个外壳、一个顶栏，无 Code/Bot 模式切换”；左侧单列固定顺序 Bot → 项目 → 群聊 → 会话，四段可折叠，一个搜索框，唯一 “+”，设置与算力舱合并为底部单一入口。
- **代码现状**：已按上一版实现。`UnifiedShell.tsx:14-19` 四段顺序；`:32-34` 注释 “RB2 — the one shell”；`App.tsx:296` 注释 “Ctrl+1 / Ctrl+2 used to switch modes; there are no modes now (selection drives the view)”；`App.tsx:357-366` 两个 stage 同时挂载，由选中对象决定显示。但 store 仍有 `mode`（`app-store.ts:102`），快捷键表把 “Code/Bot” 当模式描述（`FlowDownKit.tsx:1057`）。
- **冲突点**：(1) 是否恢复显式 Code/Bot 切换；(2) 若恢复，侧栏是按模式分两套列表，还是保留四段单列而切换只决定主区；(3) “宽度按模式记忆” 在无模式时如何定义（按选中对象类型？）。
- **可选方案**：A. 采用新规格：应用栏含 Code/Bot 切换，侧栏按模式显示（推翻上一版四段单列）；B. 保留单列四段 + 窄应用栏只放收件箱/设置/算力舱，“模式” 由选中对象推导，不提供手动切换；C. 应用栏提供切换，但切换仅是“过滤器”（单列中只显示对应两段），选中对象仍可跨模式。
- **影响**：R2-03、R2-04、R2-07、R2-08；`UnifiedShell`、`TopBar`、`AgentModeWorkspace`、`BotModeWorkspace` 结构。

## P-02 删除：进回收区还是直接删除
- 现状四种语义（DUPLICATES D-23）：Code 会话删除 → `src/memory.ts:350-360` 移入 `sessions-trash/`（有确认弹窗 `ProjectSidebar.tsx:616-624`，但**没有恢复 API/UI**）；Bot 删除 → UI 8 秒撤销（`lib/deferred-delete.ts:7`，`BotRosterSidebar.tsx:1726`）后 `src/bots.ts:710-720` 硬删除并 `rmSync` 派生会话文件；Bot 归档 → `bots.ts:703-704` `archivedAt`；角色删除 → `src/role.ts:573-581` 移入 `.deleted/`。NEXT_AGENT_PROMPT.md:222 要求回归 “删除到回收区”。
- 需决定：A. 统一回收区（所有对象软删，回收区可恢复/清空，保留期？）；B. 统一撤销窗口 + 硬删；C. 按对象分：会话/角色软删、Bot 撤销后硬删。
- 影响：数据格式只能加可选字段（硬规则）；回收区需新增 API 与 UI；R1-21（确认交互）与 D-02 收敛。

## P-03 同一会话在 Chat 与终端/TUI 之间切换
- 现状：外部 agent 以子进程非交互方式驱动并把事件映射为 Crane 会话事件（`src/runtimes/external.ts`，头注释 “T3 Code 的做法”）；执行选择只有 `pool` / `cli` 两种（`src/execution-selection.ts:1-14`）；终端是独立的 shell（`src/pty-host.ts:83`，按 `threadKey` 关联），与 agent 会话无共享状态。代码中无 “TUI” 实现。
- 方案：A. TUI = 在 PTY 中以交互模式启动同一 CLI 并用其 resume 能力接续同一会话（各 CLI 的 resume/会话 id 支持不同，需逐家核实），切回 Chat 时重新解析会话日志；B. TUI 只读镜像（PTY 显示 CLI 原始输出，输入仍走 Chat）；C. 不做切换，仅在设置中为每个 agent 选择 Chat 或 CLI（spec §四.11 已要求），会话创建后固定。
- 风险：会话事件日志一致性、审批/权限边界（TUI 中的工具调用绕过 Crane 审批）、账号隔离（CLI profile 目录）。
- 影响：R4-04、R6-07。

## P-04 Google 登录：应用内子窗口 vs 只允许系统浏览器一次跳转
- 规则：spec §三（SPEC.md:45）与 NEXT_AGENT_PROMPT.md:12 “Google 登录只允许一次系统默认浏览器 OAuth 跳转，不创建 Crane 自己的认证窗口”。
- 代码现状（已核实）：
  - Google OAuth URL（`accounts.google.com`，`bot-views.mjs:177,183-194` `isGoogleOAuthUrl`）**已经**交给系统浏览器：`bot-views.mjs:196-209` `createGoogleOAuthHandoff`（每次登录尝试只打开一次；带代理账号直接拒绝 `:200`），在登录窗口中由 `main.mjs:804-809`（登录 URL 本身就是 Google）、`:850-860`（popup）、`:881-887`（will-navigate / will-redirect）调用；Bot 页面中由 `bot-views.mjs:571,838,863-865,893-897,1176` 调用。系统浏览器完成后会话**不会**回到账号分区，UI 走 “粘贴 Cookie” 恢复（`lib/bot-pool.ts:97-99`，提示文案 `bot-views.mjs:211-215`）。
  - **仍存在 Crane 自建的认证窗口**：`main.mjs:832-836` 为平台账号登录创建独立 `BrowserWindow`（partition 隔离、代理隔离），平台登录页及其非 Google 的 OAuth/SSO（Microsoft、Apple、OpenAI 等，`bot-views.mjs:218-219` `OAUTH_HOST_RE`）以 “同分区子窗口” 打开（`main.mjs:868-871`，`bot-views.mjs:231-239` 注释）。
  - 内嵌窗口被 IdP 拒绝时检测并关闭（`bot-views.mjs:143-161` `identityProviderRefusal`，`main.mjs:873-880`），无 UA 伪装。
- 需决定：(1) 规则是否只针对 Google（现状已满足），还是要求所有平台登录都不得用 Crane 窗口；(2) Google 登录后会话如何回到账号分区（目前只能手工粘贴 Cookie，体验差）——是否接受；(3) 对 Antigravity 这类只能 Google 登录的平台，是否在 UI 上直接给出 “系统浏览器 + 导入会话” 路径。
- 影响：R6-06（账号接入面板）、硬规则审查项 A。

## P-05 头像风格：扁平无高光 vs 毛绒材质（仅记录，冻结规格优先）
- NEXT_AGENT_PROMPT.md:141 “头像扁平…不要高光、渐变或 3D 体积感”；同文件 2026-11-29 更新段（NEXT_AGENT_PROMPT.md:308-310）与 spec §二.1 冻结了毛绒材质（`ui/src/avatar/plushMaterial.ts`、`assets/plush/*.webp`，高光用 screen 混合）。
- 结论：按 spec 冻结规格执行，**不需用户再决策**；仅建议后续更新 NEXT_AGENT_PROMPT.md §3 删除过期描述（R9-03）。

## P-06 Magpie 用量定时同步是否属于“运行时依赖” ✅ 已修复（R1b / R1-31）
- 现状：`src/server.ts:254` `magpieTimer`；`:737-743` 用户开启 `autoSync` 时每 10 分钟 `runMagpieSync`；`:3242-3243` 启动时按已保存偏好恢复定时器；`src/magpie-usage.ts:58-60` 调用外部 `magpie` 可执行文件读取 CSV 成本（可选）。`/api/pool/sync-magpie` 已删除并有 404 测试（`test/objective-auditor.test.ts:84-85`）。
- 冲突：硬规则 “不得把 Magpie 用作网关、代理、中转或运行时依赖”；NEXT_AGENT_PROMPT.md §1 只允许 “一次性、直接导入”，并点名 “src/server.ts 中仍有 runMagpieSync、定时器及相关入口” 需要删除。
- 方案：A. 删除定时器与 CLI 调用，只保留用户手动触发的一次性导入（推荐，符合字面规则）；B. 保留可选定时同步（只读本机文件、不调用 CLI）。
- 影响：R8-11；`QuotaConsoleModal.tsx:1184,1205` 的迁移入口文案。
- **R0 修复轮决定（Orchestrator，按硬规则字面执行）**：取方案 A，不再等待用户决策。**R1b 已执行**：定时器与 CLI 调用删除，`autoSync` 字段可读不生效、API 恒 false。定时器与 `magpie` CLI 调用属于运行时依赖，作为硬规则修复提前到 **R1-31**（见 TASKS）；保留 `/api/usage/import-magpie`（按文件导入）与 `/api/pool/import-magpie`（`server.ts:847-990`，读取 Magpie 数据目录）两条一次性直接导入路径。R8-11 随之取消。

## P-07 显式 User-Agent 头（全部 13 处，一次决策）
- 代码中显式设置 `User-Agent` 的位置共 13 处、5 种取值（DUPLICATES D-33）：
  - `Crane/1.0`：`src/forge.ts:178`、`:240`、`:299`（GitHub/GitLab/Gitea API；GitHub 要求请求带 UA）。
  - `Crane/0.10.1`：`src/plugins/installer.ts:380`、`:570`，`src/plugins/registry.ts:696`（插件下载与注册表）；`src/providers/presets.ts:42`、`:43`、`:44`、`:45`（4 个 Kimi Code 预设的 `headers`，`:41` 注释说明供应商要求客户端保留真实 UA）。
  - `Crane/0.2`：`src/security/net.ts:206`（受控出网 fetch 的默认头，调用方 `opts.headers` 可覆盖）、`src/tools/zotero.ts:233`。
  - `Crane/1 (research check)`：`src/tools/roles.ts:178`（Crossref DOI 查询）。
  - 对照：`package.json:3` 版本 `0.10.1`。Bot 网页侧明确不改 UA（`desktop/electron/bot-views.mjs:397,694` 注释）。
- 判断：13 处都声明 Crane 自己的名字，**没有**冒充浏览器或其他客户端；问题是版本号硬编码且互相矛盾（1.0 / 0.10.1 / 0.2 / 1）。
- 需确认：硬规则 “不做 UA 伪装，不改写请求头” 是否允许这种 “声明真实身份” 的显式头。
  - A（推荐）：允许，但只能是真实身份；13 处统一引用一个从 `package.json` 版本生成的常量 `Crane/<version>`（可带括号注明用途，如 `(+research check)`），禁止任何模仿浏览器/第三方客户端的值。对应任务 R8-13。
  - B：一律不设显式 UA，使用 Node `fetch` 默认值（GitHub API 与 Kimi Code 可能拒绝请求，需逐家验证）。
- 影响：R8-13；硬规则审查项 A 的判定口径。
- **R8a 已按 A 执行（R8-13，ADR-0008）**：用户 2026-11-30 默认决定⑧「User-Agent 只用固定 Crane/<版本>」。`src/version.ts` 导出 `CRANE_USER_AGENT`，13 处全部改用；`tools/roles.ts` 保留 ` (research check)` 后缀；`security/net.ts` 调用方传入的头仍优先；本地网关转发号池请求不加 UA。测试 `test/r8-13-user-agent.test.ts`。
## P-08 Canvas 头像（BotMotionAvatar）删除确认
- 证据：组件生产调用方为 0（DUPLICATES D-12），knip production 口径其 24 个导出全部只被测试使用；spec §五.2 已授权 “确认没有调用方后删除”。
- 需确认的唯一事项：删除会改写 13 个测试文件（合计 85 个用例，数量保持不变；逐文件处置见 DUPLICATES §六）；是否接受用 SVG 等价断言替换 Canvas 专属断言。默认按 spec 执行（R1-13）。
- **R1d 处理方式（用户尚未明确回答，按规格默认执行）**：已删除 Canvas 组件与 `botMark3d.ts`、`botFaceMark.ts`。只改断言的依托对象（Canvas → SVG `CraneBotAvatar` 渲染结果、`AVATAR_GEOMETRY` 几何、共享待机引擎）。**数量不减，18 条 Canvas 专属契约按清单替换，待用户确认**：13 个文件 85→85 例（运行 97→102），原阈值能在 SVG 上成立的一律沿用原阈值（如心形宽高比/填充、sparkle 填充、眼距 ≥1.25 设备像素、眼对漂移 <6%、倾角 ≤22°、距边 ≥2%、亮暗对比 >1.8）。在 SVG 冻结几何上不存在或不成立的 18 条 Canvas 专属契约（r10/r14/r15 的 3D 倾斜范围与网格细分、Phong 光照；r177 的姿态包络、眼部缩放 ≥0.6、`plain.cy` 不变性、安全中心随倾角；r18 的小幅侧倾跟随与眼距比 >0.99、静止 shrink >0.97、两条漂移阈值；r8 的 128 px 常量；r17 的 6 角星与 sparkle/picker 常量；挤压时眼不动等）逐条列在 PROGRESS R1d“无法等价、已替换的 Canvas 专属断言”表（断言 / 为什么不成立 / 替换为），每条都有能失败的 SVG 断言替换；请用户逐条确认是否接受。若用户不接受，可在不动生产代码的前提下单独回退测试改写。

## P-09 测试口径中的 `test/e2e/**`
- `package.json` `test:core` 只跑 `test/*.test.ts`，`test/e2e/`（如 `r6-capabilities.test.ts` 2124 行、`isolation-migration.test.ts` 1467 行）不在任何门禁中。需确认这些 e2e 是否应进入门禁（会改变 “测试数量” 基线）。

## P-10 头像小尺寸说话 + 眨眼挤压贴边（R1g 复审 S-2，待产品确认）
- 现状：DEVIATIONS §10.2。2% 内缩只对稳态包络（呼吸 × 思考摆动）成立；叠加说话 ±1.5% 与眨眼 +1% 后，flower@30 −0.17%、star@30 0.77%、drop@30 1.82%、clover@30 1.94%、flower@56 1.58%。冻结引擎（`idleEngine.ts`）与冻结几何既有行为，Builder 不得改值，也不应降阈值。
- 已做：r18 特征测试把名单与 ≥ −0.5% 下限写成固定期望，任何变化都会失败。
- 需确认：A. 接受现状（亚像素，30px 下约 0.05px；默认）；B. 产品决定调整冻结资产（引擎挤压振幅、小尺寸 fit 或形状几何），随后按新值更新特征测试与 2% 契约范围。
- 影响：冻结资产；`r18-avatar-svg-edge.test.ts`。

## 用户已决策（2026-11-29 04:20 CST）
- **P-01 已定**：保留单一外壳，不加 Code/Bot 切换，Code 与 Bot 统一在一个页面。规格 §四.1 的「窄应用栏 Code/Bot 切换」改为：应用栏只保留收件箱、设置等全局入口，无模式切换；宽度按对象类型（Bot/项目/群聊/会话）记忆。R2 按此执行。
- **P-02 已定**：所有删除统一进入可恢复的回收区（Code 会话、Bot、角色等），不再直接硬删。实施归入 R2/R5 的删除流程任务。

## 用户已决策（2026-11-30，侧栏结构；原话见 `/workspace/crane/decisions/user-decisions.md`）
- **P-01 细化（13:21 → 14:15，以最后为准）**：界面上不分 Code / Bot，侧栏行统一为「对话」、按头像区分对象；存储层仍分开。侧栏自上而下 **Bot → 项目 → 群聊 → 最近**，Bot 是与另外三个同样式的分区（区头 + 折叠 + 「+」），在项目之上（14:15 取代 14:06 的横向头像条）。R2a 已按此实现（ADR-0007，TASKS R2-03 P0+P1）。

## P-11 统一侧栏与 mock 的细节取舍（R2a，**已决定**，2026-11-30 15:05）
- 依据：用户授权「UI 由我方主导」后按 mock 自行决定，原话记录见交接包 `docs/decisions/user-decisions.md`（`/workspace/crane/handoff/Crane-handoff-20261130/docs/decisions/user-decisions.md`，2026-11-30 15:05 条）。证据：`/workspace/crane/shots/R2a-fix/DIFF.md`。
- 决定：(1) Bot 行头像旁的 12 px 平台品牌标记**保留**（冻结规则：官方品牌图标放在名字前、不叠在头像上；mock 后续补上）；(2) 空分区只留区头，不显示「还没有…」文字（按 mock）——**已完成**（R2a 复审修复轮，mock ⑧）；(3) 行尾同时显示时间与状态点、空闲为空心圆（按 mock）——**已完成**（R2a 复审修复轮，mock ③；复审 2 N-10 把空心圈对比度提到 ≥3:1）。
- 影响：无待办；其余 mock 差距按 TASKS R2-03 P2（到期 R2b）。
