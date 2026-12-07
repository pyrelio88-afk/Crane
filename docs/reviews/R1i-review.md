# R1i 独立复审（Reviewer）

- 范围：`git diff 412ba09..933245a`（r1g-pass → r1i head）：`8b52cfb` R1-24/R1-26 主体、`30fd23c` SessionFlags 模块私有 + arch:update、`fd738b0` main.tsx CSS 顺序、`933245a` 文档（ADR-0006、PROGRESS、TASKS、DUPLICATES、METRICS）。
- 依据：SPEC §二/§三/§五/§六 清单 A–J；TASKS R1-24、R1-26（及 R2-04、R7-02 延后项）；ADR-0006；`/workspace/crane/shots/R1i/DIFF.md` 与 `crops/`；`/workspace/crane/logs/R1i-final/summary.txt`、`arch-final.log`、`test-frozen.log`、`build-ui.log`。
- 只读：全部用 `git -C /workspace/crane/repo show/diff/grep` 读取，没有 checkout，没有 npm 安装或启动服务，没有碰账号数据。

## VERDICT：PASS-WITH-NITS

没有硬规则 VIOLATION，没有 blocker。冻结资产没动（diff 不涉及 `ui/src/avatar/**`、`assets/brand-icons/**`、`brand-resolver.ts`、`BrandIcons.tsx`、`CraneBotAvatar.tsx`；`test:frozen` 20/20 一致）。7 个旧测试的改写强度相当，没有削弱。四处有意视觉变化都可以接受。

有 5 条 should-fix，按 SPEC §六 要在本轮修完，修完交给新的 Reviewer 快速复审修复部分。其中 S-1（`toAttention` 没有调用方，而且旁边还有手写的同一套映射）和 S-2（RoomStage 仍手写和 EmptyState 一样的结构）是本轮的核心问题。

## 我自己做的核实

1. **旧类名清零。** `git grep` 查 `crane-thread-dot|crane-sr-idle|crane-thread-pill|crane-isec-count|crane-botpool-skel|r9-shimmer|crane-unread`：在 `ui/src` 非测试代码里只剩原语 CSS 和 `attention.ts` 注释中的出处说明。`.crane-unread`、`.crane-empty-sub` 在 base（412ba09）的 TSX 里本来就没有调用方（`git grep` rc=1），删除合理。仓库其它位置只剩 `DESIGN.md:53,55,57` 还在引用（见 S-5）。
2. **`data-state` → `data-attention` 改名没有漏掉 CSS。** base 里所有 `[data-state=…]` 的会话行、状态条选择器都在已删除的规则里。现在留下的 `[data-state]` 只属于头像（❄）、终端条和 PR chip，跟本轮无关。`e2e/`、`tools/`、`scripts/` 里没有依赖旧属性的代码。
3. **层叠和尺寸。** `status-dot.css` 不分层，放在 `r176.css` 之后。r176 里选中行空闲点的规则（`r176.css:424`，特异性更高）仍然生效，和原来 `.crane-sr-idle` 选中态一致。`--code-run/attn/fail` 在 `tokens.css:2343-2345`（全局）定义，所以去掉旧的 `var(--code-run, #0284c7)` 回退值以后，Bot stage 里的点也不会失色。新规则统一加了 `position: relative`，`::after` 外扩环不会再跑到行容器上，比旧规则更稳。
4. **筛选语义等价。** `FILTER_ATTENTION`（`ProjectSidebar.tsx:75`）加 `sessionAttention`，和旧的 `statusOf` 三个分支逐一对应。`sessionAttention` 和旧 `statusOf` 的优先级一样（损坏/待审批 > 运行 > 失败 > 空闲）。localStorage 键和存的值都没变。
5. **max-lines 相关改动（逐条判定，都不属于压行）。**
   - `CodeChrome.tsx:666` `TodoList`：base 里 `SessionDetails` 和 `PlanTool` 各有一份完全相同的待办渲染，抽出后两处（`:544`、`:681`）共用。这是真正的去重，不是压行。函数体沿用了原来 PlanTool 那一份的写法。
   - `BotRosterSidebar.tsx` 删 `hoveredBotId`：base `:201` 只声明了这个 state，`setHoveredBotId` 和 `hoveredBotId` 都没有任何读写，是死状态，删得对。
   - `BotRosterSidebar.tsx:749` 把 `dot` 局部变量内联：原变量的类型是旧词汇（`"running" | "attention"`），不改也得重写。内联后这一行长度和原来差不多，可以接受。
   - `BotWorkbench.tsx` 删 `import "./bot-inspector.css"`：`main.tsx:19` 早已更早 import 同一个文件，层叠不变，PROGRESS 也写明了。可以接受（见 N-5）。
   - 行数：ProjectSidebar 709→706，BotRosterSidebar 1846→1845，CodeChrome 684→684，BotWorkbench 1550→1550。arch 基线只降不升（`scripts/arch-baseline.json`），`raised` 仍是 2 条。
6. **测试数量。** `ui/src/__tests__` 里 `it(` 从 485 增到 503（+18，正好是 `r1-24-attention` 11 例加 `r1-26-primitives` 7 例）。门禁：test:ui 614 = 613 pass + 1 skip，test:core 980/0/4，arch OK（knip 0/143/192，依赖违规 0，环 ui 0）。
7. **截图。** 看了 `crops/sheet--bot-tasks--light.png`、`sheet--mcp-idle--dark.png`、`sheet--botpool-empty--light.png`、`new/bot-pool--420x800--dark.png`。

## 硬规则逐条（A）

| 规则 | 结论 | 证据 |
| --- | --- | --- |
| 数据格式只增可选字段，旧数据可读 | OK | 没有动持久化格式；筛选的 localStorage 值没变（`ProjectSidebar.tsx:74-75`） |
| 没有 UA 伪装、请求头改写、Magpie | OK | diff 里没有 |
| 账号隔离、代理隔离、权限边界不变 | OK | 没有触及 |
| 没有提交密钥或账号数据 | OK | 39 个文件全是源码、样式、测试和文档 |
| 内部 id、数据目录、环境变量、存储键没改名 | OK | `FILTER_KEY` 没变 |
| 没有重型依赖，新依赖有 ADR | OK | package.json 没变；ADR-0006 写明不引入依赖 |
| 冻结资产像素不变 | OK | 冻结路径零 diff；`CraneBotAvatar` 只按现有参数使用（`BotPoolModal.tsx:172` `seed/size/follow`）；`test:frozen` 20 张 0 张不一致 |

## 清单 B–J

- **B 闭环：部分。** 列出的 6 个文件都迁完了，旧 CSS 也删了。但 RoomStage 还在手写 EmptyState 那套结构（S-2）；另有两种状态点没有迁移，ADR 却声称 StatusDot 是“唯一的状态点”（S-3）。
- **C Deletion Test：** StatusDot、Badge 封装了可访问名、`count ≤ 0` 不渲染和 `99+`，Skeleton 封装了 aria-hidden 和减少动效，EmptyState 封装了 labelledby、id 和结构，都不是纯转发。不建 ScrollArea 的理由成立。`toAttention` 加 `LEGACY` 目前没有通过 Deletion Test，删掉它生产代码毫无变化（S-1）。
- **D 依赖方向：OK。** `components/ui/*` 只 import `lib/attention.ts`；EmptyState 不 import 头像，头像由调用方经 `media` 传入，这个设计对。arch 显示依赖违规 0，ui 环 0。
- **E 单一来源：部分。** 词汇和标签只在 `attention.ts` 一处。但 `BotWorkbench.tsx:840` 在生产代码里手写了 `task.state` 到 attention 的映射，和 `LEGACY` 的同一行重复（S-1）。`@keyframes crane-ui-dot-pulse` 和 `crane-dot-pulse` 重复（N-2）。
- **F 测试：OK。** 7 个改写逐条看过：
  - `design-system-craft`：同一属性（`tabular-nums`、`min-height:18px`）改为对新选择器断言，强度相同。
  - `r12-bot-pool`、`r17-5-sidebars`、`r17-6-panes`（2 处）、`rb2-unified-shell`：只是选择器和属性值改名，`textContent`、存在性断言都保留。
  - `r9-polish`：减少动效断言改到 `skeleton.css`，结构匹配更严。
  - `r17-7-material-icons`：原来断言 `.crane-unread` 用 `--crown`。该选择器在 base 就没有调用方，改为断言它已不存在，同时保留 Bot stage 定义 `--crown` 的断言，理由成立。
  - 新逻辑都有测试：映射表、未知值和原型链键（`__proto__`、`toString`）、`sessionAttention` 优先级、a11y 属性、无裸色、只在 no-preference 下有动画、forced-colors。
- **G 可访问性：OK**（一个 nit，N-1）。
  - StatusDot 默认 `role="img"` 加状态名；`decorative` 时是 `aria-hidden`，不带 role 和 label。
  - 调用方选得对：BotWorkbench 旁边已有“运行中/已暂停/排队中”文字，用 decorative；CodeChrome 子代理没有可见状态文字，改为带名称的 img，比原来 `aria-hidden` 更好；ProjectSidebar `:651` 原来是无 role 的 `aria-label`（多数读屏不读），现在是正规的 img。
  - 动效：脉动、外扩、骨架呼吸都只在 `prefers-reduced-motion: no-preference` 下出现。
  - forced-colors：点和状态药丸用 `forced-color-adjust: none`，和旧规则一致。
  - 新增头像在 `aria-hidden` 容器里，组件内没有可聚焦元素，`follow={false}` 时点击也无反应。
- **H 视觉：OK，见下面的截图结论。**
- **I 性能：OK。** `index.css` −1.26 kB（gzip 42.76→42.58），`index.js` 不变，`BotPoolModal` chunk +0.28 kB（gzip +0.17）。没有新的无限 rAF；头像待机动画是冻结组件原有行为，只在空状态出现。
- **J 可维护性：部分。** 行数守住了基线。残留死 CSS 见 S-4，文档过时见 S-5。

## 问题清单

### VIOLATION
无。

### blocker
无。

### should-fix（本轮修完）

**S-1 `toAttention` 没有生产调用方，而它声称收口的那条映射，正在生产代码里被手写一遍。**
- 位置：`ui/src/lib/attention.ts:29-51`；`ui/src/modes/bot/BotWorkbench.tsx:840`
- 理由：
  - `attention.ts:20-26` 和 ADR 说 `toAttention` 是“旧值的唯一映射”，并把“Bot background tasks from the server (`task.state`): running / done / queued”列为来源之一。
  - 但 `BotWorkbench.tsx:840` 对的正是 `task.state`，写的却是 `task.state === "running" ? "running" : task.state === "done" ? "doneUnread" : "idle"`。同一语义有两份实现，违反 SPEC §五.2 和 §五.6；ADR“后果”里那句“旧状态值只能经 `toAttention` 进入新词汇”也就不成立。
  - 一个没有调用方的兼容层，又正好碰上真实存在的平行实现，这种情况不能只靠推到 R2-04 来接受。
- 修法（二选一）：
  - (a) 把 `:840` 改为 `toAttention(task.state)`。结果逐值相同（running→running，done→doneUnread，queued 和未知值→idle），像素不变，`toAttention` 从此有了生产调用方。保留 R2-04 去接其余来源。
  - (b) 本轮删掉 `toAttention` 和 `LEGACY` 及其测试，到 R2-04 有真实调用方时再加。
  - 我建议 (a)。无论选哪个，都要同步改 ADR-0006“后果”和 TASKS R2-04 ① 的表述。

**S-2 RoomStage 仍手写一份和 EmptyState 完全相同的结构，属于“只建不迁”。**
- 位置：`ui/src/modes/bot/RoomStage.tsx:598-625`
- 理由：
  - 这里手写了 `section.crane-empty-state[aria-labelledby]`、插图、`h2.crane-empty-title` 和 `div.crane-empty-actions`，和 `EmptyState.tsx:21-25` 的结构、类名一一对应。
  - EmptyState 的 `titleId`、`media`、`actions`、`className` 正好能表达它：`media` 传头像叠放的 `div.crane-room-empty-stack`，`className="crane-room-empty"`，`titleId={`${debateErrorId}-empty`}`。
  - SPEC §五.6 和清单 B 要求同一批迁完。ADR 把它归入 R7-02，但这一处和 BotPoolModal 是同一个模式，不是“另一种空状态”。
- 修法：
  - 本轮迁移。CSS 选择器不变，应当像素不变（RoomStage 的行数也会降）。
  - `BotStage.tsx:1037` 和 `AgentThreadView.tsx:234` 只借用了 `crane-empty-title` 类，结构不同（后者还有 `text-[16px]` 覆盖），可以留在 R7-02。

**S-3 还有两种状态点没有迁移，而 ADR 和代码注释都写着 StatusDot 是“唯一的状态点”。**
- 位置：
  - `.crane-botpool-dot`：`BotPoolModal.tsx:225`、`BotAccountsSection.tsx:54`，样式 `tokens.css:1655-1657`，7px，表示 signed-in/expired
  - `.crane-terminal-strip-dot`：`AgentWorkbench.tsx:824`，样式 `r179.css:133-135`，7px，表示 running/exited
  - 措辞：`StatusDot.tsx:5`、`status-dot.css:1`、ADR-0006“原语”一节
- 理由：这两处都是“用颜色表示状态的小圆点”，和 E（单一来源）冲突；文档的“唯一”说法和代码不一致，会误导后续轮次。
- 修法：迁移会带来 7→6px 的视觉变化，所以不强求本轮迁移。但至少要做到：
  - 在 DUPLICATES（D-13）登记这两处，并挂一个任务号（R2-04 或 R7）；
  - ADR 和注释改为“会话/Bot 注意力状态的唯一状态点；账号健康、终端进程点见 D-13 待收敛”。

**S-4 `.crane-empty-sub` 只删了一半。**
- 位置：`ui/src/styles/tokens.css:1910-1915`；测试 `design-system-craft.test.tsx:72,117`
- 理由：本轮范围明确写了删除 `crane-empty-sub`，r178 和 r179 的两条删了，tokens.css 的同名死规则还在。TSX 在 base 就已经没有这个类，两条测试断言的是死 CSS。这违反 SPEC §五.6 和清单 J。
- 修法：删除 tokens.css 这条规则，同时去掉两处断言，并在 PROGRESS 写明理由（断言对象已没有元素）。`m22-decluttering.test.tsx:84` 和 `voice-caret-and-ux.test.tsx:367` 断言的是“不出现”，保留。

**S-5 DESIGN.md 仍把已删除的类写成设计系统规范。**
- 位置：`DESIGN.md:53`（`.crane-empty-sub`）、`:55`（`.crane-unread`）、`:57`（`.crane-thread-pill`）
- 理由：DESIGN.md 是设计规范的来源，这里点名的三个类已经不存在（`.crane-empty-sub` 修完 S-4 后也会消失），违反 SPEC §五.1。
- 修法：分别改为 `.crane-ui-badge`（tabular-nums）和 `.crane-ui-badge--status`（min-height）；删掉 `.crane-empty-sub` 的条目。

### nit（可进任务池）

- **N-1** `CodeChrome.tsx:558`：MCP 既不是 ready 也没出错时，`label` 为 undefined，读屏会读“空闲”。可见文字没有工具时显示的是 `m.state`（例如启动中），两者不一致。建议 `label={m.state === "ready" ? "就绪" : m.error ? "出错" : "未就绪"}`，或直接用 `m.state`。
- **N-2** `status-dot.css:23`：`@keyframes crane-ui-dot-pulse` 和 `tokens.css:1632` 的 `crane-dot-pulse` 完全相同（后者仍被 `.crane-stream-cursor` 使用）。建议保留一份。
- **N-3** `status-dot.css:13`：`doneUnread` 没写 `border-color: transparent`，绿点外面还留着 1px `--line-2` 描边，其它实心状态都清掉了。这和旧的 `done` 像素一致，所以本轮不改是对的；以后做视觉轮次时统一。
- **N-4** `ProjectSidebar.tsx:397,625,626`：行上和状态条 `span` 上的 `data-attention` 没有 CSS 或测试使用（原来的 `data-state` 也一样），是沿用下来的冗余属性。`.crane-sr-status[data-attention]`（`:408,420`）有 CSS 在用，保留。
- **N-5** `BotWorkbench.tsx`（base `:18`）：删除重复的 CSS import 和 R1-24/26 无关。它让文件正好停在 1550 的上限上。做法无害，PROGRESS 也写了，只是提醒：以后和本轮无关的“腾行数”改动最好单独 commit。删 `hoveredBotId` 同理，PROGRESS 没提，建议补一行。
- **N-6** Bot 侧栏“有新消息”用 `needsYou`（`BotRosterSidebar.tsx:749`）。按 spec 词汇，这更接近“完成未读”。ADR 和 R2-04 ② 已登记，同意延后。
- **N-7** `Badge.tsx`：`count` 变体在 `count > max` 时显示 `99+`，读屏也读“99+”。目前唯一调用方（InspectorSection 区块计数）没问题；R2-04 用作 Dock 或标签角标时，考虑补 `aria-label`。

## 截图结论（Visual QA）

| 屏 / 变化 | 结论 | 证据 |
| --- | --- | --- |
| home、sidebar-drawer、code-session、bot-native（亮暗 × 1440/420） | 通过：逐像素一致 | `shots/R1i/DIFF.md`，`diff-boxes.txt` |
| ① BotWorkbench 任务点 5→6px | **可接受**：和 Code stage 的点统一到一个尺寸，颜色不变；旧的 5px 本来就是 `workspace.css` 层叠出来的偶然结果 | `crops/sheet--bot-tasks--{light,dark}.png`、`sheet--paused-job--*` |
| ② MCP 未就绪、暂停作业、排队子代理的空闲点改为 `--fg-3` 描边、透明度 .55 | **可接受**：和会话列表的空闲点统一。原来的 `--line-2` 空心点在暗色下几乎看不见（`sheet--mcp-idle--dark.png` 左侧），现在更清楚，但仍是安静的灰色，没有破坏“90% 中性色”的基调 | `crops/sheet--mcp-idle--*`、`sheet--paused-job--*`、`sheet--bot-tasks--*` |
| ③ BotPoolModal 空状态新增 56px 毛绒头像，对话框变高约 77px | **可接受**：直接落实 SPEC §四.12（空列表显示毛绒头像和主操作）。1440 和 420 下都没有溢出、遮挡或滚动条，对话框重新居中。头像按冻结参数使用 | `crops/sheet--botpool-empty--*`、`new/bot-pool--420x800--dark.png` |
| ④ 骨架屏透明度呼吸 | **可接受**：旧动画对纯色背景移动 `background-position`，实际看不出变化，是坏掉的动效；新动效只在 no-preference 下出现，有测试固定 | `skeleton.css:8-11`、`r1-26-primitives.test.tsx` |

SPEC §四.12 里“快捷键提示”在这个空状态上还没有，不属于本轮范围（R7-01/R7-02）。

## 发布包需要排除的文件

没有新增需要排除的文件。`/workspace/crane/shots/R1i/**`、`/workspace/crane/logs/R1i-final/**` 都在仓库外；`shots/R1i/crops/crop.mjs` 也在仓库外，不要放进仓库。

## 复审（修复部分，`git diff 933245a..6a7fa19`）

- 复审人：新 Reviewer，全新上下文，只读（`git show/diff`，没有 checkout，没有改任何源码）。在已检出 `6a7fa19` 的 worktree 里单跑了受影响的 7 个测试文件（`r1-24-attention`、`design-system-craft`、`r17-6-panes`、`r1-26-primitives`、`bot-mode`、`bot-stage-audit`、`m21-visual-foundation`），共 94 例，全部通过；worktree 仍然干净。
- 依据：本文件 S-1…S-5、N-1/N-2/N-4/N-5；`/workspace/crane/shots/R1i/DIFF.md`「R1i 复审修复」一节、`shots/R1i/s2/`。

### VERDICT：PASS

5 条 should-fix 全部关闭，4 条 nit 已处理（N-3/N-6/N-7 登记到 TASKS R2-04、R2-04a，同意）。没有 VIOLATION 和 blocker，也没有新的 should-fix。

### 逐条

- **S-1 关闭。**
  - **逐值等价。** `task.state` 的类型是 `"running" | "queued" | "done"`（`inspector-model.ts:81`），`LEGACY` 的映射是 running→running、done→doneUnread、queued→idle，和原来的三元式逐值相同。`toAttention` 只对空值和未知值有额外分支，但类型保证这两种情况不会出现。像素不变。
  - **测试。** 新增的一例用类型约束枚举三个值，逐个和旧三元式比对，并在源码层断言手写映射已经不存在。
  - **文档。** ADR-0006“决策/后果”、D-13、TASKS R2-04 ① 的表述已经同步。
  - **1550→1551 的上调接受。**
    - 两处 import 来自不同模块（`components/ui/StatusDot` 和 `lib/attention`），没法合并成一行。
    - 映射是在同一行内原地替换的，没有可以抵消的行。
    - 另一个办法是方案 (b)（删掉 `toAttention`），那会丢掉单一来源，更差。
    - 上调走的是 `--allow-raise`，带 reason，记录在 `arch-baseline.json` 的 `raised`（2→3 条），没有压行。
    - 要求：下一次碰 BotWorkbench 的轮次（R2-04 接 `busy/online/offline`，或拆分）先把这 1 行还回去。
- **S-2 关闭。**
  - **迁移本身。** `RoomStage` 已改用 `EmptyState`：`className`、`titleId`、`media`、`actions` 的用法和建议一致；成员数为 0 时 `media` 和 `actions` 都是 `false`，不渲染，和原来一样。
  - **结构变化。** 现在多了一层没有样式的 `div.crane-empty-media`。`git grep` 确认没有任何 CSS 用到它，也没有 `> .crane-room-empty-stack` 这类子代选择器。`aria-hidden` 从内层移到外层，读屏结果不变。RoomStage 806→804。
  - **像素证据。**
    - 我自己对 `s2/base` 和 `s2/new` 的 4 对 PNG 做了 `cmp`，字节完全相同；`diff-boxes.txt` 显示 4/4 identical。
    - 看过 `new/room-empty--420x800--dark.png`：确实是空讨论室（三个头像叠放、标题、「请全员发言」和 3 个 @ 按钮），不是空白屏。
    - base 取自 `933245a` 的独立构建（`s2/base-build.log`）。
- **S-3 关闭。** D-13 ⑥⑦ 已登记，新开 TASKS R2-04a 并写了验收标准；`StatusDot.tsx`、`status-dot.css`、ADR 中“唯一”的措辞都已收窄为“注意力状态”。
- **S-4 关闭，断言强度可以接受。**
  - **变了什么。** 原来断言“死规则带 `text-wrap: pretty`”，断言对象没有任何元素，已经没有意义。现在改为遍历 `src/styles/*.css`，断言每个文件都不含 `.crane-empty-sub`。
  - **强度。** 新断言能防止这个类重新出现，作为回归保护比原来更有用。必含列表里删掉的那一项，也被这条“不出现”断言覆盖。
  - **没有削弱。** 同一个 `it` 里其余断言原样保留；diff 中被删掉的 `expect` 只有这一条，没有 `it(` 被删。
  - 小缺口见 n-2。
- **S-5 关闭。** DESIGN.md 三处已删除的类名都已更正，并新增一条原语分工说明，写明了未迁项（R2-04a、R7-02）。
- **N-1 关闭。** 名称从“空闲”改为 `未就绪（${m.state}）`，和可见文字一致。`m.state` 的类型是必填的 `string`（`CodeChrome.tsx:477`）。测试加了一个 `starting` 连接器，断言“就绪”和“未就绪（starting）”两个名称都存在、“空闲”不存在。
- **N-2 关闭。** 全仓只剩 `tokens.css:1632` 一份 `@keyframes crane-dot-pulse`，`crane-ui-dot-pulse` 已经清零，两者的关键帧内容逐字相同。
- **N-4 关闭。** 删掉的三处 `data-attention` 没有 CSS、测试或 e2e 在用；`.crane-sr-status[data-attention]` 保留。
- **N-5 关闭。** PROGRESS 已补记 `hoveredBotId`，并写明以后这类改动单独提交。

### 通用检查

- **冻结资产零 diff。** `git diff --stat 933245a..6a7fa19 -- ui/src/avatar assets/brand-icons ui/src/lib/brand-resolver.ts ui/src/components/BrandIcons.tsx ui/src/components/CraneBotAvatar.tsx` 输出为空。
- **没有裸色和魔法圆角。** diff 新增行里没有 `#hex`、`rgb(a)(` 或数字 `border-radius`。
- **没有削弱测试。** 测试 diff 只删了 S-4 那一条断言，并且有替代断言。新增 2 处断言（S-1、N-1），用例总数 614→615。

### nit（不阻塞，可进任务池）

- **n-1** S-2 只有一次性的截图证据，没有单测固定“讨论室空状态由 EmptyState 渲染”（`ui/src/__tests__` 里没有任何测试命中 `crane-room-empty` 或「讨论室已就绪」）。建议在 R7-02 补一例：`section.crane-empty-state.crane-room-empty[aria-labelledby]`，标题 id 对应，成员数为 0 时不出现按钮。
- **n-2** S-4 的“不出现”断言只扫 `src/styles/*.css`，没扫 `src/components/ui/*.css` 等其它样式目录。目前没有风险，以后可以改成扫整个 `src/**/*.css`。
- **n-3** 修复轮的门禁日志没有落盘：`/workspace/crane/logs/R1i-final/*` 写于 05:55 UTC，早于 `6a7fa19` 的提交时间（06:21 UTC）。PROGRESS 里修复后的门禁结果（test:ui 615、arch raised 3、knip types 191、frozen 20/20）是自述。我只独立复跑了上面 7 个测试文件，全量 test:ui、arch、test:frozen 应在合并 integration 时由门禁重跑确认。
- **n-4** knip types 192→191，是因为测试 `import type { DemoInspector }` 让这个类型从“未使用”名单里消失了，而生产代码并不使用它。这是 knip 的计数口径，不算作弊；只是提醒，这一项下降不代表生产代码有改进。
