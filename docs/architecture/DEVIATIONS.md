# 规范偏离清单（R0 基线 `r-base` = `cc4f1ce`）

> 对照 spec §四/§五 的规范，记录 r-base 的偏离、数量与证据。可复现的数字由 `node scripts/arch-metrics.mjs [--deep]` 给出；
> 一次性分析（死选择器、keyframes）用到的脚本与原始输出在仓库外 `/workspace/crane/logs/R0/arch/`（`dead.json`、`css.json`、`knip*.out`）。

## 1. 裸十六进制色值（规范：颜色只在 tokens.css）

正则：`(?<![\w&/-])#(?:[0-9a-fA-F]{8}|{6}|{4}|{3})\b`，CSS 先去注释，TS 去注释后计数。

### 1.1 CSS（tokens.css 以外）：**267**

| 文件 | 个数 | 说明 |
| --- | ---: | --- |
| styles/r177.css | 83 | 轮次样式 |
| styles/modes.css | 63 | 轮次样式 |
| styles/r176.css | 58 | 轮次样式（含头像相关） |
| styles/system.css | 57 | 自带一套 `--cr-*` token 定义（见 §2.2），其值为裸色。✅ R1c（R1-07）：整块移入 tokens.css，system.css 0 |
| styles/r179.css | 3 | |
| styles/r178.css | 2 | |
| components/crane-avatar.css | 1 | ❄ 冻结资产 |
| styles/r177-bot-net.css、workspace.css、modes/bot/bot-inspector.css | 0 | |

tokens.css 自身 56 个（允许）。

### 1.2 TS/TSX（非测试、不含 `generated/`）：**93**

| 文件 | 个数 | 说明 |
| --- | ---: | --- |
| modes/agent/TerminalOutput.tsx | 32 | xterm ANSI 调色板（应改为读取 CSS 变量） |
| components/CraneBotAvatar.tsx | 28 | ❄ 冻结（着色算法与配饰色），只能像素中性搬迁 |
| lib/bot-appearance.ts | 22 | Bot 颜色表（数据），❄ 头像颜色映射 |
| components/hebaoMark.ts | 4 | 死文件（D-12）；✅ R1b 已删除 |
| components/BotMotionAvatar.tsx | 3 | 死路径（D-12） |
| components/botFaceMark.ts | 2 | |
| avatar/plushMaterial.ts | 1 | ❄ |
| lib/avatar-theme.ts | 1 | `#C83E2B` 默认印章色（`avatar-theme.ts:4`；R1g 后文件只剩 `parseSealSpec`，7 行） |

另：`generated/brand-icons.ts` 323 个（品牌 SVG 数据，❄，计入豁免）；`src/bots.ts:121-127` `accentColor` 7 个（服务端数据）。

## 2. 圆角

### 2.1 魔法圆角值：CSS **1**、TSX **6**
- CSS：`styles/system.css:425` `.crane-brand-raster { border-radius: 22.5%; }`（❄ 品牌图标栅格裁切）。✅ R1c（R1-09）：列入 `scripts/arch/collect.mjs` 的 `RADIUS_EXEMPT`（按文件 + 完整规则精确匹配），指标计 0。
- ✅ R1c（R1-09）：TSX 6 处全部改用 token（气泡 18px → 新 `--radius-bubble`，保值；审批卡 14px → `--radius-lg`；StreamingMessage 代码块 12px / 表格 11px → 新 `--radius-code: 12px`，表格 1px 变化留 Visual QA）。原记录——TSX 任意值：`modes/bot/BotStage.tsx:1065`、`:1089`（`rounded-[18px]`）、`:1151`（`rounded-[14px]`）；`modes/bot/RoomStage.tsx:654`（`rounded-[18px]`）；`stream/StreamingMessage.tsx:86`（`rounded-[12px]`）、`:122`（`rounded-[11px]`）。
- 其余 CSS 圆角声明均引用变量（`var(--cr-r-*)` / `var(--radius-*)`），Tailwind 命名类 `rounded-full` 45、`rounded` 11、`rounded-lg` 8、`rounded-md` 5、`rounded-2xl` 1、`rounded-sm` 1。

### 2.2 圆角 token 有两个来源（违反 SSoT）
- ✅ R1c（R1-06）：`tokens.css` 的 `@theme static` 为唯一定义；`--cr-r-*` 与 `system.css` 的覆盖、`tokens.css` @layer base 的重复行删除；唯一别名 `--cr-r-1` 留给冻结的 `BrandIcons.tsx`。
- `styles/tokens.css:4-11`（`@theme`：`--radius-xs..3xl`、`--radius-full`）与 `tokens.css:136` 再次定义 `--radius-sm/md/lg/xl`；
- `styles/system.css:42-46` 定义 `--cr-r-1: 8px`、`--cr-r-2: 14px`、`--cr-r-3`、`--cr-r-pill`，`system.css:124` 又**覆盖** `--radius-sm/md/lg/xl` 为 `var(--cr-r-*)`。
- `DESIGN.md` §4 写的是 6/8/12/16/20–24px 五档，与代码（8/14/9999 三档，`system.css:42` 注释 “strictly 3 non-zero tiers”）不一致——文档过期。

## 3. 轮次样式文件

`main.tsx:6-16` 按 tokens → workspace → modes → r176 → r177 → r177-bot-net → r178 → r179 →（bot-inspector、crane-avatar）→ system 的顺序全局引入；`modes/bot/BotStage.tsx:6` 再次 import `r177-bot-net.css`、`modes/bot/BotWorkbench.tsx:18` 再次 import `bot-inspector.css`、`components/CraneBotAvatar.tsx:8` import `crane-avatar.css`。

| 文件 | 行 | 规则块 `{` | 类选择器 | 死类 | 仅测试引用 | 死+仅测试 % | 裸色 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| tokens.css | 2688 | 441 | 126 | 17 | 3 | 15.9% | 56 |
| r177.css | 752 | 276 | 145 | 6 | 5 | 7.6% | 83 |
| r176.css | 739 | 534 | 261 | 8 | 3 | 4.2% | 58 |
| system.css | 546 | 180 | 115 | 2 | 3 | 4.3% | 57 |
| modes.css | 524 | 220 | 86 | 14 | 2 | 18.6% | 63 |
| r178.css | 278 | 123 | 77 | 12 | 10 | 28.6% | 2 |
| r179.css | 206 | 95 | 55 | 5 | 4 | 16.4% | 3 |
| workspace.css | 160 | 78 | 42 | 5 | 0 | 11.9% | 0 |
| r177-bot-net.css | 126 | 62 | 30 | 0 | 0 | 0% | 0 |
| **合计（9 个轮次文件）** | **6019** | | 655（去重，含组件 CSS） | **51**（去重） | **18**（去重） | **10.5%** | 322 |

方法：从选择器中抽取 `.class`，在 `ui/src` 非测试 TS/TSX 与 `ui/index.html` 中做**整词**匹配；若类名的某个前缀以 `` `prefix-${…}` `` 形式出现在源码中则视为动态使用（不计为死）；`xterm-*` 库类排除。是估计值：遗漏“完全动态拼接”的类会把活类误判为死（偏高），以子串出现的注释会把死类误判为活（偏低）。

✅ R1c（R1-10）：51 个死类全部删除；仅测试引用 18 个中删除 10 个（crane-empty-art、crane-empty-inline、crane-palette-foot、crane-palette-empty-sub、crane-eval-ghost、crane-eval-empty-sub、crane-form-foot-hint、crane-material-regular、crane-form-label、crane-dialog），保留 8 个（crane-unread、crane-empty-sub、crane-bot-about-desc、crane-composer-hints、crane-bot-tile：测试断言规则内容；crane-shape-cell：R1-13；crane-avatar-think：R1-14；reicon：reicon-react 生成，实际在用）。同法复算：死 0、仅测试 8 / 594 个类。

死类清单（去重后 51 个，按文件）：
- tokens.css：crane-account-trigger、crane-bot-idle-alive、crane-bot-menu-divider、crane-bot-menu-label、crane-bot-spark、crane-card、crane-card-actions、crane-glass-composer、crane-glass-top、crane-material-thick、crane-material-thin、crane-mobile-navigation、crane-mode-menu、crane-mode-option、crane-mode-trigger、crane-msg-row、crane-select-compact
- modes.css：crane-bot-about、crane-bot-identity-sub、crane-bot-inspector-actions、crane-bot-inspector-head、crane-bot-row、crane-bot-tile-face/-main/-menu/-name、crane-bot-tiles、crane-code-subhead、crane-room-new、crane-stage-header、crane-status-dot
- r176.css：crane-bl-pinned、crane-bot-tile-face/-main/-menu/-name、crane-bot-tiles、crane-sr-empty、crane-unread-tile
- r177.css：crane-bot-inspector-actions、crane-bot-tile-menu、crane-bot-tile-name、crane-code-block、crane-mode-menu、crane-mode-trigger
- r178.css：crane-empty-art-badge、crane-empty-art-ring、crane-eval-empty、crane-eval-empty-cols、crane-eval-ghost-dot/-head/-line/-metrics、crane-form-panel、crane-palette-empty-art、crane-swatch-custom、is-invalid
- r179.css：crane-eval-ghost-dot/-line/-metrics、crane-form-panel、crane-host-note
- system.css：crane-dialog-title、crane-mode-menu
- workspace.css：crane-account-trigger、crane-bot-presence、crane-bot-row、crane-mode-trigger、crane-stage-header
- bot-inspector.css：crane-web-inspector-proxy

“仅测试引用”的类（18 个，删除前须同批改测试）：crane-bot-about-desc、crane-bot-tile、crane-avatar-think、crane-unread、crane-dialog、crane-shape-cell、reicon（可能由 reicon-react 生成，需人工确认）、crane-empty-art、crane-empty-inline、crane-empty-sub、crane-eval-empty-sub、crane-eval-ghost、crane-form-foot-hint、crane-form-label、crane-palette-empty-sub、crane-palette-foot、crane-composer-hints、crane-material-regular。

层叠覆盖：同一个类在 **≥2 个** CSS 文件中出现规则的有 **200** 个，**≥3 个**文件的有 **64** 个；`crane-kbd`、`crane-workbench`、`crane-navigation`、`crane-main` 在 6 个文件中都有规则（modes/r176/r177/system/tokens/workspace），`crane-icon-button`、`crane-composer-card` 在 5 个文件。

### 3.1 未使用的 @keyframes：12 个
- ✅ R1c（R1-10）：删除 `crane-drawer-right-in`、`crane-mark-pop`，以及删死类后失去唯一引用的 `crane-bot-spark`、`crane-bot-idle-alive`；剩 10 个头像 keyframes（R1-14）。
全仓 CSS 定义 43 个 keyframes（无重名）。没有任何 `animation` 引用、源码也不出现其名字的 10 个：`crane-avatar-breathe`、`crane-avatar-breathe-sm`、`crane-avatar-hop`、`crane-avatar-idle-gesture`、`crane-avatar-poke`、`crane-avatar-react`、`crane-avatar-scan`、`crane-avatar-work`（均在 `r176.css:84-125`）、`crane-drawer-right-in`（`tokens.css:1922`）、`crane-mark-pop`（`r176.css:12`）。另 `crane-avatar-wing-flap`（`r176.css:83`）、`crane-avatar-idle-trim`（`r176.css:97`）的名字只作为 rig 钩子类名出现在 `CraneBotAvatar.tsx:263,275,327,336,483-486`，**没有作为动画使用**。`r176.css:61-64` 注释承认：“No CSS keyframe animates the avatar body or eyes any more… kept only as the motion envelope the containment tests check”。

## 4. av1-avatar-containment 测试检查已不使用的 keyframes

- `ui/src/__tests__/av1-avatar-containment.test.ts:13` 读取 `styles/r176.css`；`:15-25` 用正则解析 `@keyframes`；`:26` `KF = frames("crane-avatar-breathe") + frames("crane-avatar-breathe-sm") + frames("crane-avatar-work")`；`:52-66` 用这些帧检查眼睛与配饰包络。
- 三个 keyframes 定义在 `r176.css:84`、`:85`、`:103-108`，**无任何 `animation` 引用**（§3.1）。待机动画实际由 `ui/src/avatar/idleEngine.ts`（❄）写 transform。
- 同类问题：`ui/src/__tests__/r18-avatar-svg-edge.test.ts:51` 读 `r176.css`，`:82-86` 使用 `crane-avatar-breathe`、`crane-avatar-idle-gesture`、`crane-avatar-work`。
- 影响：测试断言的是一组死数据，不约束真实动画；删除这些 keyframes 会让两份测试失败。修法（TASKS R1-12）：把包络改为从 `idleEngine.ts` 导出的振幅常量计算（像素中性），再删 keyframes；测试数量不减。

## 5. 超过 400 行的文件

### 5.1 src/（29 个）
server.ts 3256 · engine.ts 3232 · video.ts 1473 · profiles.ts 1104 · tools/zotero.ts 1086 · gateway/server.ts 1069 · bots.ts 1069 · vault.ts 1020 · provider-instances.ts 936 · role.ts 895 · plugins/registry.ts 893 · runtimes/external.ts 884 · plugins/installer.ts 881 · tools/guard.ts 843 · video-media.ts 826 · rooms.ts 817 · accounts.ts 802 · worktrees.ts 799 · bot-compute.ts 747 · mcp.ts 703 · quota-aggregator.ts 658 · botark-migrator.ts 639 · plugins/worker-runner.ts 637 · routing.ts 596 · context.ts 577 · net/local-proxy-bridge.ts 514 · channels/manager.ts 491 · session.ts 442 · tools/index.ts 423

### 5.2 ui/src 非测试 TS/TSX（21 个）
components/QuotaConsoleModal.tsx 2115 · modes/bot/BotRosterSidebar.tsx 1845 · components/botFaceMark.ts 1589 · modes/bot/BotWorkbench.tsx 1550 · modes/bot/BotStage.tsx 1239 · components/FlowDownKit.tsx 1075 · modes/agent/AgentWorkbench.tsx 976 · components/BotMotionAvatar.tsx 974 · modes/bot/RoomStage.tsx 806 · modes/agent/ProjectSidebar.tsx 709 · components/CraneBotAvatar.tsx 706 ❄ · modes/agent/CodeChrome.tsx 684 · modes/agent/AgentModeWorkspace.tsx 651 · components/PluginStoreModal.tsx 580 · avatar/idleEngine.ts 580 ❄（R1g 新增 `BODY_MOTION` 导出后 589，见 §10） · lib/use-voice-caret.ts 571 · stream/StreamingMessage.tsx 549 · components/hebaoMark.ts 515 · components/botMark3d.ts 499 · modes/agent/UnifiedComposer.tsx 497 · store/app-store.ts 409

spec §一 列出的 6 个超大文件行数全部与实测一致（QuotaConsoleModal 2115、BotRosterSidebar 1845、BotWorkbench 1550、BotStage 1239、FlowDownKit 1075、AgentWorkbench 976）。**spec 未列出但 >900 行的**：botFaceMark.ts 1589、BotMotionAvatar.tsx 974（两者属 D-12 死路径）。

### 5.3 ui/src CSS（5 个）
tokens.css 2688 · r177.css 752 · r176.css 739 · system.css 546 · modes.css 524

### 5.4 ui/src 测试（9 个）
bot-mode.test.tsx 890 · streaming-and-shell.test.tsx 713 · m12-shell-and-sidebar.test.tsx 554 · bot-stage-audit.test.tsx 549 · voice-caret-and-ux.test.tsx 518 · m13-code-bot-mention.test.tsx 507 · timeline-sync.test.tsx 490 · r17-6-panes.test.tsx 421 · bot-compute-ui.test.tsx 408

### 5.5 desktop/（3 个）
electron/bot-views.mjs 1331 · electron/main.mjs 1047 · launcher.cs 868（Windows 启动器，C#；有 `test/desktop-launcher.test.ts`）

口径：`desktop/**/*.{mjs,cjs,js,ts,cs}`（git 跟踪），锁文件 `desktop/electron/package-lock.json`（3433 行）不计。R0 初版脚本漏了 `.cs`，复审 S-01 补正。

（`test/` 下另有 22 个 >400 行，最大 `test/e2e/r6-capabilities.test.ts` 2124；`test/e2e/**` 不在 `test:core` 的 glob `test/*.test.ts` 内。）

## 6. lib/ 清单（29 个文件；生产调用方 = 非测试 import 该模块的文件数）

| 模块 | 行 | 生产调用方 | 测试调用方 | hooks | 备注 |
| --- | ---: | ---: | ---: | --- | --- |
| api.ts | 374 | 24 | 6 | — | HTTP/SSE 客户端（核心） |
| appearance.ts | 167 | 4 | 3 | — | 主题/字体持久化（localStorage 12 处） |
| audio.ts | 75 | 4 | 0 | — | 触感音效 |
| avatar-hue.ts | 35 | 2 | 0 | — | 群聊同色头像区分 |
| avatar-theme.ts | 7 | 2（CraneBotAvatar、BrandIcons ❄） | 0 | — | R1g：`useResolvedTheme` 已删（D-17），只剩 `parseSealSpec`，lib→store 反向依赖消失；文件名名不副实，改名/并入 `bot-appearance.ts` 会改冻结 `BrandIcons.tsx` 的 import，本轮不改，登记 TASKS R1-35 ⑤ |
| bot-appearance.ts | 141 | 8 | 4 | — | ❄ 外观；lib→components 反向（`:1`） |
| bot-native-view.ts | 61 | 2 | 2 | — | 类型 |
| bot-pool.ts | 128 | 4 | 3 | — | Bot 账号登录流程（MAP §3.7） |
| brand-resolver.ts | 249 | 2 | 2 | — | ❄ 品牌图标映射 |
| clean-brand-svg.mjs (+.d.mts) | 21 | 1（brand-resolver）+ scripts | — | — | |
| deferred-delete.ts | 48 | 1 | 1 | — | 单调用方；lib→store 反向（R1g：改为 `DeleteHost` 参数注入，反向依赖消失；单调用方仍在） |
| error-copy.ts | 28 | 1 | 1 | — | 单调用方（InlineFeedback） |
| ids.ts | 13 | 6 | 0 | — | |
| layout.ts | 85 | 11 | 4 | — | 面板尺寸与断点 |
| nav-slots.ts | 39 | 6 | 4 | `useNavSlots` | 跨组件事件名常量 |
| navigation.ts | 23 | 2 | 1 | — | |
| overflow-title.ts | 57 | 1 | 1 | — | 单调用方（main.tsx） |
| pane-shortcuts.ts | 25 | 2 | 1 | — | 快捷键（D-21） |
| path-ellipsis.ts | 15 | 1 | 1 | — | 单调用方 |
| place-popover.ts | 45 | 1 | 1 | — | 单调用方（D-06） |
| scroll-memory.ts | 49 | 1 | 1 | — | 单调用方 |
| terminal-chips.ts | 52 | 1 | 1 | — | 单调用方 |
| time.ts | 14 | 3 | 0 | — | |
| use-drawer-layer.ts | 202 | 4 | 3 | `useMediaQuery`、`useReversibleDrawer`、`useModalLayerGuard` | `useMediaQuery` 与抽屉无关却放在此文件 |
| use-popover-dismiss.ts | 38 | 6 | 0 | `usePopoverDismiss` | D-05 |
| use-voice-caret.ts | 571 | 4 | 1 | `useVoiceCaret` | >400 行 |
| visual-exit.ts | 30 | 2 | 1 | — | |
| workspace-preferences.ts | 34 | 13 | 0 | `useWorkspaceDraft` | |

单调用方（浅模块候选，应内联或并入调用方）：7 个（deferred-delete、error-copy、overflow-title、path-ellipsis、place-popover、scroll-memory、terminal-chips）。hooks 共 7 个，分布在 5 个文件中。

## 7. CRLF
- `git ls-files | xargs grep -lI $'\r'` = **0**；`.gitattributes` 为 `* text=auto eol=lf`；`git ls-files --eol`：`i/lf` 535、`i/-text` 96（二进制）、`i/none` 80（空或无换行）。
- 归一化提交 `cc4f1ce` 实际改动 **11** 个文件（spec 与 NEXT_AGENT_PROMPT.md:315 写的是 9 个），见 `git show --stat cc4f1ce`。

## 8. 死代码（knip@5，临时配置在 /tmp，未入库）

| 口径 | 未使用文件 | 未使用导出 | 未使用类型导出 | 重复导出 |
| --- | ---: | ---: | ---: | ---: |
| 含测试入口（测试也算使用方） | 1 | 189 | 201 | 1 |
| `--production`（只认生产入口） | 1 | 436 | 223 | 1 |

- 未使用文件：`ui/src/components/hebaoMark.ts`（✅ R1b / R1-11 已删除，未使用文件 1→0）。
- 重复导出：`ui/src/App.tsx:74`（`App`）与 `:386`（`default`）。
- 含测试口径导出最多的文件：`components/botFaceMark.ts` 16、`src/tools/roles.ts` 12、`components/botMark3d.ts` 12、`avatar/idleEngine.ts` 11、`components/BotMotionAvatar.tsx` 10、`components/CraneBotAvatar.tsx` 9、`src/plugins/registry.ts` 6。
- production 口径下 `BotMotionAvatar.tsx` 的 24 个导出（含组件 `BotMotionAvatar` 本身）全部只被测试使用，印证 D-12。
- 依赖：`ui/package.json` 的 `tailwindcss` 被报未使用（由 `@tailwindcss/vite` 使用，误报）；未列出依赖 24 处（`test/vitest/*` 用 `vitest`、`desktop/electron/*` 用 `electron`、`scripts/ui-smoke*.mjs` 用 `jsdom`），属于根包与 ui 包之间的依赖归属问题。
- 复现：`node scripts/arch-metrics.mjs --deep`。

## 9. 其他偏离
1. ✅ **已修复（R1b / R1-31）**：定时器、`runMagpieSync` 与全部 `magpie` CLI 调用已删除，只保留一次性直接导入；以下为原记录。**Magpie 运行期依赖残留**（硬规则问题，修复任务 R1-31）：`src/server.ts:254` `magpieTimer`、`:737-743` 与 `:3242-3243` 每 10 分钟 `runMagpieSync`；`src/magpie-usage.ts:58-60` 调用外部 `magpie` 可执行文件。与硬规则 “不得把 Magpie 用作…运行时依赖” 及 NEXT_AGENT_PROMPT.md §1 要求冲突（`/api/pool/sync-magpie` 已 404，`test/objective-auditor.test.ts:84-85`）。见 PENDING P-06。
2. **文档过期**：`docs/native-clients-and-self-hosting.md:34,49`、`docs/researcher-and-ai-video-workflows.md:17`、`README.md:268` 仍引用已不存在的 `src/subscriptions.ts`；`docs/video-studio.md:7` 把 Magpie 列为可绑定号池；`DESIGN.md` §3 字体栈写 Inter，实际 `tokens.css:20` 为 Geist（字体文件 `ui/src/assets/fonts/Geist-Variable.woff2`，`system.css:12-21` `@font-face`），§4 圆角档位与代码不符。（R1b 已顺带修正：上述 4 处 `src/subscriptions.ts` 引用与 `video-studio.md:7` 的 Magpie 号池描述；`DESIGN.md` 仍待 R9-03。）
3. **终端能力**：`ui/package.json` 只有 `@xterm/xterm` 与 `@xterm/addon-fit`，缺 spec §四.6 要求的 webgl/search/web-links 插件。
4. **生产代码中的演示数据**：`modes/bot/inspector-model.ts` 导出 `readDemoEnvironment`/`useDemoEnvironment`/`demoInspector`，`BotWorkbench.tsx:10` 使用；`components/TopBar.tsx:56` 渲染“演示预览”标签。
5. **ui 直接 import 服务端源码**（MAP §4.3）：3 处类型导入，使 madge 把 src 的 9 条环带入 ui 图。
6. **store 仍保留 `mode`**（`app-store.ts:102`）而 `App.tsx:296` 注释称已无模式；模式与选中对象两套概念并存。
7. **显式 User-Agent 头（13 处，版本不一）**：`src/forge.ts:178,240,299`（`Crane/1.0`）；`src/plugins/installer.ts:380,570`、`src/plugins/registry.ts:696`、`src/providers/presets.ts:42-45`（`Crane/0.10.1`，presets 注释 `:41` 说明供应商要求客户端保留真实 UA）；`src/security/net.ts:206`、`src/tools/zotero.ts:233`（`Crane/0.2`）；`src/tools/roles.ts:178`（`Crane/1 (research check)`）。值都是 Crane 的真实名称而非伪装，但版本号各自硬编码且互相矛盾，属于 “不改写请求头” 规则的边界情形，见 PENDING P-07、DUPLICATES D-33、任务 R8-13。
8. **`components/` 未分层**：spec 要求的 `ui/src/components/ui/` 不存在；原语与业务模态混放（MAP §3.1）。
9. **轮次命名**：`r176/r177/r178/r179` 与代码注释中的 `R17.6`、`RB2`、`rv-fix`、`av4` 等轮次标签遍布（如 `UnifiedShell.tsx:13,33`、`CodeChrome.tsx` 头注释），对读者无语义。

## 10. 冻结资产现状登记（修改需产品 / 冻结资产决定，不归 Builder）
1. **`avatar/idleEngine.ts` 行数上限 580 → 589（R1g 复审 S-1）**：R1-14 在冻结引擎中新增 `BODY_MOTION` 导出（5 行注释 + 4 行常量，供包络测试只读引用，值与运算顺序不变）。R1g 初版为守 580 删掉了 `step()` 内 9 个分节空行，违反 R1c S-1「禁止压行满足 max-lines」规则；修复轮恢复空行，经 `--allow-raise --reason` 上调 580→589（`scripts/arch-baseline.json` `raised` 第 2 条，Reviewer 已认可）。冻结文件本轮不能拆分。等价：恢复后与 r1c-pass 的 DOM 写入仍 1,138,542 条逐字节一致（`/workspace/crane/logs/R1g/idleEngine-equivalence.ts`）。
2. **头像说话 + 眨眼挤压时小尺寸贴边（R1g 复审 S-2）**：r18 的 ≥2% 内缩契约只覆盖稳态包络（呼吸 × 思考摆动）。冻结引擎另有说话纵向挤压 `sy × (1 ± BODY_MOTION.talkSquash)`（±1.5%）与眨眼挤压 `sy × (1 + BODY_MOTION.blinkSquish)`（+1%）；两者叠加到包络上后，以下形状 × 尺寸内缩低于 2%（实测，view-box 单位）：flower@30 **−0.17**、star@30 **0.77**、drop@30 **1.82**、clover@30 **1.94**、flower@56 **1.58**；其余形状 × 30/56/126 均 ≥2%。即 30px 头像在说话且同时眨眼的瞬间，flower 会越出盒子约 0.05px（亚像素），star/drop/clover 贴边。属冻结引擎既有行为（旧测试检查的是从未生效的 CSS keyframes，故从未发现）。现由 `r18-avatar-svg-edge.test.ts` 的特征测试固定：全体最差 ≥ −0.5%，低于 2% 的名单精确等于上表，名单或引擎振幅/几何任何变化即失败。是否改引擎振幅、几何或契约定义待决定，见 PENDING P-10。
