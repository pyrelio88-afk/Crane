---
status: accepted
date: 2026-11-30
deciders: Orchestrator（待 R1i 复审确认）；提出：Builder（R1i，R1-24 / R1-26）
---

# 0006 注意力枚举 + StatusDot / Badge / Skeleton / EmptyState：轻量组件 + 每原语一个 CSS 文件；不建 ScrollArea，不引入依赖

## 背景与问题

D-13：会话/头像状态有多套词汇——`ProjectSidebar` 的 `running/attention/failed/idle`、`data-state="done"`、头像 `CraneBotStatus = online/busy/attention/offline/error`、工具调用 `run/fail`、服务端后台任务 `running/done/queued`、作业 `paused`。状态点 `.crane-thread-dot` 在 `tokens.css`、`workspace.css`、`modes.css`、`r176.css` 四处被定义与覆盖（尺寸 5px 还是 6px 取决于所在 stage 和层叠顺序，颜色靠 `!important`），另有 `.crane-sr-idle` 第二种空闲点；计数/状态小药丸 `.crane-isec-count`、`.crane-thread-pill`、无调用方的 `.crane-unread` 分散在 r176/r177/modes；骨架 `.crane-botpool-skel` + `r9-shimmer`（对纯色背景做 `background-position` 动画，实际从未动过）；空状态 `.crane-empty-state` 结构在各处手写。

spec §四.1 要求一个注意力词汇（进行中 / 需要你 / 完成未读 / 出错），R1-24 建 `Badge`、`StatusDot` + `lib/attention.ts`，R1-26 建 `ScrollArea`、`Skeleton`、`EmptyState`。约束：spec §五 依赖策略（新依赖须 ADR，按总复杂度 = 代码量 + 概念数 + 依赖数 + 迁移成本选最低）；`components/ui/` 处于依赖最底层（depcruise `ui-primitives-no-upward`：不得 import `features/`、`modes/`、`stream/`、`store/`）；头像为冻结资产（❄ 只用不改）。

## 考虑的方案

| | ① 只有 CSS 约定 | ② 轻量组件 + 每原语一个 CSS 文件（选中） | ③ 组件 + Radix（`@radix-ui/react-scroll-area` 等） |
| --- | --- | --- | --- |
| 形态 | 统一类名（如 `.crane-dot[data-attention]`），调用点继续手写 `<span>`，状态到类名的换算留在调用点 | `lib/attention.ts`（类型 + 中文名 + 旧值映射 + `sessionAttention`）；`components/ui/StatusDot.tsx`、`Badge.tsx`、`Skeleton.tsx`、`EmptyState.tsx`，各配 `status-dot.css`、`badge.css`、`skeleton.css`、`empty-state.css` | 同 ②，ScrollArea（以及以后的其它容器）用 Radix 实现 |
| 代码量 | 0 行 TS，约 60 行 CSS | `attention.ts` 62 行；4 个组件合计 83 行；4 个 CSS 合计 62 行 | ② + Radix 包装层，ScrollArea 自带 JS 滚动条 |
| 概念数 | 1 组类名，但旧值→状态的换算、可访问名称、“计数为 0 不渲染”仍由每个调用点各写一次 | 1 个枚举（5 值）+ 4 个组件；`toAttention` 是旧值的唯一入口 | ② + Radix 的 Root/Viewport/Scrollbar/Thumb 结构 |
| 依赖数 | 0 | 0 | +1 及其传递依赖 |
| 迁移成本 | 低，但不可强制：旧 `data-state` 值仍能写进 DOM | 中：7 个调用文件（下表）；类型挡住非法状态值 | ② + 所有滚动容器改结构，且全局滚动条样式（`tokens.css` `scrollbar-color` / `::-webkit-scrollbar`）要与 Radix 滚动条二选一 |
| a11y | 无保证 | StatusDot 默认 `role="img"` + 状态名，旁边有同义文字时 `decorative` → `aria-hidden`；Skeleton 恒 `aria-hidden`（容器负责 `role="status"`）；EmptyState 用标题 `aria-labelledby` | 同 ② |

① 代码最少，但词汇统一只是名义上的：换算表与 a11y 规则仍散在调用点，D-13 不会关闭。③ 只多了 ScrollArea，而 ScrollArea 本身不该建（见下）。**选 ②。**

## 决策

### 注意力枚举（`ui/src/lib/attention.ts`）
- `Attention = "idle" | "running" | "needsYou" | "doneUnread" | "error"`；`ATTENTION_LABEL` 为中文名（空闲 / 进行中 / 需要你 / 完成未读 / 出错）。
- `toAttention(value)`：旧状态字符串的**唯一**映射表（`running/attention/failed/idle/done`、头像 `online/busy/attention/offline/error`、工具 `run/fail`、检查器后台任务 `running/done/queued`、作业 `paused`），未知值 → `idle`。生产调用方（R1i 复审 S-1 后）：`BotWorkbench` 检查器“后台任务与子代理”的 `task.state`（`running/queued/done`，来自 `inspector-model.ts` `DemoInspector.tasks`），取代原先手写的同一映射，逐值相同、像素不变（测试 `r1-24-attention` 固定等价）。其余来源（头像 `CraneBotStatus`❄、工具调用 `run/fail`、`BotWorkbench` 的 `busy/online/offline`）在 R2-04 接线。
- `sessionAttention(thread)`：Code 会话的状态判定（待审批或记录损坏 → 需要你，优先于进行中；停止后失败 → 出错），`ProjectSidebar` 的列表与筛选共用它。
- **`doneUnread` 暂时承担“完成”**：仓库里还没有已读追踪，所有“已完成”（MCP 就绪、子代理完成、后台任务完成）都映射为 `doneUnread`，外观就是原来的绿色点。已读追踪落地后，已读的完成项应改为 `idle`（R2-04）。

### 原语（`ui/src/components/ui/`）
- `StatusDot`：会话 / Bot **注意力状态**的唯一状态点，6px，颜色只由 `data-attention` 决定（token），`running` 在允许动效时呼吸 + 外扩，其余静止；未分层（与被替换的规则相同），行/列表样式改不了它的尺寸，调用点只加外边距。另有两种 7px 状态点不表达注意力、本轮未迁：账号健康点 `.crane-botpool-dot`（`BotPoolModal.tsx:225`、`BotAccountsSection.tsx:54`，signed-in / expired）与终端进程点 `.crane-terminal-strip-dot`（`AgentWorkbench.tsx:824`，running / exited）；迁移会带来 7→6px 的视觉变化，登记在 DUPLICATES D-13，收敛见 TASKS R2-04a。
- `Badge`：`count` 形态（非正数不渲染，超过 `max`（默认 99）显示 `99+`）与 `attention` + 文字形态（状态药丸）。
- `Skeleton`：一条占位条，高度由调用点给；允许动效时透明度呼吸，减少动效时静止。
- `EmptyState`：可选插图（`media`）、一个标题、可选正文、操作区。**不 import 头像**：插图由调用方传入（如 `<CraneBotAvatar … />`）。`components/ui/` 是最底层，现行 depcruise 规则 `ui-primitives-no-upward` 只禁止它 import `features|modes|stream|store`，并未禁止 `components/`；但 `stream/` 只允许 import `components/Icons.tsx`（`ui-stream-no-components`，R1-15c 计划放行 `stream/ → components/ui/`），若原语依赖 `components/CraneBotAvatar.tsx`，放行 `components/ui/` 就等于间接放行头像。由调用方传 `media` 避开这条依赖，也让冻结头像保持“只用不改”。
- 样式：每个原语一个 CSS 文件，只用 token。`main.tsx` 中 `status-dot.css`、`badge.css`、`skeleton.css` 位于 `r176.css` 之后、`button.css` 之前（`button.css` 必须紧挨 `r177.css`，ADR-0005；四个原语的选择器互不相交，这一顺序不改变任何元素的层叠结果）；`empty-state.css` 原样搬自 `r178.css`，放在 `r178.css` 之前，选择器与层叠位置不变。

### 不建 ScrollArea（Deletion Test 不通过）
假设建一个 `ScrollArea` 再删掉它：调用点只需写回 `overflow-auto`，复杂度不会转移到任何地方——滚动条外观已经由 `tokens.css` 的全局 `scrollbar-color` / `scrollbar-width` 与 `::-webkit-scrollbar` 回退统一处理，仓库内 25 处 TSX `overflow(-y)-auto` 与 18 处 CSS `overflow: auto` 没有共享的额外行为（无自定义滚动条 JS、无滚动阴影、无虚拟化）。这样的包装是浅模块，不建；Radix ScrollArea（方案 ③）会引入第二套滚动条实现，否决。以后若出现真实的共享行为（滚动阴影、保持滚动位置、虚拟列表），再按需另起 ADR。

### 迁移（本轮）
| 文件 | 旧 | 新 |
| --- | --- | --- |
| `modes/agent/ProjectSidebar.tsx` | 本地状态推导 + `.crane-thread-dot` / `.crane-sr-idle` / `.crane-thread-pill` | `sessionAttention` + `StatusDot` / `Badge attention` |
| `modes/agent/CodeChrome.tsx` | 子代理、MCP 列表 `.crane-thread-dot[data-state]` | `StatusDot`（带可读名称） |
| `modes/bot/BotRosterSidebar.tsx` | `.crane-thread-dot.crane-bl-dot[data-state]` | `StatusDot`（进行中 / 有新消息） |
| `modes/bot/BotWorkbench.tsx` | 后台任务、作业 `.crane-thread-dot` | `StatusDot decorative`（旁边已有文字） |
| `modes/bot/InspectorSection.tsx` | `.crane-isec-count` + `count > 0 &&` | `Badge count` |
| `components/BotPoolModal.tsx` | `.crane-botpool-skel`、手写空状态 / 出错状态 | `Skeleton`、`EmptyState`（空状态加毛绒头像 `media`） |
| `modes/bot/RoomStage.tsx`（复审 S-2） | 手写 `section.crane-empty-state` | `EmptyState`（头像叠放经 `media`，选择器不变） |

同批删除：`tokens.css`、`workspace.css`、`modes.css`、`r176.css` 中的 `.crane-thread-dot*` 规则、`crane-code-ping` keyframes、`.crane-thread-pill*`、`.crane-sr-idle`、`.crane-isec-count`、`.crane-unread`（r176 + r177，无调用方）、`r179.css` 的 `.crane-botpool-skel` + `r9-shimmer`，以及 `r178.css` / `r179.css` 中各一条 `.crane-empty-sub` 规则，复审 S-4 又删除了 `tokens.css` 中剩下的同名死规则（TSX 中早已无此类）；`r178.css` 空状态基础规则移入 `empty-state.css`。`ui/src` 非测试代码中这些类名只剩原语 CSS / `attention.ts` 注释里的出处说明。

## 后果

- 好处：注意力状态点、计数、状态药丸、骨架、空状态各只有一个来源；已接入新词汇的旧状态值都经 `toAttention` 或 `sessionAttention` 进入，生产代码中没有第二份手写映射；尚未接入的来源（见下）仍保留旧词汇，没有被另行翻译；非法状态值被类型挡住。
- 有意视觉变化（全部经截图确认，见 `/workspace/crane/shots/R1i/DIFF.md`）：
  1. Bot 检查器“后台任务与子代理”的状态点 5px → 6px（旧 `workspace.css` 的 5px 规则只在 Bot stage 生效，Code stage 一直是 6px）；
  2. 空闲点统一为原 `.crane-sr-idle` 的样式（1.25px `--fg-3` 描边、透明度 .55），影响 MCP 未就绪、暂停的作业、排队中的子代理——原来是 1px `--line-2` 描边；
  3. Bot 算力舱空状态新增毛绒头像（56px，`seed="crane"`）；
  4. 骨架屏改为透明度呼吸（原动画对纯色背景移动 `background-position`，看不出变化）；减少动效时静止，截图 harness 下不可见。
- 代价：`toAttention` 目前只有一个生产调用方（`BotWorkbench` 检查器任务），其余来源在 R2-04 接线；`doneUnread` 在已读追踪出现前语义偏宽；Bot 侧栏“有新消息”沿用 `needsYou`（琥珀色，保持原外观），按 spec 词汇它更接近 `doneUnread`，留给 R2-04 定。`RoomStage` 讨论室空状态已在复审 S-2 中迁到 `EmptyState`（`media` 传头像叠放，`className="crane-room-empty"`，选择器不变，像素一致，见 `/workspace/crane/shots/R1i/DIFF.md`）；其余手写空状态（`BotStage`、`AgentThreadView`）与各列表的加载 / 出错状态归 R7-02。账号健康点、终端进程点见上（R2-04a）。
- 包体（vite build，base = r1g-pass `412ba09` `/workspace/crane/logs/R1i-final/base-build.log`，new = 本分支 `/workspace/crane/logs/R1i-final/build-ui.log`）：`index.css` 252.35 → 251.09 kB（**−1.26 kB**，gzip 42.76 → 42.58）；`index.js` 66.42 → 66.42 kB（不变）；`BotPoolModal` chunk 12.82 → 13.10 kB（+0.28 kB，gzip 4.88 → 5.05，EmptyState / Skeleton 与头像引用）。无新依赖。
- 测试：`ui/src/__tests__/r1-24-attention.test.tsx`（11 例）、`r1-26-primitives.test.tsx`（7 例）。
