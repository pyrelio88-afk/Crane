# Crane 模块地图（R0 基线：`r-base` = `cc4f1ce`）

> 本文件只陈述 r-base 时代码里**实际存在**的结构与依赖方向，每条事实附 `file:line`。
> 依赖图由 madge@8.0.0 生成（命令见 §6），原始输出存放在仓库外 `/workspace/crane/logs/R0/arch/`（`madge-src.json`、`madge-ui.json`、`madge-src.txt`、`madge-ui.txt`）。
> 行号以 r-base 为准；后续轮次改动后请重新生成（`node scripts/arch-metrics.mjs --deep`）。

## 0. 总览

| 区域 | 位置 | 规模（r-base） | 运行方式 |
| --- | --- | --- | --- |
| Core 服务端 | `src/` | 110 个源文件，41 239 行；顶层 57 个文件 + 10 个子目录 = 67 个顶层模块 | Node ≥22.6 原生 strip-types（`package.json` `start`） |
| 前端 | `ui/src/` | 非测试 TS/TSX 27 619 行（含 `generated/brand-icons.ts` 119 行）；样式 6 019 行（9 个 styles 文件）+ 151 行组件 CSS；测试 59 个文件 | React 19 + Vite + Tailwind v4 + zustand |
| 桌面壳 | `desktop/electron/` | `main.mjs` 1 047 行、`bot-views.mjs` 1 331 行、`preload.cjs` 53 行 | Electron 主进程 |
| 测试 | `test/*.test.ts`（node:test，test:core）、`test/vitest/*.test.ts` + `ui/src/__tests__`（vitest，test:ui） | test:core 960；test:ui 75 文件（16 + 59） | — |

依赖总方向（观测）：`cli.ts → server.ts → engine.ts → {领域模块}`；`ui/src` 通过 HTTP/SSE 调 Core，另有 3 处**类型**直接 import 服务端源码（§4.3）。

---

## 1. Electron 主进程（`desktop/electron/`）

### 1.1 启动与加载 UI
1. `main.mjs:316-322`：用 `utilityProcess.fork(src/cli.ts, ["serve","--desktop",…,"--port","7788"])` 启动 Core，`execArgv` 为 `--experimental-strip-types`；一次性密钥经环境变量 `CRANE_DESKTOP_SECRET` 传入（`main.mjs:312-313`）。
2. `main.mjs:369-375`：`POST /api/desktop/bootstrap` 换取 `crd_` 桌面令牌，再 `POST /api/devices/pair` 取一次性配对码，返回 `http(s)://127.0.0.1:<port>/#pair=<code>`。
3. `main.mjs:387-406`：创建主 `BrowserWindow`（`contextIsolation`/`sandbox: true`，preload 为 `preload.cjs`），`main.mjs:484` `win.loadURL(url)`。
4. UI 静态文件**由 Core 提供**：`src/server.ts:53` `UI_DIST_DIR = ../ui/dist`，`src/server.ts:419-426` 存在 `ui/dist/index.html` 时直接回送 dist 文件（index.html `no-cache`）。Electron 不使用 `loadFile`。
5. 导航护栏：`main.mjs:463-473` 新窗口一律 `deny`，https 交给 `shell.openExternal`；顶层导航只允许 Core 源。
6. 渲染进程崩溃自动重载：`main.mjs:413-439`。

### 1.2 IPC 面（`preload.cjs` → `ipcMain.handle`）
`main.mjs:637-942` 注册 `crane-desktop:*`：手机访问、主题、缩放、Bot WebContentsView（mount/bounds/hide/navigate/reload/history/pin/hibernate/下载/权限/会话导入）、**Bot 账号登录窗口**（`main.mjs:784-934`）、PTY（`main.mjs:937-941`）、退出（`:942`）。

### 1.3 快捷键在 Electron 中的路径
- `main.mjs:440-462` `before-input-event` **只拦截** F11、`Mod+=/+/-/0`（缩放）、`Mod+R`（重载）。
- Windows/Linux：`main.mjs:559-560` `Menu.setApplicationMenu(null)`，没有菜单加速键。macOS：`main.mjs:554-558` 只有 about/phone/quit、Edit、View（全屏与缩放 role）。
- 结论：`Ctrl+B`、`Ctrl+J`、`Ctrl+Shift+P`、`` Ctrl+` `` **不被 Electron 消费**，原样进入渲染进程 `keydown`（§3.6）。主进程无 `globalShortcut`。

### 1.4 桌面壳中与 Core 重复的实现（详见 DUPLICATES）
`desktop/electron/pty-host.mjs` 与 `src/pty-host.ts`、`desktop/electron/redact.mjs` 与 `src/security/redact.ts`、`desktop/electron/proxy-policy.mjs:8` 与 `src/bot-accounts.ts:348`。

---

## 2. 服务端 `src/`

### 2.1 分层约定（R0 提议；R8-02 起由 dependency-cruiser 强制，定义在 `scripts/arch/layers.cjs`）

| 层 | 含义 | 成员 |
| --- | --- | --- |
| L0 基础 | 纯类型/纯函数/安全与文件系统原语，不依赖上层 | `types.ts`、`types/*`（R8-01 叶子类型：memory/session/routing/ego，只许依赖自身）、`frontmatter.ts`、`qr.js`、`security/*`（含 R8a 补归层的 `security/credential-reset.ts`、`security/reset-confirmation.ts`）、`execution-selection.ts`、`room-talk.ts`、`roles/*`、`platform/*`、`changelog.ts`、`deploy.ts`、`tls.ts`、`fs/*`（R8-06 `fs/atomic.ts`；A9 `fs/profile-dir.ts` CLI 配置目录一账号一目录判定，只依赖 path）、`version.ts`（R8-13）、`filing.ts`（R2a 可选归档字段校验，零依赖）、`http-status.ts`（RB1 BC-01 HTTP 错误状态码收窄，零依赖）、`local-date.ts`（RB1 BC-11 用户本地日期，零依赖）、`store-guard.ts`（RB1 BC-10 存储文件损坏时备份并拒绝覆盖，只依赖 fs 与 `http-status.ts`）、`vendor-error.ts`（RB3 BL-12/BL-10 上游 HTTP 200 错误体识别与厂商码映射，只依赖 `types.ts`、`http-status.ts`、`security/redact.ts`）、`model-match.ts`（M2 模型名兼容归一化与响应模型粘性观测，零依赖）、`context-window.ts`（RB3 BL-16 渠道/Bot Key 可选上下文窗口的统一校验，零依赖）、`reply-timeout.ts`（QA1 NT-F7 网关/Bot 整次回复时长上限的取值校验，零依赖）、`http-io.ts`（BX-S03/S14：JSON 请求体读取〔超限回 413 不断连〕与 SSE 响应积压守卫〔单帧可超上限、按累计积压断开〕，从 server.ts 移出，只依赖 node:http 类型）、`zhipu-quota.ts`（LV-R08/LV-C09：智谱编程套餐额度/套餐错误码 1308–1321 → 号池类别、北京时间重置时刻、中文报错，只依赖 `vendor-error.ts` 与 `security/redact.ts`）、`stable-tools.ts`（提示缓存友好的工具列表：按名排序、schema 键排序、描述行尾统一，从 accounts.ts 原样移出，零依赖）、`token-estimate.ts`（LV-R06：粗略 token 估算，自 `context.ts` 移出供号池对中断回合估算用量，避免 context→accounts 成环；只依赖 `types.ts` 的类型） |
| L1 存储/领域 | 落盘数据与领域状态 | `session.ts`、`session-recovery-index.ts`、`memory.ts`、`settings.ts`、`vault.ts`、`bots.ts`、`bot-accounts.ts`、`bot-delivery.ts`、`bot-compute.ts`、`projects.ts`、`role.ts`、`role-cards.ts`、`permissions.ts`、`usage.ts`、`quota-store.ts`、`provider-instances.ts`、`profiles.ts`、`automations.ts`、`snapshots.ts`、`worktrees.ts`、`auth.ts`（设备令牌）、`home-init.ts`、`home-lease.ts`、`pool-guard.ts`（RL1 专属代理 fail-closed 判定）、`pool-marks.ts`（RL1 凭证身份标记） |
| L0 基础 | 纯类型/纯函数/安全与文件系统原语，不依赖上层 | `types.ts`、`types/*`（R8-01 叶子类型：memory/session/routing/ego，只许依赖自身）、`frontmatter.ts`、`qr.js`、`security/*`（含 R8a 补归层的 `security/credential-reset.ts`、`security/reset-confirmation.ts`）、`execution-selection.ts`、`room-talk.ts`、`roles/*`、`platform/*`、`changelog.ts`、`deploy.ts`、`tls.ts`、`fs/*`（R8-06 `fs/atomic.ts`）、`version.ts`（R8-13）、`filing.ts`（R2a 可选归档字段校验，零依赖）、`http-status.ts`（RB1 BC-01 HTTP 错误状态码收窄，零依赖）、`local-date.ts`（RB1 BC-11 用户本地日期，零依赖）、`store-guard.ts`（RB1 BC-10 存储文件损坏时备份并拒绝覆盖，只依赖 fs 与 `http-status.ts`） |
| L1 存储/领域 | 落盘数据与领域状态 | `session.ts`、`session-recovery-index.ts`、`memory.ts`、`settings.ts`、`vault.ts`、`bots.ts`、`bot-accounts.ts`、`bot-delivery.ts`、`bot-compute.ts`、`projects.ts`、`role.ts`、`role-cards.ts`、`permissions.ts`、`usage.ts`、`quota-store.ts`、`provider-instances.ts`、`profiles.ts`、`automations.ts`、`snapshots.ts`、`worktrees.ts`、`auth.ts`（设备令牌）、`home-init.ts`、`home-lease.ts`、`pool-guard.ts`（RL1 专属代理 fail-closed 判定）、`pool-marks.ts`（RL1 凭证身份标记）、`bot-turn.ts`（RB2 原生 Bot 回合终态与模型上下文标记，依赖 `session.ts`，ADR-0010）、`worktree-cwd-scope.ts`（QA1 NT-SEC-08 worktrees API 的 cwd 只许落在已登记工作区内，只依赖 fs/path）、`bot-fields.ts`（Bot 重命名校验：非空、长度、不重名；Bot 预算校验，从 bots.ts 移出，纯函数）、`turn-review.ts`（iter-1203：Code 回合结束后的只读规则审查器，按本轮工具调用/结果核对回复里的完成声明，只依赖 `session.ts` 的类型）、`turn-review-model.ts`（iter-1203 补漏：审查器的可选模型复核层——设置 state/reviewer.json、复核输入、结论合并〔存疑不可被放宽〕、超时回退、每回合缓存；模型调用由调用方注入，只依赖 `turn-review.ts`、`session.ts` 的类型与 `fs/atomic.ts`）、`thread-flags.ts`（侧栏每线程 ThreadFlags/ThreadMarks，云栖台迭代从 rooms.ts 原样移出）、`vault-bots.ts`（iter-1203 P0-3：Bot「号池」来源读取的号池视图，渠道须逐个放行）、`vault-pins.ts`（iter-1203 P0-1/2：钉凭据 id 形状、`prov#cred` 与 `provider/model#cred` 拆分，纯函数）、`pool-health.ts`（iter-1203 P0-5：角色/网关/Bot 共享的凭据健康 pool-health.json）、`room-migration.ts`（iter-1203 群聊并入项目：启动时把旧群聊归到项目下〔无项目 → 默认项目「群聊（已迁移）」〕，幂等，meta 备份到 rooms-backup-iter1203/，可回滚；只依赖 fs/path、`fs/atomic.ts` 与 `projects.ts` 的类型）、`session-cache.ts`（BX-S09：引擎常驻会话表的 LRU，只淘汰不在运行、无订阅、无待审批的会话，只依赖 `session.ts` 的类型）、`room-files.ts`（iter-1203 会话层修复 BX-R01–R11：群聊 meta/记录的磁盘层——坏 meta 逐个跳过、撕裂尾行安全追加、含回收区的成员会话索引、删除/还原成对搬移失败回滚；从 rooms.ts 移出，只依赖 fs/path 与 `fs/append-line.ts`）、`room-cache.ts`（BX-P08：群聊记录内存表的 LRU，只淘汰空闲〔无进行中轮次/讨论、无订阅〕的条目，零依赖） |
| L2 执行 | 模型/工具/运行时/路由 | `providers/*`、`runtimes/*`、`tools/*`（含 R8-01 `tools/workspace-path.ts`）、`accounts.ts`、`routing.ts`、`context.ts`、`vision.ts`、`mcp.ts`、`skills.ts`、`instructions.ts`、`quota-aggregator.ts`、`pty-host.ts`、`net/*`、`plugins/*`、`ego.ts`、`video.ts`、`video-media.ts`、`handoff.ts`、`credentials.ts`、`forge.ts`、`pool-plugin-test.ts`（经插件宿主发一次真实请求，依赖 `plugins/host-worker.ts`）、`pool-reset.ts`（RB1 BC-03 重置号池健康，依赖 `accounts.ts`、`pool-marks.ts`）、`pool-rest.ts`（BX-C02/C04/C11 失败休息与成功恢复规则，自 `accounts.ts` 拆出，依赖 `pool-health.ts`、`pool-marks.ts`、`routing.ts`；LV-R08 按厂商给出的重置时刻休息、LV-C06 冷却中文说明）、`context-limits.ts`（LV-C07/LV-C08：上下文窗口〔按渠道 / 路由组 / 钉住的执行渠道〕、用户配置窗口与超窗错误、压缩摘要的输出预算与重试判定，自 `context.ts` 拆出，依赖 `accounts.ts`、`types.ts`、`execution-selection.ts` 的类型）、`mcp-stdio.ts`（BX-P01/P04：MCP stdio 传输——独立进程组，关闭/崩溃/退出整组清理〔Windows taskkill /T〕，单行上限；自 `mcp.ts` 拆出，依赖 child_process 与 `types.ts` 的类型） |
| L3 编排 | 角色、群聊、Bot 运行 | `engine.ts`、`rooms.ts`、`room-mcp.ts`、`hermes-bots.ts`、`botark-*.ts`（含 `botark-leveldb-log.ts`、`botark-migrator.ts`）、`bot-workspace-archive.ts`、`magpie-usage.ts`、`room-compute.ts`（iter-1203 P0-4：群聊成员「本群算力」校验） |
| L4 接口 | 对外协议 | `server.ts`（HTTP/SSE，UI 与手机）、`gateway/*`（OpenAI 兼容本地网关，含 `gateway/candidates.ts`、`gateway/token.ts`）、`channels/*`（IM 频道）、`cli.ts`、`crash-guard.ts`、`bot-pool-routes.ts`（iter-1203 P0-3：Bot 号池来源的绑定校验、放行与一键迁入）、`turn-review-route.ts`（iter-1203 补漏：审查路由与审查器设置路由，模型复核经角色号池调用、用量记入账本）、`project-delete.ts`（iter-1203 用户 12-04：删除项目连同其中会话进回收区〔群聊 → rooms-trash、Code 会话 → sessions-trash、Bot 派生会话 → bots-trash〕、删除前清单、按清单整体还原）、`rooms-cli.ts`（iter-1203 补漏：`crane rooms rollback-migration / migrate / migration-status`，持 home 租约、在 Crane 构造前执行）、`shutdown-signals.ts`（BX-S04：`crane serve` 收到 SIGTERM/SIGINT〔Windows 加 SIGBREAK〕时走与 /api/shutdown 相同的 shutdown()，再次收到或超时则立即退出，零依赖） |

规则（`.dependency-cruiser.cjs`）：`src-layer-l0-no-upward` … `src-layer-l3-no-upward`（Ln 不得 import 更高层，type-only 与内联 `import()` 也算）；`src-types-leaf-only`；`src-layer-unassigned`/`-target`（未归层文件一律报错，`test/r8-02-layers.test.ts` 另校验每个文件恰好一层）。
R8-02 落地时的现存违规 22 条登记在 `scripts/arch-baseline.json` `dependencies.knownViolations`（只减不增），按来源：
- L1→L2：`role.ts`（→ accounts/routing/tools/index/runtimes/catalog/providers/presets）、`vault.ts`（→ accounts/routing/vision/providers/presets）、`bot-compute.ts`（→ tools/index/runtimes/external/runtimes/catalog/providers/presets）、`profiles.ts`（→ runtimes/catalog/providers/presets）、`home-init.ts`（→ accounts/providers/presets）、`provider-instances.ts`（→ runtimes/catalog）、`usage.ts`（→ accounts，type-only `AttemptRecord`）、`session.ts`（→ routing，内联类型 `RouteTrace`）；
- L3→L4：`engine.ts` → `gateway/server.ts`、`gateway/scheduler.ts`。
这些是“目录/预设/指纹工具放在 L2 却被 L1 用”的归属问题，清理见 TASKS R8-15。

### 2.2 顶层 57 个文件

列：行数 / 静态依赖出度 / 入度（谁 import 它）。入度来自 `madge-src.json`。

| 模块 | 行 | 出/入 | 职责 | 公开接口（主要导出） | 层 | 被谁依赖 |
| --- | ---: | --- | --- | --- | --- | --- |
| accounts.ts | 802 | 8/9 | 角色号池：多 key 轮转、冷却、失败切换、尝试记录 | `AccountPool`、`PoolError`、`classify`、`coolUntilOf`、`keyFingerprint` | L2 | context, engine, gateway/server, home-init, role, runtimes/index, usage, vault, video |
| auth.ts | 216 | 0/35 | 设备令牌与配对码；**同时承载通用 `writeJsonAtomic`（`auth.ts:29`）**，因此入度 35 | `DeviceStore`、`writeJsonAtomic`、`isLoopback` | L1（实际被当作 L0 工具） | 35 个文件 |
| automations.ts | 241 | 1/2 | 定时任务（每个自动化固定对话 `auto-<id>`） | `Automations`、`nextRun` | L1 | engine, server |
| bot-accounts.ts | 353 | 3/2 | Bot 平台账号池（与 Code 号池隔离）：登录预留、完成、粘贴凭据、代理绑定 | `BotAccountStore`、`partitionForBotAccount`、`decideMountProxy` | L1 | engine, server |
| bot-compute.ts | 747 | 7/3 | Bot 专用 API 凭据（`secrets/bot-runtime-credentials.json`）与运行绑定、订阅 CLI 能力 | `BotComputeCapabilities` 等 | L1 | bots, engine, server |
| bot-fields.ts | 36 | 1/1 | Bot 可改字段校验：用户重命名（非空、≤120 字、忽略大小写不重名，导入不走此校验）与预算 | `validBotName`、`validateBotBudget` | L1 | bots |
| bot-delivery.ts | 264 | 0/2 | Bot 消息投递状态 JSONL（崩溃截断恢复） | `BotDelivery`、`DeliveryStatus` | L1 | engine, server |
| bot-turn.ts | 76 | 1/1 | RB2：Bot 回合 done 标记（contextDropFrom）、崩溃未结束回合收尾、清空写 compaction(reset)、sid 推导、本回合是否已跑工具（评审 S-1） | `botSessionId`、`closeOpenBotTurn`、`settleBotTurn`、`resetBotContext`、`botTurnRanTools` | L1 | engine |
| bot-workspace-archive.ts | 104 | 3/1 | Bot 工作区导出/打开 | `exportBotWorkspace`、`openBotWorkspace` | L3 | server |
| botark-leveldb-log.ts | 168 | 0/1 | LevelDB 日志解析（BotArk 迁移） | `readLevelDbManifest` | L3 | botark-migrator |
| botark-migrator.ts | 639 | 4/2 | 发现并导入 BotArk 账号/Bot/群聊 | `discoverBotArkData`、`applyBotArkDiscovery` | L3 | bot-workspace-archive, server |
| bots.ts | 1069 | 4/6 | Bot 记录、平台预设 `PLATFORM_BOT_PRESETS`（`bots.ts:120-128`）、网络模式、外观字段校验（`bots.ts:17-32`） | `BotStore` 等 | L1 | bot-accounts, bot-workspace-archive, botark-migrator, engine, hermes-bots, server |
| changelog.ts | 22 | 0/1 | 读取 CHANGELOG 最新版本 | `latestRelease` | L0 | server |
| cli.ts | 392 | 12/0 | 入口：`serve`/`chat`/`usage` 等子命令 | — | L4 | （入口） |
| context.ts | 577 | 6/3 | token 估算、窗口、压缩、长输出落盘 | `estimateTokens`、`spillOutput` 等 | L2 | engine, runtimes/agent, runtimes/index |
| crash-guard.ts | 51 | 1/1 | Core 进程兜底 | `installCrashGuard` | L4 | cli |
| credentials.ts | 49 | 1/1 | 角色凭据来源视图 | `credentialsView` | L2 | engine |
| deploy.ts | 57 | 0/1 | 监听地址/公开 URL 解析 | `resolveServeNetwork` | L0 | cli |
| ego.ts | 140 | 1/5 | ego-lite 浏览器集成 | `EgoSpaces`、`egoStatus` | L2 | engine, runtimes/index, server, tools/browser, types |
| engine.ts | 3232 | **57**/4 | 总编排 `Crane` 类与 `Agent`：角色、会话、审批、队列、Bot、群聊、网关、插件 | `Crane`、`Agent`、`RUNTIMES` | L3 | bot-workspace-archive, cli, rooms, server |
| execution-selection.ts | 34 | 0/7 | 执行选择（pool / cli）解析 | `parseExecutionSelection` | L0 | 7 个；**ui 也直接 import 其类型** |
| forge.ts | 343 | 0/2 | GitHub/GitLab/Gitea PR 与 Issue | `ForgeClient` | L2 | engine, server |
| frontmatter.ts | 80 | 0/2 | 最小 YAML front matter | `splitFrontmatter` | L0 | engine, skills |
| handoff.ts | 92 | 1/1 | 切换模型/账号时的交接摘要 | `HandoffCompactor` | L2 | engine |
| hermes-bots.ts | 282 | 6/1 | Hermes 原生会话 SSE | `HermesBots` | L3 | engine |
| home-init.ts | 306 | 6/1 | `~/.crane` 初始化与旧格式迁移 | `prepareHome`、`migrateLegacyHome` | L1 | cli |
| home-lease.ts | 75 | 0/1 | 数据目录独占租约 | `acquireHomeLease` | L1 | cli |
| instructions.ts | 77 | 0/1 | AGENTS.md/CLAUDE.md 链 | `loadInstructions` | L2 | engine |
| magpie-usage.ts | 391 | 3/2 | Magpie 用量一次性直接导入（只读 `usage.jsonl`，可增量；R1b 起不定时、不调用 `magpie` CLI） | `syncMagpieUsage` | L3 | cli, server |
| mcp.ts | 703 | 5/3 | 零依赖 MCP 客户端 | `McpClient` | L2 | engine, room-mcp, types |
| mcp-stdio.ts | 196 | 1/1 | BX-P01/P04：MCP stdio 传输——独立进程组，close/崩溃/Crane 退出整组清理（Windows `taskkill /T`）；stdout 单行上限 | `McpError`、stdio 传输 | L2 | mcp |
| memory.ts | 370 | 3/4 | 角色长期记忆与会话列表（删除进 `sessions-trash/`，`memory.ts:350-360`） | `Memory` | L1 | engine, runtimes/index, server, types |
| permissions.ts | 241 | 2/7 | 权限规则匹配 | `evaluate`、`RulesFile` | L1 | engine, role, server, session, skills, types, … |
| profiles.ts | 1104 | 3/8 | 外部 CLI 多账号 profile、Magpie 网关检测（`profiles.ts:797`） | `provisionCliProfile`、`isLocalMagpieGateway` | L1 | 8 个 |
| projects.ts | 215 | 2/1 | 项目存储 | `ProjectStore` | L1 | engine |
| provider-instances.ts | 936 | 8/3 | CLI/ACP 实例存储、租约、冷却 | `ProviderInstanceStore` | L1 | engine, gateway/server, quota-aggregator |
| pty-host.ts | 276 | 0/1 | 每线程持久 shell（5 000 行回滚、文件链接提取） | `PersistentPtyHost` | L2 | engine |
| qr.js | 262 | 0/1 | 零依赖 QR 编码 | （副作用 `globalThis.CraneQR`） | L0 | cli |
| quota-aggregator.ts | 658 | 7/2 | 统一额度快照、按厂商分段、租约与失败切换 | `QuotaAggregator`、`NoIdleAccountError` | L2 | engine, tools/delegate |
| quota-store.ts | 98 | 1/5 | 额度快照落盘 `state/quotas.json` | `QuotaStore` | L1 | engine, provider-instances, quota-aggregator, routing, server |
| role-cards.ts | 66 | 2/1 | 对话角色卡 | `RoleCards` | L1 | engine；**ui 直接 import 其类型** |
| role.ts | 895 | 10/3 | 角色加载/保存/继承/编辑白名单 | `loadRoles`、`saveEditableRole` | L1 | engine, role-cards, server |
| room-mcp.ts | 93 | 6/1 | 群聊 MCP | `RoomMcp` | L3 | engine |
| room-talk.ts | 100 | 0/1 | 群聊护栏与停因（纯函数） | `loopCheck`、`stopLine` | L0 | rooms |
| rooms.ts | 817 | 4/2 | 群聊：轮数上限、讨论、最终交付 | `Rooms`、`ROOM_MAX_ROUNDS` | L3 | botark-migrator, engine |
| room-cache.ts | 36 | 0/1 | BX-P08：群聊记录内存表 LRU，只淘汰空闲条目（无进行中轮次/讨论、无订阅） | `IdleLru` | L1 | rooms |
| routing.ts | 596 | 2/6 | 会话粘性、路由组、额度感知排序 | `validateRouting` 等 | L2 | accounts, engine, role, session, types, vault |
| server.ts | 3256 | 35/1 | HTTP + SSE 全部路由（单函数 if 链）、UI 静态文件（Magpie 定时同步已于 R1b 删除） | `startServer` | L4 | cli |
| session-recovery-index.ts | 160 | 1/2 | 会话恢复索引 | `SessionRecoveryIndex` | L1 | engine, session |
| session.ts | 442 | 7/10 | 会话事件日志（JSONL、单调 id） | `SessionLog` | L1 | 10 个 |
| settings.ts | 149 | 1/2 | 共享 UI 偏好 | `SettingsStore` | L1 | home-init, server |
| skills.ts | 284 | 3/1 | SKILL.md 渐进披露 | `SkillRegistry` | L2 | engine |
| snapshots.ts | 227 | 1/1 | 隐藏 git 检查点 | `Snapshots` | L1 | engine |
| room-migration.ts | 133 | 3/2 | 群聊并入项目：旧群聊 meta 归到项目（默认项目「群聊（已迁移）」）、备份、回滚（回滚即写「不再迁移」标记 state/rooms-migration-off.json）；记录与成员/算力/回收区原样保留 | `migrateRoomsOnStartup`、`migrateRoomsIntoProjects`、`rollbackRoomsIntoProjects`、`resumeRoomMigration`、`roomMigrationStatus` | L1 | engine, rooms-cli |
| room-files.ts | 157 | 2/1 | 群聊磁盘层（BX-R01–R11）：meta 校验读取与坏文件跳过、撕裂尾行追加与最大 id、含回收区的成员会话索引、成对搬移失败回滚、末条记录反向读取 | `readRoomMeta`、`readRoomMetas`、`memberSessionKeys`、`readTranscript`、`appendTranscript`、`moveTogether`、`lastRoomEntry` | L1 | rooms |
| thread-flags.ts | 69 | 3/1 | 侧栏每线程状态：置顶/栖/分组（threads.json）与消息盖章（marks.json）；云栖台迭代从 rooms.ts 原样移出（rooms.ts 仍转出） | `ThreadFlags`、`ThreadMarks` | L1 | rooms |
| tls.ts | 75 | 0/1 | 局域网自签证书 | `ensureCert` | L0 | cli |
| token-estimate.ts | 27 | 1/2 | LV-R06：粗略 token 估算（自 context.ts 移出，供号池给中断回合估算用量，避免成环） | `estimateTokens` 等 | L0 | accounts, context |
| turn-review.ts | 153 | 1/2 | 审查器（规则版，iter-1203）：Code 回合结束后只读核对回复里的完成声明与本轮工具证据，给出 已核验/未核验/存疑 | `reviewTurn`、`REVIEWER_BRIEF` | L1 | turn-review-route, turn-review-model |
| turn-review-model.ts | 150 | 3/1 | 审查器模型复核层（iter-1203 补漏，默认关闭）：规则判 未核验/存疑 时只读复核（无工具），结论合并（存疑不放宽）、超时/失败回退、每回合缓存 | `runModelReview`、`mergedVerdict`、`readReviewerSettings` | L1 | turn-review-route |
| zhipu-quota.ts | 47 | 1/1 | 智谱额度/套餐错误码（LV-R08/LV-C09）：1308/1310/1316–1321 休息到北京时间重置时刻、1309/1314/1315 停用 Key、1311 模型不支持、1313 限流，中文报错 | `zhipuFailure` | L0 | accounts |
| stable-tools.ts | 31 | 0/1 | 提示缓存友好的工具列表（从 accounts.ts 原样移出，accounts.ts 转出） | `stableTools`、`sortKeys`、`tidyText` | L0 | accounts |
| context-limits.ts | 103 | 3/1 | 上下文窗口与压缩预算（LV-C07/LV-C08，从 context.ts 移出，context.ts 转出）：按钉住的执行渠道判定窗口、配置窗口、超窗错误、摘要预算与重试 | `smallestWindow`、`configuredWindow`、`ContextOverflowError`、`CompactionFailedError` | L2 | context |
| turn-review-route.ts | 60 | 3/1 | 审查路由 `GET …/review` 与 `GET/PUT /api/reviewer`；模型复核经角色号池（会话的执行选择或设置里的审查模型），用量带会话 id 记账 | `turnReviewRoute`、`reviewerSettingsRoute` | L4 | server |
| project-delete.ts | 128 | 4/1 | 删除项目连同会话（iter-1203，用户 12-04 取代 BX-R09 的退回「最近」）：`GET …/contents` 清单与数量、`DELETE` 全部进回收区（有运行/待审批时整体 409）、`POST …/restore` 按清单还原 | `projectDeleteRoute` | L4 | server |
| types.ts | 305 | 9/**37** | 核心类型；**通过内联 `import("./x.ts")` 类型引用上层**（`types.ts:40-59,91-95,200-225,290`） | `RoleConfig`、`ToolSpec`、`HttpError`（`types.ts:292`） | L0（实际向上依赖） | 37 个 |
| usage.ts | 293 | 4/6 | 用量/成本账本 JSONL | `UsageLedger` | L1 | 6 个 |
| vault.ts | 1020 | 7/6 | 号池供应商与 key 元数据、加密 key | `ProviderVault` | L1 | 6 个 |
| video-media.ts | 826 | 0/1 | 纯 TS 媒体处理与 FFmpeg | `inspectMp4` 等 | L2 | video |
| video.ts | 1473 | 4/2 | Video Studio 工具实现 | `VideoContext` 等 | L2 | runtimes/agent, server |
| vision.ts | 118 | 1/4 | 图片输入与视觉能力判断 | `attachImages` | L2 | accounts, context, server, vault |
| worktrees.ts | 799 | 1/2 | git worktree、状态、diff、检查点 | `WorktreeManager` | L1 | engine, snapshots |

### 2.3 10 个子目录

| 子目录 | 文件（行） | 职责 | 公开接口 | 层 | 依赖方向（观测） |
| --- | --- | --- | --- | --- | --- |
| `gateway/` | server.ts 1069、scheduler.ts 193、masking.ts 178 | 本地 OpenAI 兼容网关（`gateway/server.ts:1037-1049` 独立 http server，仅 127.0.0.1）、后台调度、PII 掩码 | `GatewayServer`（engine 持有） | L4 | gateway → (root) 7、plugins 2、providers 1、security 2；只被 `engine.ts` 引用 |
| `net/` | local-proxy-bridge.ts 517、proxied-fetch.ts | SOCKS5 上游本地桥；A9 号池槽位 1:1 专属代理出口（HTTP/HTTPS CONNECT、SOCKS5/5h，fail-closed） | — | L2 | local-proxy-bridge 被 `engine.ts` 引用；proxied-fetch 被 `providers/sse.ts` 引用，复用 local-proxy-bridge 的拨号函数 |
| `platform/` | terminal.ts 27 | 按平台打开可见终端 | — | L0 | 只被 `provider-instances.ts` 引用 |
| `providers/` | anthropic 158、chatgpt 355、index 21、openai 143、presets 147、responses 114、sse 150 | 模型协议适配、预设、SSE | `providers/index.ts` | L2 | providers → (root) 7（`sse.ts:6` 取 `types.ts` 的 `HttpError`）、security 2 |
| `channels/` | manager 491、discord 129、lark 122、slack-socket 199、stream 192、telegram 91、webhook 70、outbox 58、http 38、types 59、index 20 | IM 频道绑定与流式回帖 | `ChannelManager` | L4 | channels → (root) 3、security 2；只被 `server.ts` 引用 |
| `runtimes/` | agent 283、catalog 312、chat 13、external 884、index 155 | 角色运行时（agent 循环、chat、外部 CLI/ACP） | `runtimes/index.ts` | L2 | runtimes → (root) 13、roles 3、security 2、tools 1 |
| `security/` | audit 96、env 48、mcp-pins 123、net 242、redact 156、secret-store 192、status 49 | 审计链、子进程环境、MCP 固定、SSRF、脱敏、密钥存储 | 各自导出 | L0 | 入度 35（`redact.ts` 25）；仅 `audit.ts` 出到 root 1 |
| `tools/` | index 423、guard 843、zotero 1086、evidence 319、roles 214、delegate 111、session 116、video 185、browser 136 | 内置工具注册与实现 | `tools/index.ts` | L2 | tools → (root) 13、roles 4、security 9 |
| `plugins/` | registry 893、installer 881、host-worker 352、worker-runner 637 | 插件注册、安装、隔离 worker（`host-worker.ts:42` 以路径启动 `worker-runner.ts`） | `PluginRegistry` | L2 | plugins → (root) 3、providers 4、security 3 |
| `roles/` | coder 98、design 27、drift 18、research 81、video 74 | 各角色客观门禁（纯函数） | — | L0 | 无出边 |

**`gateway / net / platform / providers / channels` 之间：无循环。** 观测到的跨这五个目录的边只有 `gateway/server.ts → providers/index.ts`（madge）。

### 2.4 src 循环依赖（madge@8.0.0，10 条）

| # | 环 | 回边性质（file:line） |
| --- | --- | --- |
| 1 | types → mcp → providers/sse → types | `types.ts:223` 内联类型 `import("./mcp.ts")`；`providers/sse.ts:6` 值导入 `HttpError` |
| 2 | types ↔ mcp | `types.ts:223` 内联类型 `import("./mcp.ts").McpServerConfig`；`mcp.ts:19` `import type` |
| 3 | types → memory → session → permissions → types | `types.ts:40` 类型；`memory.ts:5` 值导入 `SessionLog`；`session.ts:11` `import type`；`permissions.ts:12` `import type` |
| 4 | session ↔ session-recovery-index | `session.ts:14` 值导入；`session-recovery-index.ts:4` `import type { TurnStatus }` |
| 5 | types → memory → session → tools/session → types | `session.ts:12` `import type`；`tools/session.ts:5` `import type` |
| 6 | types → memory → session → types | `session.ts:10` `import type` |
| 7 | types ↔ memory | `types.ts:40,46-47` 类型；`memory.ts:4` `import type` |
| 8 | tools/index ↔ tools/evidence | `tools/index.ts:10` 值导入；`tools/evidence.ts:9,216,254,276` 类型 + **动态** `await import("./index.ts")` |
| 9 | tools/index ↔ tools/zotero | `tools/index.ts:12`；`tools/zotero.ts:13,1031` 类型 + 动态 import |
| 10 | rooms ↔ engine | `engine.ts:54` 值导入 `Rooms`；`rooms.ts:24` `import type { Crane }` |

结论：10 条环**每一条都至少有一条边是 type-only 或动态 import**，运行期不存在静态模块初始化环；但 7/10 条源自 `types.ts` 用内联 `import()` 类型反向引用上层（L0→L1/L2）。治理方向见 TASKS R8-01。

**R8a（R8-01）之后：1 条。** #1–#7 由叶子类型 `src/types/{memory,session,routing,ego}.ts` 与 `types.ts` 顶部 `import type` 消除（`Rule`、`McpServerConfig` 移入 `types.ts`，`ToolContext` 改用窄端口 `ToolMemory`/`ToolEgoSpaces`）；#8–#9 由 `safePath` 移到 `tools/workspace-path.ts` 并改静态 import 消除；剩 #10 rooms ↔ engine（`rooms.ts` 的 `import type { Crane }`，type-only），随 R8-04 拆 engine 门面消除。

---

## 3. 前端 `ui/src/`

### 3.1 目录与职责

| 目录 | 文件 | 职责 | 公开面 | 规定层（spec §五.4） | 观测依赖 |
| --- | --- | --- | --- | --- | --- |
| `App.tsx`、`main.tsx` | 386 / 31 | 根：配对、SSE 事件总线与 hydration（`App.tsx:207-273`）、**全局快捷键**（`App.tsx:275-330`）、按 `mode` 挂载两个 stage（`App.tsx:356-366`）、延迟加载模态；`main.tsx:6-16` 按固定顺序 import 全部样式 | `App` | App | App → components 8、lib 7、modes 3、store 1 |
| `components/` | 27 个文件 | **混合**：原语（`CraneDialog`、`CascadingMenu`、`ResizablePane`、`InlineFeedback`、`Icons`）+ 业务模态（`QuotaConsoleModal`、`BotPoolModal`、`PluginStoreModal`、`FlowDownKit`（模型交换/评测/命令面板/设置）、`RoleCardPicker`、`PairingGate`、`ComposerApprovalDeck`）+ 外壳（`UnifiedShell`、`TopBar`、`NewSessionKind`〔iter-1203：新建会话选 Code 角色或 Bot / 多成员〕）+ 头像（`CraneBotAvatar` 冻结、`BotMotionAvatar`、`botFaceMark`、`botMark3d`、`hebaoMark`、`BrandIcons` 冻结） | 各组件 | 应拆为 ui 原语 / features | components → lib 32、store 10、avatar 3、**modes/bot 2**、src 1 |
| `modes/agent/` | 13 个文件 | Code 模式：工作区（线程列表、对话、终端坞、抽屉）、线程视图、Composer、工作台（Diff/终端/forge）、Chrome（分支栏/标签/侧板）、Diff worker | `AgentModeWorkspace` | modes | → components 23、lib 31、store 6、stream 2、**modes/bot 2**、src 2 |
| `modes/bot/` | 17 个文件 | Bot 模式：工作区、侧栏 `BotRosterSidebar`、聊天 `BotStage`、带成员的项目会话 `RoomStage`（iter-1203 群聊并入项目；头部成员与「添加成员」`RoomMembersBar.tsx` + `room-members.css`）、详情 `BotWorkbench`、账号/网络分区、平台能力与检查器模型 | `BotModeWorkspace` | modes | → components 30、lib 37、store 7、stream 5 |
| `lib/` | 29 个文件 | API 客户端、外观、布局、hooks、工具函数（清单见 DEVIATIONS §6） | 各自导出 | lib（最底层） | lib → **components 1**、store 2 |
| `stream/` | StreamingMessage 549、stream-store 185、markdown-blocks 165 | 流式 markdown 渲染与 rAF 批处理 | `StreamingMessage`、`streamStore` | features | stream → **components 1**（`Icons.tsx`）、lib 1 |
| `avatar/` | idleEngine 580、plushMaterial 96、plushAssets 74、plushGeometry 3、assets/plush/*.webp | **冻结**：毛绒材质与待机引擎 | `attachAvatar` 等 | lib 级 | avatar → lib 2（`bot-appearance.ts`） |
| `styles/` | 9 个 CSS 共 6 019 行 | 轮次叠加样式（见 DEVIATIONS §3） | — | tokens 唯一 | 由 `main.tsx:6-16` 全局引入；`BotStage.tsx:6` 又单独 import `r177-bot-net.css` |
| `store/` | app-store.ts 409 | zustand 单 store：模式、主题、面板开关、模态开关、审批、实例、额度、Bot 池概况、toast、导航 | `useAppStore` | 全局状态 | store → lib 4（appearance、layout、navigation、workspace-preferences） |
| `generated/` | brand-icons.ts | 由 `scripts/build-brand-icons.mjs` 生成；**运行时 UI 不引用**，只被 `scripts/objective-audit.mjs:17` 用 | — | — | — |

### 3.2 依赖方向事实（madge-ui.json，非测试）
- **ui 自身循环：0**。madge 对 `ui/src` 报告的 9 条环全部位于 `../../src/`（因 ui 通过 type import 拉入了服务端文件，§4.3）。
- **反向依赖（违反 “ui 原语 ← features ← modes ← App；lib 不得依赖组件”）**：按文件边列出，来源 `/workspace/crane/logs/R0/arch/madge-ui.json`（非测试文件；`import type` 也算边），每条已用 grep 核对 import 行。

  **违规边（known-violations 基线 = 7，R1-02 原样登记；R1-12 / R1-27 / R1-28 已全部清零，R1g 起基线为 0）**

  | # | from（ui/src/…） | to | import 行 | 规则 | 清零任务 |
  | --- | --- | --- | --- | --- | --- |
  | ~~V1~~ | ~~`lib/bot-appearance.ts`~~ | ~~`components/botFaceMark.ts`~~ | ~~`:1`~~ | lib ↛ components | R1-12 ✅ R1d 已清零（文件已删除，基线 7 → 6） |
  | ~~V2~~ | ~~`lib/avatar-theme.ts`~~ | ~~`store/app-store.ts`~~ | ~~`:2`~~ | lib ↛ store | R1-27 ✅ R1g（`useResolvedTheme` 删除，读者读 `store.resolvedTheme`；6 → 5） |
  | ~~V3~~ | ~~`lib/deferred-delete.ts`~~ | ~~`store/app-store.ts`~~ | ~~`:5`~~ | lib ↛ store | R1-28 ✅ R1g（`DeleteHost` 参数注入） |
  | ~~V4~~ | ~~`components/BotMentionMenu.tsx`~~ | ~~`modes/bot/types.ts`~~ | ~~`:3`（type）~~ | components ↛ modes | R1-28 ✅ R1g（类型在 `lib/types/bot.ts`） |
  | ~~V5~~ | ~~`components/BotPoolModal.tsx`~~ | ~~`modes/bot/types.ts`~~ | ~~`:13`（type）~~ | components ↛ modes | R1-28 ✅ R1g |
  | ~~V6~~ | ~~`modes/agent/AgentModeWorkspace.tsx`~~ | ~~`modes/bot/types.ts`~~ | ~~`:19`（type）~~ | modes/agent ↛ modes/bot | R1-28 ✅ R1g |
  | ~~V7~~ | ~~`modes/agent/UnifiedComposer.tsx`~~ | ~~`modes/bot/types.ts`~~ | ~~`:23`（type）~~ | modes/agent ↛ modes/bot | R1-28 ✅ R1g（5 → 0） |

  Bot 领域类型（Bot/Room/算力/挂载等 API 数据形状）的唯一位置：`lib/types/bot.ts`（R1g 由 `modes/bot/types.ts` 整体移动，components / modes/agent / modes/bot 都从 lib 引用）。主题：`lib/appearance.ts` `systemDarkMedia()` 是唯一 `matchMedia("(prefers-color-scheme: dark)")`，`watchSystemTheme()` 是唯一订阅（App → `store.syncSystemTheme`），`store.resolvedTheme` 是唯一读数（D-17 ✅）。

  **规则内显式放行（不计入违规，写成 allow 条目）**

  | # | from | to | 理由 |
  | --- | --- | --- | --- |
  | A1 | `stream/StreamingMessage.tsx` | `components/Icons.tsx`（`:4`） | Icons 是原语，R1 把它归入 `components/ui/` 后此边自然合规；在那之前规则写为 “stream ↛ components，`components/Icons.tsx` 除外”。 |

  **方向正确（不是违规，列出仅为说明）**：`avatar/plushAssets.ts`、`avatar/plushMaterial.ts` → `lib/bot-appearance.ts`（冻结目录依赖 lib）；`store/app-store.ts` → `lib/{appearance,layout,navigation,workspace-preferences}.ts`（store 依赖 lib）；`components/CraneBotAvatar.tsx`、`features/bot-appearance/BotAppearanceModal.tsx` → `store/app-store.ts`（R1g，读 `resolvedTheme`）。`modes/bot` → `modes/agent` 方向 0 条。

  机器规则（R1-02 写入 dependency-cruiser / boundaries）：`lib/** ↛ components/**, modes/**, stream/**, store/**`；`store/** ↛ components/**, modes/**, stream/**`；`components/** ↛ modes/**`；`modes/agent/** ↔ modes/bot/**` 互斥；`stream/** ↛ components/**`（A1 除外）。在 r-base 上恰好命中 V1–V7；R1g 起命中 0 条。

### 3.3 状态：zustand store 切片（`store/app-store.ts`）
`AppState` 字段 `app-store.ts:101-140`。与账号/额度相关：
- `instances: ProviderInstanceSummary[]`（`:136`）、`quotas: UnifiedQuotaData | null`（`:137`）——写入点：`App.tsx:223-228`（SSE hydration）、`QuotaConsoleModal.tsx:610-613,690-691,744-746`。
- `botPoolSummary`（`:123`，类型缺 `platforms` 字段）——写入点：`App.tsx:229-231`、`BotPoolModal.tsx:34`、`BotAccountsSection.tsx:20`；读取：`UnifiedShell.tsx:39,193`、`BotRosterSidebar.tsx:175,1582`。
- 模态开关 6 个布尔（`quotaOpen`、`botPoolOpen`、`pluginsOpen`、`paletteOpen`、`settingsOpen`、`evalOpen`，与 `setModal` 的参数联合类型 `app-store.ts:162` 一致）+ `settingsEntry`。
- `mode: "code" | "bot"`（`:102`）仍存在；`App.tsx:296` 注释称 “there are no modes now”，mode 由选中对象驱动（`store.openConversation`，`app-store.ts:365`）。

### 3.4 Shell 结构（r-base 现状）
`App.tsx:348` `TopBar` + `App.tsx:357` `UnifiedShell`（单左栏：`UnifiedShell.tsx:14-19` 固定顺序 Bot → 项目 → 群聊 → 会话；唯一 “+”（`:126,157`）；底部 “设置与算力舱” 菜单（`:195`））。两个 stage 同时挂载，非当前者 `inert` + `hidden`（`App.tsx:360-365`）。**没有窄应用栏，没有 Code/Bot 切换**（见 PENDING P-01）。

### 3.5 终端：重开与第二终端代码路径
- **坞内终端开关**：`AgentModeWorkspace.tsx:49` `terminalKey` state；`:162-165` `toggleTerminal`（同线程再次触发即关闭）；`:578` 顶栏按钮；`:618` `terminalOpen && <AgentWorkbench … activeTab="terminal" terminalDock onClose={onToggleTerminal}/>`——关闭即卸载组件。
- **重开**：组件重新挂载后 `AgentWorkbench.tsx:214-255` `ensureTerm`：`GET /api/terminals?threadKey=` → 只选 `running` 的终端（`:225-226`，注释说明已退出的 shell 不可再输入）→ 若无则 `POST /api/terminals` 新建 `term-${newId()}`（`:228-233`）→ 写 `crane_code_active_terms` 偏好（`:240`）→ `stableTerminalNumbers`/`pruneExitedTerminals`（`lib/terminal-chips.ts`）。
- **第二终端**：`AgentWorkbench.tsx:258-288` `createTerminal()`；入口 `:792`（空态 “新建终端”）与 `:941-942`（“+” 按钮，`disabled={!termId || terminalCreating}`）。**注意 `:259` 守卫 `if (!thread || !termId || pendingTerminal.current) return;`——在 `termId` 尚未就绪（ensureTerm 失败或加载中）时第二终端入口静默无效**，R4 需复现。
- **项目脚本新建终端**：`AgentModeWorkspace.tsx:301-315` 直接 `POST /api/terminals` 后 `setTerminalKey`。
- 渲染：`TerminalOutput.tsx:52-81` xterm + `@xterm/addon-fit`（`ui/package.json` 无 webgl/search/web-links 插件）；数据经 SSE `GET /api/terminals/:id/events`（`AgentWorkbench.tsx:310-331`）。
- 服务端：`src/pty-host.ts:83` `PersistentPtyHost`（engine 持有）。Electron 也有一套 `desktop/electron/pty-host.mjs:31` 并暴露 `crane-desktop:pty-*` IPC（`main.mjs:937-941`、`preload.cjs:46-51`），**渲染进程没有任何调用方**（仅 `App.tsx:71` 声明类型）。

### 3.6 快捷键：渲染进程路径
- 全局监听：`App.tsx:277-330`，`window.addEventListener("keydown")`（`:325`）。
  - `paneShortcutFor`（`lib/pane-shortcuts.ts:7-18`）：`Mod+B`→`left`（富文本编辑区内让位给加粗，`:12`）；`Mod+Alt+B`/`Mod+I`→`right`；`Mod+J`→`terminalOrDetails`；`` Mod+` ``→`terminal`；**带 Shift 一律返回 null**（`:9`）。
  - `App.tsx:283-292`：`left`→`store.toggleSidebar()`；`right` 或（Bot 模式下的 `Mod+J`）→`toggleWorkbench`；Code 模式下的 `terminal/terminalOrDetails` 在 App 层**不处理也不 preventDefault**，交给下条。
  - `App.tsx:297-299`：`Mod+K` 或 `Mod+Shift+P` → `setModal("paletteOpen")`。其余：`Mod+U` 算力舱（`:300`）、`Mod+[` 返回（`:303`）、`Mod+,` 设置（`:305`）、长按 `Mod+Q`（`:308-320`）。
- Code 模式终端：`AgentModeWorkspace.tsx:167-182` 第二个 `window` keydown 监听：`mode !== "code"` 直接返回；`Mod+Shift+T` 恢复关闭线程；`terminal/terminalOrDetails` 且**存在 `activeThreadKey`** 时 `toggleTerminal()`。无活动线程时 `Ctrl+J`/`` Ctrl+` `` 无任何反馈。
- 快捷键文案三处各写一遍：命令面板动作 `FlowDownKit.tsx:374-379`、设置“快捷键”页 `FlowDownKit.tsx:1053-1062`、按钮 title（如 `AgentModeWorkspace.tsx:578`、`CodeChrome.tsx:412`）。
- 与 Electron 的关系见 §1.3：四个目标快捷键都由渲染进程处理；`Mod+R`、缩放、F11 被主进程吃掉。

### 3.7 算力舱账号计数链路（只定位，不修复；修复属 R6）
1. **Core 状态机**（`src/bot-accounts.ts`）
   - `beginLogin` `:162-182`：新账号写入 `status: "pending"`（`:174`）并落盘；若传 `accountId`（重新登录已有账号）则**原样返回该账号、不改状态**（`:166-170`）。
   - `summary` `:151-159`：先过滤掉 `pending`，`totalAccounts` 含 `signed-in/expired/unknown`，`signedIn` 仅数 `signed-in`。
   - `completeLogin` `:194-202`：置 `signed-in`；`cancelLogin` `:205-210` 仅删除 `pending`；`importCredential` `:213-225` 写密钥后调用 `completeLogin`。
   - BotArk 导入账号状态为 `unknown`（`:134`、`:315`），因此计入 `totalAccounts` 但不计入 `signedIn`。
2. **HTTP**（`src/server.ts`）：`GET /api/bot-accounts` `:2358-2366` 列表同样过滤 `pending` 并返回 `summary`；`POST login` `:2367-2376`；`POST :id/complete` `:2377-2383`（广播 `bot_accounts_updated`）；`POST :id/cancel` `:2384`（不广播）；`POST :id/import` `:2385-2390`（广播）。
3. **UI 驱动**（`ui/src/lib/bot-pool.ts:70-111` `signInPlatformAccount`）：`confirm` 只在 `opts.accountId` 存在（重新登录）且窗口关闭/判定已登录时返回（`:105`）；新账号未登录则 `cancelPlatformLogin`（`:106-109`）；判定登录则直接 `completePlatformLogin`（`:110`）。`needs-paste` 分支**保留 pending 预留**（`:83,97-103`）。
4. **调用方**
   - `ui/src/modes/bot/BotAccountsSection.tsx:26-38`：总以新账号调用（`:30` 无 `accountId`），处理 `signed-in/needs-paste/blocked`，其余一律提示 “登录窗口已关闭”；`needs-paste` 时打开 `botPoolOpen`（`:32`），但该 pending 预留**不会出现在 `GET` 列表**（server.ts:2361 过滤），BotPoolModal 无法向它粘贴，也没人取消 → 可能残留孤儿 pending。
   - `ui/src/components/BotPoolModal.tsx:259-299` `AddAccount`：处理 `confirm`（`:277` → `:290-298` `completePlatformLogin`）；`:271` 卸载/切换时取消粘贴预留。
5. **刷新与显示**：SSE `bot_accounts_updated` → `App.tsx:257-260` `readBotPool()` → `store.botPoolSummary` → `UnifiedShell.tsx:193` 与 `BotRosterSidebar.tsx:1582` 显示 `signedIn/totalAccounts`。
6. 待 R6 端到端复现的假设（未验证）：(a) BotArk 导入的 `unknown` 账号让显示为 `0/N`；(b) `BotAccountsSection` 的 `needs-paste` 留下孤儿 pending；(c) `cancel` 与 `status` 路径不广播，视图依赖下一次其它事件刷新。

### 3.8 Google 登录相关代码位置
见 PENDING P-04。

---

## 4. 跨边界事实

### 4.1 UI ↔ Core 契约
全部经 `ui/src/lib/api.ts` 的 `apiFetch` 与 SSE（`connectEventBus`、`connectTicketSSE`）。`lib/api.ts` 被 24 个生产文件 import（DEVIATIONS §6）。

### 4.2 UI ↔ Electron 契约
`window.CraneDesktop`（`preload.cjs:3`）；类型声明在 `App.tsx:55-75`，`lib/bot-native-view.ts` 定义 Bot 原生视图类型。

### 4.3 UI 直接 import 服务端源码（类型）
- `components/RoleCardPicker.tsx:6` → `src/role-cards.ts`
- `modes/agent/ExecutionPicker.tsx:7`、`modes/agent/types.ts:102` → `src/execution-selection.ts`
- `lib/brand-resolver.ts:15-16` 以 `import.meta.glob` 读取 `assets/brand-icons/*`；`vite.config.ts` `server.fs.allow` 放行 `../src` 与 `../assets/brand-icons`。

---

## 5. 依赖方向规则（建议写入 R1/R8 的 arch 门禁）
- ui：`components/ui/*`（原语）← `features/*` ← `modes/*` ← `App`；`lib/`、`store/` 不得 import `components/`、`modes/`、`stream/`；`modes/agent` 与 `modes/bot` 不得互相 import（共享类型下沉到 `lib/` 或 `types/`）。
- src：L0 不得 import L1+（含内联 `import()` 类型）；`gateway/net/platform/providers/channels` 互不成环；`server.ts` 与 `gateway/` 只经 `engine.ts` 门面访问领域。

## 6. 复现命令
```
npm run arch                                  # R1a 起：棘轮门禁（madge/knip/dependency-cruiser 为锁定版本 devDependencies）
node scripts/arch-metrics.mjs --deep          # 指标表：环、knip 两种口径、依赖方向违规
npx depcruise --config .dependency-cruiser.cjs --output-type err ui/src src   # 只看依赖方向
```
R0 时的等价命令（npx 拉包）：`npx -y madge@8.0.0 --circular --extensions ts,tsx,mjs,js --ts-config tsconfig.json src/`。
