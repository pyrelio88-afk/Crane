# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范与 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Added
- **统一号池（S1–S5）**：渠道与 CLI 账号创建时二选一「Code / Bot」并锁定（`POST /api/pool`、`/api/pool/import-uri`、`/api/provider-instances` 缺 `purpose` 返回 400，改用途 409）；老数据按原归属迁移、迁移前备份；运行时两边不串用。`GET /api/pool/entries` 一次列出 API 渠道、CLI 账号、本机默认登录、Bot 网页登录与 Bot 专用 Key（只给用途、状态、Key 数量、有无代理与被谁使用，不含 Key、代理、Base URL 与登录身份），并带上还没确认的迁移提示；`POST /api/pool/notices/<key>/ack` 确认后不再出现。

- **桌面版支持带专用代理的 Bot 网页**（可带用户名密码）：不做本机中转，系统 WebView 直接连 Bot 自己的代理且只走它（WebView2 独立环境 + `--proxy-server` + 认证事件；macOS 14+ `WKWebsiteDataStore.proxyConfigurations` + `nw_proxy_config_set_username_and_password`；WebKitGTK 分区上下文代理 + `authenticate`），代理不通或认证失败即加载失败，不回落系统代理或本机网络，WebRTC 关闭。平台限制如实拒绝并说明：Windows 不支持带认证的 SOCKS5（Chromium 无 SOCKS5 认证），macOS 13 及更早不支持，Linux 暂不支持 HTTPS 代理。Core 新增只给桌面壳进程的 `POST /api/bots/<id>/desktop-proxy`、`/api/bot-accounts/<id>/desktop-proxy`；网页会话的 `proxyPath` 改指向它。Linux 上 Bot 的「直连」现在真的直连。

### Fixed
- **仓库清理**：`.gitignore` 补上 `ui/dist/`、`**/target/`、`desktop/tauri/src-tauri/gen/`；eslint 忽略 `**/target/**`、`**/core-dist/**`、Tauri gen，避免本地打过包后 lint 扫到构建产物；英文 README 去掉「带专用代理的 Bot 网页尚不能打开」的过时说法。
- **桌面版（Tauri）Linux：Bot 网页下载没有事件**。两处叠加：① WebKitGTK 对无法显示的 MIME 在 Bot 视图里不会走到下载，Response 策略里对不支持的 MIME 调用 `download()`（`dlprogress.rs`）；② 冒烟 / 无图形会话里 `download_dir` 可能为空，原先直接取消下载，改为回退到 `~/Downloads` 或应用数据目录下的 `downloads`（`bots.rs`）。三项下载检查（过程字节、总字节、完成大小）恢复。不降低 TLS 校验、不做中转。
- **桌面版（Tauri）：主窗口里有 Bot 网页后，壳找不到主窗口**。Tauri 的 `get_webview_window` 在一个窗口挂了多个 webview 时返回空，于是打开过一个 Bot 网页后：第二个 Bot 打不开（报「main window closed」）、Bot 网页的加载状态不再推到界面、托盘「打开 Crane」、主题、缩放、全屏和主窗口看门狗都静默失效。改为分别取窗口（`get_window`）和 Core 页面（`get_webview`）。e2e 新增「Bot 状态事件到达主界面」，并在三平台真实验证带专用代理的 Bot（第二个起的 Bot 都依赖这个修复）。
- **Windows：每次读写加密凭证都让 Core 卡住十几秒**。DPAPI 经 PowerShell 的 `Add-Type` 加载 `System.Security`，在 Crane 给它的精简环境里每次都会重新「准备模块」（CI 实测 17–28 秒/次），期间 Core 不响应：保存 Key、建带代理的 Bot 超时，退出时等不到 Core 正常关闭。改为按强名称直接加载程序集（约 0.2 秒），环境仍不放行其他变量。Windows 的 tauri 作业新增真实 DPAPI 的 secret-store 测试。
- **桌面版（Tauri）：macOS / Linux 上壳被强杀后 Core 残留**，下次启动报「同一主目录已有 Core 在运行」、只能手动结束进程。现在壳握着 Core 的 stdin 管道，壳以任何方式结束管道都会关闭，Core 随即正常关机；另每秒检查是否被过继、壳 pid 是否还在作兜底（三平台，Windows 仍保留作业对象）。万一仍有残留（例如旧版本留下的），启动时只在确认它是桌面 Core 且它的壳已不在时才清理（先等、再 SIGTERM、最后强杀），否则照旧拒绝。Core 的关机改为可重入：第二个关机请求（信号、管道关闭）等第一个完成，不再提前退出。e2e 三平台验证强杀与残留清理。
- **桌面版（Tauri）：Bot 网页的前进、下载进度、权限即时生效**。前进 / 后退改用系统 WebView 自己的历史，`canGoForward` 不再恒为 false（页内导航每秒补读一次）；下载中显示已收字节和总字节（macOS 只有已收字节）；Windows / Linux 上网页的摄像头 / 麦克风 / 通知请求挂起等用户回答，允许后立即生效、不再刷新页面（macOS 仍刷新）；Windows 不再让 WebView2 自己记住权限回答，撤销对下一次请求立即生效。e2e 三平台验证。
- **桌面版（Tauri）：手机连接加密（HTTPS）恢复**。托盘「手机连接加密 (HTTPS)」打开后，手机经 TLS（Crane 自签证书，与 `crane serve --tls` 相同）连接；主窗口改走 Core 另开的、只绑 127.0.0.1 的明文端口，系统 WebView 不需要信任自签证书，也不降低证书校验。`desktop.json` 增加 `phonePort` / `phoneTls`；`/api/connection` 始终给手机 HTTPS 地址与证书指纹；Electron 版里开着 HTTPS 的手机连接升级后原样保留（此前会被关掉）。e2e 三平台验证。
- **桌面版（Tauri）：Windows / Linux 上 Bot 网页崩溃后只剩空白页**。现在 WebView2 的 `ProcessFailed`（渲染进程退出 / 无响应、浏览器进程退出）和 WebKitGTK 的 `web-process-terminated`（崩溃、超内存）都和 macOS 一样显示「平台网页意外中断」、拒绝该 Bot 的待定权限请求；点刷新恢复，浏览器进程已退出的网页改为用同一分区和网络重新打开。e2e 三平台真实杀掉 Bot 网页的渲染进程验证。
- **一个角色文件写坏不再让 Core 起不来**：`roles.d` 里 JSON 截断、不是对象或缺合法 `id` 的文件，按文件名记进角色加载错误（审计 `role_load_failed` 与 Core 日志）并跳过，原样留在磁盘上，其他角色照常启动；一个角色都加载不了时仍像以前一样报错。
- **`providers.json` 损坏时的报错写明文件路径**（仍拒绝启动、不改数据）。
- **`state/scheduler.json`、`state/bash-jobs.json` 写坏后不再被悄悄覆盖**：截断、不是对象或版本未知时，先改名备份为 `<文件名>.corrupt-<时间>`（与 `bots.json` 相同），再从空状态重建、照常保存；文件读不出来（被锁、权限）时不改名也不写，只在内存里运行。
- **渠道多时 Core 冷启动和 /api/pool 变慢**：`ProviderVault` 每次取渠道都重读、校验、解密整份 `providers.json` / `keys.json`，角色 `"*"` 展开和 /api/pool 按渠道数各读一遍（O(N²)）。改为按文件 inode/大小/mtime/ctime 复用解析结果，别的进程写入后立即重读。
- **添加渠道 / CLI 账号时用途不再默认选「给 Code 用」**：用户规则是添加时必须二选一。两个选项都不预选，没选就不提交并在选项旁提示；加完一条后清空，下一条重新选。一键导入本机配置照旧归 Code。
- **渠道多时算力舱打开慢、页面元素多**：API 渠道、登录账号、CLI 账号与额度条超过 40 条时只渲染滚动窗口附近的卡片（按真实高度测量，上下占位保持滚动条一致），40 条以内照旧全部渲染。
- **Bot 形象弹窗打开慢、每次点选都卡一下**：约 40 个造型 / 表情 / 配饰缩略图改为只在自身外观变化时重绘；头像在毛绒位图正常显示时不再输出只给矢量兜底用的裁剪与遮蔽渐变，没画的配饰不输出其渐变——弹窗 SVG 节点 2046 → 1409。

### Security
- **Bot 工作区 Vault 不再交出登录凭据**：`@file:` / `@folder:` 与 Vault 文件接口一律拒读、不列出本机 CLI 的登录文件夹和文件（`.claude/`、`.claude.json`、`.codex/`、`.gemini/`、`.cc-switch/`、`.config/gh`、`.docker/`、`.npmrc`、`.netrc`、`.git-credentials` 等）和 Crane 自己的数据目录（不论叫什么、放在哪）；Crane 数据目录不能挂成 Vault。
- **只有用户写的字能引用 Vault**：群聊里其他成员（模型）回复中的 `@file:` 和 Code 会话里 @Bot 时带过去的上下文（助手回复）不再展开成文件内容，原样作为文字传下去——模型输出不能触发读本机文件。

### Removed
- **移除 Electron 桌面版**：删除 `desktop/electron/`（主进程、preload、Bot 原生网页、GPU 策略、node-pty 宿主、electron-builder 打包配置与依赖）、CI 的 Electron 体积对比作业、`scripts/desktop-startup-benchmark.mjs` 和只为 Electron 写的测试。**Tauri v2 版（`desktop/tauri/`）是唯一的正式桌面版**；Windows 便携版（`desktop/build.mjs`）不变。
- **升级**：配置、vault、状态都在 `~/.crane`，Tauri 版直接读取，无需迁移；Electron 版的桌面偏好（手机连接开关）在 Tauri 版首次启动时一次性读入，原文件不改不删，「手机连接」与「手机连接加密 (HTTPS)」都原样保留。Bot 网页登录态存在 Electron 的 Chromium 分区里，无法搬到系统 WebView，需要重新登录一次（或用「导入会话」）。
- **随之失去的功能**（详见 `desktop/tauri/README.md`「功能现状」）：带专用代理的 Bot 网页（已在本版恢复，见 Added）；手机连接加密（HTTPS）（已在本版恢复，见 Fixed）；macOS / Linux 外壳被强杀时 Core 会残留（已在本版修复，见 Fixed）；Windows / Linux 上 Bot 网页崩溃不能自动发现（已在本版修复，见 Fixed）；GPU 状态与玻璃材质检测；Bot 网页加载失败的分类提示、前进（已在本版恢复）、下载进度（已在本版恢复）和遮挡截图占位。
- **清掉 Electron 留下的界面死代码**：顶栏为覆盖式窗口按钮（WCO / `titleBarOverlay`）预留右侧空间的逻辑、样式和测试；打开对话框时 Bot 网页的截图占位（`occlusionSnapshot` / `snapshotDataUrl`）。Tauri 仍按打开的弹层数隐藏原生 Bot 网页（`setOverlayCount`），界面在原处画纯色遮罩，行为不变。
- **移除 Magpie 集成**：删除 Magpie 渠道与 OAuth 插件账号的发现和导入（`GET /api/pool/discover-magpie`、`POST /api/pool/import-magpie`）、`usage.jsonl` 用量导入（`POST /api/usage/import-magpie`、`crane usage import-magpie`）、`magpie://` 导入链接、按端口识别 Magpie 本机网关，以及算力舱里的 Magpie 入口、用量来源筛选与 `crane usage --source`。`crane://import-provider` 链接照常可用。
- **老数据兼容**：已有的 preset `magpie` 渠道（含 `x-magpie-account` / agent 账号）照常加载、标「已停用」、可删除，从不发请求；`state/magpie-usage-sync.json` 原样保留不读；旧版导入的用量记录仍计入统计；旧版迁移进来的 OAuth 插件账号（`magpie-oauth-*`）继续可用。
- **不再按端口拦截**：用户自建、指向 `127.0.0.1:3425` 的普通渠道（非 preset `magpie`）不再被识别为 Magpie 网关而拦下，按普通渠道照常使用。

## [0.11.0] — 2026-12-06

**云栖台迭代：群聊并入项目、鹤图标「东方笔意」、项目删除进回收区，另含本轮 46 条修复。** 每项均附回归测试。

- **云栖台**：侧栏「算力舱」与「Bot 库」合并为一个入口「云栖台」，位于项目下方，菜单含「Code 算力舱」「Bot 账号与平台」。应用名仍为 Crane。
- **群聊并入项目**：侧栏只剩「Bot」「项目」两个分区，多成员会话是所在项目里的一行；新建会话可切换「Bot / 多成员」。旧群聊自动迁入所属项目，没有项目的归入「群聊（已迁移）」，可用 CLI 回滚。群聊成员可单独指定本群算力（渠道 / Key / 模型）。
- **图标 C「东方笔意」**：应用图标统一为毛毡鹤；侧栏与主要入口的鹤图标改为毛笔笔意风格；Bot 鹤形象加入待机动作，遵循「减少动态」设置。
- **删除进回收区**：群聊可删除并撤销；删除项目时，其下会话（含多成员会话）一起进回收区，可整体恢复，也可单个恢复。运行中的会话不能删除。
- **回合审查**：Code 回合结束后核对回复里的完成声明，显示「已核验 / 未核验 / 存疑」徽标，可另配审查模型复核。
- **46 条修复**：渠道 14 条（Slack 重连与去重、飞书令牌续取、转义与伪装链接等）；Code 会话 13 条（门禁、审查预算、流截断冷却、智谱 1308–1311 错误码等）；进程 8 条（MCP 进程组清理与复用、插件 worker 熔断、群聊记录缓存上限）；群聊 / Bot / 网关 11 条（号池绑定校验、网关上游 401/403 转 502、停止回合按估算记账、本机会话上限 8 等）。

## [0.10.1-qa] — 2026-12-02

**独立 QA 加固（安全、上游正确性、账本、UI）。** 每项均附回归测试，test:core 0 失败。

- **安全**：Bot Key 与 Bot 代理密码登记脱敏；proxy-bridge 不再回传明文代理密码；git 调用禁用 core.fsmonitor 且拒写 `.git` 文件；插件 worker 启用 Node 权限模型；worktrees API 的 cwd 限定在已登记仓库；MCP 描述扫描识别 Crane 密钥路径。
- **上游**：无结束标记即断开的流判为截断；网关已出字后不再切号重发；GLM 1302–1305 映为 429；event-stream 头但 JSON 错误体正确报错；网关候选循环纳入 BC-15；`choices: []` 不再记成功；整次回复时长上限可配置（`replyTimeoutMs` / `botApiReplyTimeoutMs`，默认 600 s）。
- **账本**：新增 `outcome: "accepted"`（上游已受理后失败）；网关行记录 `servedModel`；追加前修补残缺行尾；Bot 崩溃后对已出字请求判为 `uncertain`，不再重试重复计费。
- **界面**：历史思考时长正确显示；Bot 达到输出上限保留正文并提示「继续」；安全审计显示可读文案；额度页去掉重复操作。
- **Code 收工门禁**：只改非代码文件时不再强制跑测试。

## [0.10.1] — 2026-11-26

**R17.7：质感、溢出、Bot 形象与原生页面隔离。** 共十轮迭代，详见 `docs/R17.7.md`。

- **终端关闭后可以再次打开**：已退出的 shell 不会再被重新挂上。新建终端总是用新的 ID；已退出的终端以「终端 N · 已退出」保留，可以查看或丢弃。终端编号固定不变，状态条显示工作目录。
- **网页 Bot 网络方式**：可选跟随系统代理（默认）、直连、专用代理；专用代理不可用时停止加载，不会改走其他网络。绑定平台账号的 Bot 跟随该账号的网络方式，在 Bot 算力舱中修改。
- **应用内登录与权限提示**：OAuth / SSO 在同一分区的应用内子窗口完成；身份提供方拒绝内嵌登录时，提供恢复卡片。麦克风、摄像头、通知改为按 Bot 询问：允许一次、始终允许（此 Bot）或拒绝，可撤销。
- 平台账号分区改为单射编码（`a.b` 与 `a_b` 不再相同）。旧分区只被一个账号使用时原样保留；发生冲突的账号迁到新分区，需要重新登录一次。
- 全应用溢出治理：宽度 280–1280、缩放 1 与 1.5、亮暗主题、Code 与 Bot 两种模式下都没有横向溢出，也没有逐字竖排。「添加 Bot」在 1280×800 下，任何承载主机都不需要滚动。
- Bot 形象：13 种造型在所有动画阶段，眼睛都留在安全区内；选中态改为细描边、光晕加角标；自定义 hex 颜色可以保存。
- 质感：分层材质、纸纹与玻璃效果；统一的按钮体系（命中区不小于 32px）；统一的图标家族，每个动作只用一个图标。重新设计了新建房间、添加 Bot、命令面板、多模型评测、新建线程、算力舱的空状态 / 加载 / 失败状态。
- 无障碍：Esc 关闭后焦点回到触发按钮；窄窗口的 Bot 详情抽屉会接管焦点，关闭后焦点回到「Bot 详情」；焦点可见；尊重「减少动态效果」设置。
- 维护：`src/bot-accounts.ts`、`ui/src/components/BotPoolModal.tsx`、`ui/src/lib/bot-pool.ts` 的换行符由 CRLF 统一为 LF，只改变空白。版本号统一为 0.10.1（根包、桌面端、Android、Windows 启动器，以及对外如实上报的 `Crane/0.10.1` UA）。

## [Unreleased] — R17.6 界面：按参考应用重建左右栏（2026-11-25）

### Bot 模式（参考 BotArk）
- 左栏：圆形头部按钮（收起 / 搜索 / 新建）、置顶 Bot 大磁贴、自定义分组（可折叠、计数、最后一条消息预览）、群聊（成员头像簇 + 最后一行）、底栏「设置与账号」。
- 中栏：会话下拉 + Bot 胶囊 + 操作按钮；第二行「原生页面 ⇄ 对话视图」切换，按 Bot 记忆。
- 右栏：按平台变化的分段标签；概览为可折叠分区（账号、协作调度、套餐与额度、审批、会话与控制、智能建议等），演示数据明确标注「演示数据」；房间检查器含成员与调度模式。
- 新的动态头像 `CraneBotAvatar`：Crane 自有 SVG + CSS/rAF，随机眨眼、呼吸、指针跟随、思考状态、在线状态点，减少动态效果时为静帧；不同 Bot 不同形状与颜色。R17 表情状态机未改动。

### Code 模式（参考 Claude Code 桌面版与 T3 Code）
- 左栏：按项目分组、状态 / 环境筛选（持久保存，筛选胶囊可一键清除）、分支胶囊、草稿标记、归档与「已归档」列表。
- 右栏：「会话」详情卡片（环境、上下文用量、改动、计划、任务、子代理、连接器，可拖动排序）+ 浏览器式可关闭工具标签（Diff / 终端 / 计划等，右键菜单、「+」打开工具）；顶栏分支 / 环境工具条与 Git 操作。

### 应用图标
- 应用图标换为 C5（白色圆角底 + 黑色鹤，自带圆角底板）。`scripts/make-icons.mjs` 与 `desktop/electron/prepare-icons.mjs` 不再额外加印章与圆角，避免二次圆角；可遮罩图标与 apple-touch-icon 为底板色 #FBFBFE 实底、鹤在安全区内。配对页的品牌图不再加边框与圆角。

### 测试
- 新增 `ui/src/__tests__/r17-6-panes.test.tsx`（21 项）；`test/desktop-icons.test.ts` 的图标断言改为 C5 的特征（透明外角、浅色底板、黑色墨迹、朱红鹤顶）。

## [Unreleased] — R17.5 界面：左右侧栏与两种模式的质感（2026-11-25）

### 左右侧栏（两种模式共用的机制）
- 左右侧栏可分别收起 / 展开：顶栏按钮带 `aria-expanded` 与 `aria-controls`；快捷键 Ctrl/⌘+B（左），Ctrl/⌘+Alt+B 或 Ctrl/⌘+I（右）。快捷键集中在 `ui/src/lib/pane-shortcuts.ts`，富文本编辑器里 Ctrl+B 仍是加粗。
- 拖动调宽：Code 左 220–440 / 右 300–680，Bot 左 240–420 / 右 300–600；双击把手恢复默认（Code 280 / 380，Bot 300 / 340），键盘 ←/→、Home/End、Esc 取消拖动，宽度与开合状态按模式分别保存在 `crane_layout_v1`。
- 桌面收起为平滑滑出（内容宽度不变、不重排），减少动态效果时立即切换。
- 断点统一：≤1100px 右栏变为浮层抽屉，≤760px 左右都变为带遮罩的抽屉，Esc 关闭、焦点进入抽屉并在关闭后回到触发按钮（沿用 `use-drawer-layer`）。
- 右栏标签行不再截断：横向滚动，不省略文字。

### 两种模式各自的设计
- **Code 模式**（参考 Claude Code 桌面版与 T3 Code）：三栏贴边、细线分隔；左栏为按项目分组的紧凑线程树（项目色块字标、28px 行、运行中脉冲点、「运行中 / 待审批 / 失败」胶囊、顶部运行 / 待处理计数）；右栏为「改动 · PR 与工单 · 终端」下划线标签、等宽文件列表与状态字母；线程标题栏改为贴边的实底栏。收起左栏即完全隐藏。
- **Bot 模式**（参考 BotArk）：暖纸色底，对话舞台与详情面板为浮起的圆角卡片；左栏置顶 Bot 为大头像磁贴，房间显示成员头像簇；收起左栏后保留 72px 头像栏；右栏以 Bot 头像、名字、在线状态开头，下接分段控件与分区卡片，新增「关于」卡片。
- 朱红（鹤顶红）只作为很小的选中标记出现；深色模式两套独立配色，正文与辅助文字对比度均 ≥ 4.5:1。

### 测试
- 新增 `ui/src/__tests__/r17-5-sidebars.test.tsx`（13 项）：快捷键映射、按模式保存开合与宽度、断点一致、顶栏 ARIA、双击复位、Code 状态胶囊、Bot 头像栏、房间头像簇、Bot 详情头部与不截断的标签行。

### 未改动
- R17 Bot 表情形状与眼睛逻辑（`botFaceMark.ts`、`BotMotionAvatar.tsx`）、Core 运行时行为、应用图标。

## [0.10.0] — 2026-11-18

**Crane v0.10.0 正式版** —— 本地优先的个人多角色 Agent 运行时与原生客户端套件。

### 核心运行时与角色体系
- **角色即独立运行时**：每个角色拥有独立的人格（`persona`）、关键词触发世界书（`worldbook`）、长期记忆（`MEMORY.md`）、专属/共享号池绑定、工具白名单、声明式本地脚本工具（`scriptTools`）、细粒度权限规则（`deny` 优先）、独立文件系统工作区与影子 Git 快照库。
- **单链防环角色继承（`extends`）**：支持最多 5 层父子角色配置继承与字段级增量覆盖，严格隔离派生角色的 `id`、记忆与工作区目录；角色编辑器内置离线人格与工具边界自检台（`POST /api/roles/:id/eval`），支持导入 SillyTavern v2/v3 角色卡。
- **崩溃安全的事件溯源会话日志（`SessionLog`）**：每一步实时追加落盘并单调递增事件 ID，支持断线按 `Last-Event-ID` / `?since=` 续传回放、崩溃重启后待批请求重问、任意事件节点会话分叉（`POST .../fork`，含压缩边界 ID 自动重映射）、运行中插话与排队（`steer` / `queue`）、切换模型留痕（`model_switched`）及空回复单次重试（`retryEmptyOnce`）。
- **Plan / Ask / Act 三态模式、双模型与自动压缩**：支持只读调查后提交计划卡片（`exit_plan`）、置顶待办清单（`todo`）、按可用账号最小上下文窗口触发自动压缩并从磁盘重建上下文、超长工具输出头尾保留与分段读取（`read_output`），以及 `model` / `fastModel` 双模型分工。
- **跨角色任务委派与鹤群（Rooms）**：受 `delegates` 白名单、最大深度 4 层与总预算 8 子任务保护的隔离会话委派（`task`），以及支持 `@角色` 点名轮流发言的多角色群聊。
- **技能（`SKILL.md`）、零依赖 MCP 与外部官方 CLI Runtime**：兼容 Agent Skills 规范（按需加载、SHA-256 变更追踪、`allowed-tools` 仅收窄权限）；内置零依赖双代际 MCP 客户端（`2026-07-28` 无状态与 `2025-11-25` 握手协议，含描述哈希固定 `mcp-pins`）；支持以 T3 Code 式外部 Runtime 驱动本机 Claude Code、Codex、Gemini CLI、Copilot、Qoder、Kimi、Cursor 等官方 CLI 并接入统一审批门禁。

### 原生桌面、Android 客户端与免中继手机遥控
- **原生桌面交付**：提供跨平台 Electron 桌面端（Windows NSIS 安装包 `Crane-Desktop-0.10.0-win-x64.exe` 与免安装版，另配置 macOS DMG/ZIP 与 Linux AppImage/deb 目标；内嵌 Core 进程、托盘状态与菜单）及零依赖 C# 5 编译的 Windows 便携启动器（`dist/Crane/Crane.exe`）。
- **原生 Android 客户端（API 29+）**：Java 原生工程，采用 Android Keystore AES-GCM 加密保存服务器与设备令牌，支持 `crane://pair` 深链、多地址自动回退与 `&cert256=` 自签 TLS 证书叶子指纹钉扎。
- **多链路发现与双向实时同步**：支持家庭 Wi-Fi 局域网、Tailscale / WireGuard CGNAT（`100.64.0.0/10`）与自有域名 HTTPS 反向代理（`--api-only --public-url`）；2 分钟一次性配对码与来源限速；通过 `/api/events` SSE 在桌面与手机间实时同步对话、模式、待办、四级权限审批与视频审片。

### 活水号池与多网关路由引擎
- **内置预设与官方登录**：内置 DeepSeek、Kimi（含 Kimi Code）、MiniMax M Plan、Xiaomi MiMo Token Plan、GLM / Z.ai、Qwen DashScope、OpenRouter、SiliconFlow、Gemini、OpenAI、Anthropic、Ollama、LM Studio、`hark2api`（`18611`）、`muse-local`（`18612`）、`new-api` 预设；原生实现官方公开的 Sign in with ChatGPT（PKCE + JWKS 验签 + `/v1/responses`）。
- **10 种路由策略与错峰费率**：支持 `rotate`、`order`、`weight`、`cheap`、`expiring`、`usage`、`fast`（实测首字延迟）、`drain`、`smart`、`pace` 调度模式，支持跨午夜 `rateWindows` 时段倍率（同步计入成本账本）、`group/<id>` 路由组与可解释路由时间线。
- **代理隔离、模型映射与 Magpie 用量无损同步**：支持 BotHub 式 1:1 固定代理池绑定（凭据密存、视图打码）、多分隔符批量导 Key、New API 通配 `modelMap` + `autoDisableAfter` 连续失败自动熔断、`magpie://` URI 导入、CC Switch 隔离 CLI 环境片段生成，以及 `~/.magpie/usage.jsonl` + CSV 历史账本无损去重同步。

### 垂直角色工具链：视频工作室、科研溯源与安全守卫
- **InkoAI 12 工具 AI 视频工作室**：`video-director` 角色卡刻意留空（`card-placeholder`），引擎注入端到端工作流；支持一句话策划与全自动管线（`video_plan` / `video_autopilot`）、Wan 异步生图生视频、多镜头非线性时间线装配（`video_edit`：剪裁、转场、SRT/WebVTT 字幕、人声+BGM 闪避混音）、EBU R128 `-16 LUFS` 响度均衡与 MP4 `+faststart` 优化（`video_optimize`，含零依赖纯 TS 媒体回退引擎）、RFC 9110 Range 流媒体审看（`video_review`）及五件套导出（`video_export`）。
- **学者引文账本与五元组归档**：支持网页/本地文本逐字引文 SHA-256 登记与复核（`evidence_add` / `evidence_list` / `evidence_check`）、本地 Zotero 回环检索与 `.bib`/`.csl.json` 解析（`zotero_search`），以及 Claude Science 式五元组可复现归档导出（`provenance_export`）。
- **守卫只读排查与可恢复隔离区**：提供脱敏密钥与依赖锁文件清点（`workspace_scan`，显式维持 `CVE=not_checked` 诚实边界）、经 `exec` 审批的 Windows 安全体检（`system_health`），以及经 `write` 审批的开发残余可恢复隔离与 SHA-256 校验还原工具（`workspace_quarantine`）。
- **纵深安全基线**：子进程环境变量白名单清洗、逐跳 DNS 校验防 SSRF 与 DNS Rebinding、`lstat` 全祖先链防符号链接/Junction 逃逸、影子 Git 检查点无损回滚、全链路日志密钥脱敏及哈希链防篡改审计日志（`AuditLog`）。
