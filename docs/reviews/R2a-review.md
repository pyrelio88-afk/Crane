# R2a 复审修复轮 · 独立复审（Reviewer）+ Visual QA

## 第一轮 R2a 复审摘要（N-12 补录）

> 首轮复审文件未随分支入库（WIP 的 raised 理由曾引用它，后已删去该路径）。本节按交接包 `HANDOFF.md` 第五节（`/workspace/crane/handoff/Crane-handoff-20261130/HANDOFF.md`）补录结论，原文不可得，措辞以交接为准。

- 范围：r2a head `f66f1fb`（P0 可选归档字段 + P1 新目录 `ui/src/features/sidebar/`，ADR-0007，首屏包 66→79 kB）。
- 结论：**PASS-WITH-NITS**，should-fix 五条：
  - **S-1** 恢复新侧栏里丢掉的功能：会话「延后」、「删除…」、可见 Bot 区的未读点、会话筛选。
  - **S-2** 行菜单打开时再点「…」应关闭（不先关后开）。
  - **S-3** roving tabindex（整列一个 Tab 停靠点），改名后焦点回到该行。
  - **S-4** `crane:new-session` 等跨组件事件名收进 `lib/nav-slots.ts`。
  - **S-5** 在 TASKS / ROUNDS / arch raised 理由里写明侧栏 P2 到期 R2b、P4 到期 R2d。
  - 另要求补拍含项目、群聊、各状态的富数据截图并与 mock 对照（`reports/R2a-DIFF.md` 列出 12 处差距）。
- 处理：复审修复轮（`0714c95`..`9c10cff`）逐条完成，即下文「R2a 复审修复轮 · 独立复审」的审查对象；该轮复审的 S-1..S-4 由「R2a 复审修复轮 2」处理（PROGRESS 同名一节）。

## 复审修复轮 · 本次复审（以下为 Reviewer 原文）

- 范围：`git diff f66f1fb..9c10cff`（分支 r2a）：`0714c95` 交接 WIP、`634fd92` 补回四个模块、`682f9ca` S-4、`6217a97` ③/Tab/测试、`b39c025` S-5、`a1a7a10` 截图打磨、`9c10cff` PROGRESS。整轮参照 `git diff integration..r2a`。
- 依据：HANDOFF §三（硬规则）、§五（S-1..S-5）、§六（UI 目标）；SPEC §六 清单 A–J；`docs/decisions/user-decisions.md`（P-02、P-11 15:05）；`reports/R2a-DIFF.md`（mock 12 处）；`mock/*.png`；ADR-0007；TASKS R2-03；PROGRESS「R2a 复审修复轮」；`/workspace/crane/logs/R2a-fix/summary.txt` 及各日志；`/workspace/crane/shots/R2a-fix/`（8 张 + DIFF.md）。
- 只读：全部用 `git -C /workspace/crane/crane show/diff/grep` 和读文件完成。没有 checkout、没有安装依赖、没有起服务、没有读账号数据。只写了本文件，没有提交。

## VERDICT：PASS-WITH-NITS

没有硬规则 VIOLATION，没有 blocker。S-1..S-5 的实现都在，事件名、存储键、存储值都没变，冻结资产没动，测试只增（ui 645→666，core 990 不变），断言是真的。

有 4 条 should-fix 要在本轮修完，修完再交给新的 Reviewer 快速复审：
- S-1：「环境」筛选会把所有 Bot 和群聊藏起来。这是新语义，而且旧的持久化值会让用户升级后 Bot 区变空。
- S-2：「删除…」确认框关闭后，以及「延后 / 归档」把行移走后，焦点掉到 `<body>`。
- S-3：首屏包体 +5.7 kB 没有记录。
- S-4：文档口径前后不一致。

## 我自己做的核实

1. **事件名（S-4）。** 在 f66f1fb 上 `git grep` 出 10 个 `crane:` 事件名字面量（共 26 处）。现在 `ui/src`（不含测试）里只剩 `lib/nav-slots.ts` 一处定义，取值逐个相同；新加的只有 `crane:delete-session`。`electron/`、`src/` 里没有派发或监听这些事件。测试里保留的字面量（bot-compute-ui、m13、r17-7b、r2a-unified-sidebar）正好能证明取值没变，应该保留。
2. **存储键（S-1）。** `crane_code_session_filter_v1`：键和三字段取值没变，写入的形状和旧版一样（完整对象）。读取多了 `pick` 校验：未知值回落到默认值。旧代码遇到未知 `status` 会在 `FILTER_ATTENTION[x].includes` 处抛错，所以这是更稳的做法，不算语义变化。`crane_bot_seen_v1`：`lib/bot-seen.ts` 和旧 `BotRosterSidebar` 的两段 effect 逐行对应（首次见到算已读；打开即已读，取 `max(now, lastActivityAt)`；触发依赖分别是 `[bots]` 和 `[openId, openActivity]`）。`openId = shown?.kind==="bot" ? shown.id : null` 和旧的 `selection`（`active ? selection : null`）等价。
3. **删除路径。** `AgentModeWorkspace.remove` 派发 `DELETE_SESSION_EVENT`，由 `ProjectSidebar.tsx:212-223` 打开旧的确认框，运行中的会话被拒，最后走原来的 `onDeleteThread`，没有新造删除语义。ProjectSidebar 内嵌时通过 portal 挂到外壳 `code-extras`，不在 `inert` 的 code stage 里，所以 bot 模式下也能操作确认框。注意：这仍然是硬删除，P-02（回收站）还在 R2e，本轮只是恢复原有行为，不算回归。
4. **`usePopoverDismiss` 的 13 个调用方。** 我逐个看了触发按钮的 onClick：RoleCardPicker、ExecutionPicker、UnifiedComposer、BotStage 三处、UnifiedShell 三处、ProjectSidebar 两处、RowMenu、SidebarFilter，全都是「切换」写法（`v => !v` 或 `x ? null : y`）。改动前它们都有 S-2 同样的毛病（pointerdown 先关、click 又开）；改动后再点触发按钮就关上。只会「打开」的写法净效果不变。唯一的细微差别见 N-9。
5. **棘轮。** 和 f66f1fb 比，`raised` 新增了两条（不是一条）：
   - (a) WIP `0714c95` 带来的：AgentModeWorkspace 652→667、CodeChrome 685→686。
   - (b) `b39c025` 带来的：BotStage 1239→1240、BotWorkbench 1551→1552。

   实际行数：AgentModeWorkspace 在 f66f1fb 已经是 661 行，但基线是 652。也就是说，合并 integration 时三方取了「只降」，结果 f66f1fb 本身过不了 arch。所以 (a) 里的 +9 是把 R2a 已经登记过的上调补回来；本轮实际只增加 +6 行（snoozeThread 提出 +1 净，actions 一行一个 +5）。BotStage / BotWorkbench 原来没有 import nav-slots，S-4 必然要多一行 import，硬规则 7 也禁止合并 import。**两条上调我都认可**，到期写的是 R2b / R2d / R3，口径见 S-4。
6. **测试。** 新文件 21 例（`it(` 计数 21），这一轮没有改动或删除任何已有测试文件（`git diff --name-status` 只有一个 `A`）。门禁：ui 666 = 665 + 1 skip，84 个文件；core 990 = 986 / 0 / 4；frozen 20/20 零差；lint/arch rc=0，依赖方向违规 0，knip 0/143/191。
7. **依赖方向。** `features/sidebar/*` 只 import `components/`、`lib/`、`store/`、react、zustand，没有 import `modes/`、`stream/` 或 `UnifiedShell`（ui-sidebar-no-modes 成立）。`bot-seen` 放在 `lib/` 是对的，`modes → features` 的方向也合法。
8. **首屏包体。** `build-ui.log:170` 显示 `index-*.js` 为 **84.50 kB / gzip 29.48**。对比：R2a-final（合并前）78.78 / 27.44；integration（rl1 门禁日志）66.74 / 23.52。本轮大约 +5.4–5.7 kB（gzip 约 +2 kB），主要来自筛选控件、roving 和 `ListFilter` 图标，都进了首屏。没有地方记录这个数，见 S-3。

## 硬规则逐条（A）

| 规则 | 结论 | 证据 |
| --- | --- | --- |
| 冻结资产像素不变 | OK | diff 不涉及 `ui/src/avatar/**`、`assets/brand-icons/**`、`brand-resolver.ts`、`BrandIcons.tsx`、`CraneBotAvatar.tsx`；`test-frozen.log` 20 张 0 张不一致 |
| 图标只用 reicon 并经 Icons.tsx 导出 | OK | 新用到的 `Clock3`、`Trash2`、`ListFilter` 在 `Icons.tsx:34/81/139` 从 reicon 引入，在 `:200/247/305` 导出；diff 里没有 `<svg>`，没有其他图标库 |
| 无 Magpie、UA 伪装、请求头改写 | OK | 本 diff 不触及 `src/`，也没有网络代码 |
| 数据格式只增可选字段；id、目录、环境变量、localStorage 键不改；旧数据可读 | OK | 见核实 2。`CodeThreadInput.worktree?`、`SidebarEntry.running?` 是 UI 内部类型，不落盘 |
| 账号与凭证不进仓库、日志、截图、报告 | OK | seed 只写虚构数据（DIFF.md「seed.mjs」），截图里没有真实账号 |
| 不复制他家视觉、文案或代码 | OK | 文案沿用旧 Crane 列表（需处理 / 失败 / 本地 / Worktree / 延后 1 小时 / 删除…） |
| 不压行、不合并 import；上调有理由；测试只增 | OK | 见核实 5、6。actions 是拆成一行一个（反向操作），不是压行 |
| 没有新依赖 | OK | 没有改 package.json 或 lock |

## B–J

- **B 闭环：OK（过渡期按 ADR-0007 登记）。** 筛选定义（`FILTER_ATTENTION`、`STATUS_LABEL`、`FilterGroup`）和未读规则都从旧列表搬出后删掉了原处实现，新旧列表共用一份。旧列表宿主在 P4（到期 R2d）再删。
- **C Deletion Test：OK。**
  - `filter.ts`：封装了存储校验和跨实例同步。
  - `roving.ts`：封装了单 Tab 停靠点、折叠迁移、方向键和 Shift+F10。
  - `bot-seen.ts`：封装了未读规则，并给两处共用。
  - `SidebarFilter.tsx`：同一组控件给两处用。

  没有纯转发层。`sources.sourceOf` 删掉是对的。
- **D 依赖方向：OK。** depcruise 违规 0；ui 环 0（`lint.log`）。
- **E 单一来源：OK。** 事件名只在 `nav-slots.ts`；筛选取值和文案只在 `filter.ts`；未读规则只在 `bot-seen.ts`。
- **F 测试：OK。** 21 例新增，断言都是真实行为：存储值、DOM 顺序、`data-attention`、`tabIndex`、`activeElement`、确认框文案、`onDelete` 参数。两处偏弱（N-1、N-2）。
- **G 可访问性：基本 OK，有一条 should-fix（S-2）。**
  - roving tabindex 成立（整列 1 个 `[data-sb-nav]` 停靠点，折叠后迁移）。
  - 改名后回焦成立。
  - `aria-keyshortcuts="Shift+F10"`、`aria-controls`、项目 body 的 `role=group` 都齐了。
  - 「…」和项目「新建会话」改成 `tabIndex=-1`，由 Shift+F10 打开。
  - Bot 区「+」重新进了 Tab 序列。
  - 只有键盘聚焦才显示「…」（`:has(:focus-visible)`）。
  - 空闲空心圈对比度偏低，见 N-10。
- **H 视觉：OK（细节见 Visual QA）。** ③⑦⑧ 已对齐，其余留 R2b 并登记在案；没有溢出或遮挡。
- **I 性能：should-fix S-3（只需记录）。** `useRovingFocus` 每次渲染都同步一遍 `[data-sb-nav]`，而且 MutationObserver 只观察 `hidden` 和 `aria-current`。对侧栏的量级来说可以接受，没有 rAF 循环或泄漏（卸载时 disconnect 并移除监听）。
- **J 可维护性：OK。** 行数在棘轮内（已上调并登记）；没有死代码、调试代码或 TODO。

## 问题清单

### blocker
无。

### should-fix（本轮修完）

- **S-1 「环境」筛选把 Bot 和群聊全部藏起来，这是新造的语义。**
  - 位置：`ui/src/features/sidebar/model.ts:153-157`、`:166`；测试 `ui/src/__tests__/r2a-fix-sidebar.test.tsx:76-78`。
  - 问题：旧筛选只作用于 Code 列表，旧 Bot 列表从来不受影响。现在 `env !== "all"` 时，`envOf` 对 Bot 和群聊返回 `undefined`，整个 Bot 区和群聊区都会被清空。用户在旧版存过 `env: "local"` 或 `"worktree"` 的话，升级后打开 Crane 会看到 Bot 区是空的，只剩一个筛选标签可以发现原因。
  - 修法：环境只筛有环境的对象，即 `filter.env === "all" || entry.kind !== "code" || envOf(entry) === filter.env`。同时把测试 `:76-78` 的期望改为「Code 只剩 worktree 会话，Bot 和群聊不受环境影响」，在测试注释里写明理由（属于行为修正，不是削弱）。
  - 「状态」作用于所有行可以保留（这符合「界面不分 Code / Bot」），但要在 ADR-0007「后果」里写一句，因为这是对旧语义的扩展。
- **S-2 删除确认框关闭后，以及行被移走后，焦点掉到 `<body>`（S-3 焦点回归不完整）。**
  - 位置：`ui/src/features/sidebar/RowMenu.tsx:38-42`、`:75`。
  - 问题一：点「删除…」时 `run(..., false)` 先关菜单再派发事件。原生 `<dialog>` 记下的「之前聚焦元素」是已经卸载的菜单项，所以按取消或 Esc 关闭后焦点回到 body，键盘用户丢失位置。
  - 问题二：「延后 1 小时」和「归档」之后行被移出列表，`triggerRef.current` 为 null，焦点同样掉到 body。
  - 修法：派发 remove 之前，先把焦点放回本行的 `[data-sb-nav]`（`triggerRef.current?.closest(".crane-sb-row")?.querySelector<HTMLElement>("[data-sb-nav]")?.focus()`）。行被移走的情况，在 `run` 的 rAF 里，如果 trigger 已断开，就聚焦相邻的 `[data-sb-nav]`（可以在 `roving.ts` 加一个 `focusNeighbor(root, index)`）。
  - 补两条测试：删除前 activeElement 是该行；延后后 activeElement 仍在 `[data-sb-nav]` 上。
- **S-3 首屏包体变化没有记录。**
  - 位置：`/workspace/crane/logs/R2a-fix/build-ui.log:170`；PROGRESS「R2a 复审修复轮」、`shots/R2a-fix/DIFF.md`。
  - 问题：index 从 78.78 kB 增到 84.50 kB（gzip 27.44→29.48；对 integration 66.74 累计 +17.8 kB）。SPEC §六 I 要求写出 KB 增减，目前 PROGRESS、ROUNDS、summary 都没有写。
  - 修法：补记录。建议同时把 `FilterFields`（弹层内容）像 `RowMenu` 一样 `lazy` 加载，首屏只留按钮和标签（可选，不做也不阻塞）。
- **S-4 文档口径不一致。**
  - `docs/adr/0007-unified-sidebar-pure-builder.md:53` 仍写「旧 Code 列表的会话筛选在新列表中暂缺（P2 恢复）」，要改成已恢复，并补上 S-1 的语义说明。
  - `docs/architecture/PENDING.md:77-79` P-11 仍写「默认去掉平台标记、待用户确认」，但 `user-decisions.md:18`（15:05）已经定为「保留」，DIFF.md 也是按保留做的。应标成已决定，并同步 ③⑧ 已完成。
  - PROGRESS（`:541`、`:548`）和 summary 写「raised 本轮 +1」，实际对 f66f1fb 是 **+2 条**（WIP `0714c95` 的 AgentModeWorkspace/CodeChrome 也算）。另外要注明 f66f1fb 合并后基线 652 小于实际 661 的情况（核实 5）。
  - TASKS R2-03 P4 写「撤销 R2a 的 +9 与复审修复轮的 +7，共 652→667」：9+7=16，和 667−652=15 以及 raised 理由里的 9+1+5 对不上，要统一。

### nit（可进任务池）

- **N-1** `r2a-fix-sidebar.test.tsx:364`：正则匹配不到 `new CustomEvent<T>("crane:…")` 这种带泛型的写法（BotStage 就是这种形式）。现在仓库里没有残留，但守卫有漏洞。修法：`/(CustomEvent(<[^>]*>)?|EventListener)\(\s*["'\`]crane:/`。
- **N-2** `r2a-fix-sidebar.test.tsx:332`：测试手动 `trigger.focus()`，没有验证 Esc 后 `usePopoverDismiss` 真的把焦点交回「…」。修法：发 Esc，等一帧，再断言 activeElement。
- **N-3** `UnifiedSidebar.tsx:74`：项目头的「进行中」点落在行的时间列（x≈446/1440@2x），计数却占了行状态点那一列，看上去像这一行自己的状态（截图 unified-*-1440、crop-*）。mock 只显示计数。R2b 对齐时建议去掉这个点，或把它挪进状态点列。
- **N-4** `roving.ts:62-65`：在项目头按 Shift+F10 或菜单键会直接触发「在此项目新建会话」。上下文菜单键打开新建流程不符合预期，而且项目头按钮也没有写 `aria-keyshortcuts`。建议 R2b 换成项目菜单，或者先补上 aria 说明。
- **N-5** `model.ts:191`：「按时间」分组下「项目」区只剩一个空区头。建议这时隐藏该区，或在区头注明「按时间」。
- **N-6** `SidebarFilter.tsx:50-63`：弹层打开时焦点不进入 dialog；单选项每个都是一个 Tab 停靠点，没有方向键。这是从旧列表原样搬来的，留给 R2b 的 Popover 原语统一处理。
- **N-7** 筛选时空分区（Bot、群聊）仍然展开，只显示一个区头（filter-light-1440）。可以考虑筛选或搜索时隐藏没有结果的分区。
- **N-8** VQA harness 没有模拟触屏（`hasTouch` 或 `pointer: coarse`）。触屏下「…」会常显，这个布局没有截图覆盖；筛选弹层展开态也没有截图。建议补拍。
- **N-9** `BotStage.tsx:415/433`：触发按钮在 `aria-disabled`（busy）时，再点不再关闭已打开的弹层（以前靠 pointerdown 关闭）。影响很小，记录在案。
- **N-10** 空闲空心圈对比度：亮色约 2.2:1（≈#AFAFB2 对白），暗色约 2.9:1。③ 之后每一行都会显示它。mock 里的设计师也建议「描边从 ink-4 提到 ink-2」。建议并入 R2-04a 或 R7 的 token 调整。
- **N-11** `filter.ts:58-69`：`update` 基于调用方自己的 `latest.current` 合并。两个实例在同一帧内先后更新时，后一个可能覆盖前一个的补丁。可以改成模块级的当前值。
- **N-12** 首轮 R2a 的复审文件不在仓库里（WIP 的 raised 理由引用过 `docs/reviews/R2a-review.md`，已经删掉）。建议 Orchestrator 把首轮复审结论补进本文件开头，或另存成 `R2a-review-round1.md`。

## Visual QA（逐张，对照 mock 与 HANDOFF §六）

| 截图 | 结论 | 说明 |
| --- | --- | --- |
| `shots/R2a-fix/unified-light-1440.png` | 通过 | 分区顺序是 Bot → 项目 → 群聊 → 最近 → Bot 库，和 §六一致。每行都是「时间 · 状态点」，空闲是空心圈（③对齐）。群聊 3 头像叠放，2 人和 3 人群聊的标题对齐（⑦）。空分区没有占位文字（⑧）。项目内的行有缩进。选中行整行底色，没有溢出或遮挡。状态色：需要你是棕琥珀色、进行中蓝、出错红，可以区分。已知差距 ①②④⑥⑨⑪⑫ 都登记在 R2b / R2-03 P3 / R2-08。有 N-3（项目头的点错列）。侧栏右缘有滚动条拇指（内容高于视口，正常）。 |
| `shots/R2a-fix/unified-dark-1440.png` | 通过 | 暗色下所有文字、图标、彩点都清楚。空心圈偏淡但看得见（N-10）。选中底色和侧栏底色有区分。主区和顶栏没有改动。 |
| `shots/R2a-fix/crop-sidebar-unified-light-1440.png` | 通过 | 时间列和点列在所有分区纵向对齐（x≈476 / 520，@2x）。群聊头像区统一 30 px 后标题对齐。monogram「C」「官」居中。项目头的计数和点有 N-3。 |
| `shots/R2a-fix/crop-sidebar-unified-dark-1440.png` | 通过 | 同上。暗色下 monogram 底圈和文字对比足够。 |
| `shots/R2a-fix/mobile-drawer-light-420.png` | 通过（⑩ 留 R2-03/R7-04） | 抽屉里的内容完整，行末「时间 · 点」不挤，项目缩进正确，底部「设置与算力舱」没有被遮挡。浮动卡片式抽屉和 mock 的贴边全高不同，已登记 ⑩。抽屉里 Bot「+」和项目「添加项目」常显，1440 宽度下则要悬停才出现，两者不一致，属于旧行为，并入 ②。 |
| `shots/R2a-fix/mobile-drawer-dark-420.png` | 通过 | 暗色抽屉边界、分隔线、彩点都清楚。遮罩下的主区被正确压暗。 |
| `shots/R2a-fix/row-menu-light-1440.png` | 通过 | 菜单项依次是重命名 / 置顶 / 延后 1 小时 / 归档 / 分隔线 / 删除…（红色危险态），符合 S-1。菜单在底部空间不够时向上展开，没有越出视口。宿主行保持悬停底色并显示「…」，层级清楚。菜单会盖住上方几行，这是弹层的正常行为。 |
| `shots/R2a-fix/filter-light-1440.png` | 通过（有 N-7） | 「失败 ×」标签在搜索行下方，和区头起点对齐；筛选按钮显示按下态；结果正确（项目和最近各剩一条出错的行）。Bot 和群聊区头空着展开（N-7）。底部「已归档」入口是旧列表残余（P4）。缺少弹层展开态的截图（N-8）。 |

**VQA 总结论：通过。** 本轮负责的 ③⑦⑧ 已和 mock 对齐。8 张截图都没有溢出、遮挡、错位、暗色不可见或多余文案。其余和 mock 的差距都已登记到期（TASKS R2-03 P2「到期 R2b」、P3、R2-08、R7）。

## 发布包需要排除的文件

本轮没有新增需要从仓库排除的文件。以下内容都在仓库外，不要放进仓库或发布包：
- `/workspace/crane/shots/R2a-fix/**`
- `/workspace/crane/logs/R2a-fix/**`（其中有 `uichunk_*`、`*-chunk.sh` 等辅助脚本）
- `/workspace/crane/tools/screens/**`（run.sh、seed.mjs、capture.mjs）
- 运行时目录 `/tmp/crane-home-r2a`、`/tmp/crane-r2a-demo/`
- 交接包里的 `patches/r2a-uncommitted-wip.patch`（已经应用为 `0714c95`）

worktree 里的 `ui/dist/` 是构建产物（被 gitignore），按白名单打包时排除。「账号与凭证-私密」目录本轮没有涉及。

## 复审 3（第二次修复）

- 范围：`git diff a3762f0..75abcae`（`718dfc4`、`27af915`、`a4dee4d`、`75abcae`），对照复审 2 的 S-1..S-4、N-1/N-2/N-3/N-4/N-7/N-10（另含 N-12 补录）；合并提交 `75d9484`（integration/RL1 → r2a，父 `75abcae` + `743968a`）的冲突处理。
- 依据：HANDOFF 第三节（硬规则）、第六节（UI 目标）；`mock/`；`/workspace/crane/logs/R2a-fix2/summary.txt`、`browser-checks.txt`；`/workspace/crane/logs/R2a-verify/`（Verifier 对 `75d9484` 重跑中，见下）；`/workspace/crane/shots/R2a-fix2/` 10 张 + DIFF.md，逐张看过。
- 只读：全部用 `git show/diff/grep` 与读文件完成；没有 checkout、没有装依赖、没有起服务、没有读账号数据。只写本文件，没有提交。

### 结论：**PASS-WITH-NITS**（无 blocker、无 should-fix）

前提：Verifier 在 `75d9484` 上跑完 test:core / test:ui / test:frozen 且全部 rc=0。按两条线相加，预期 **core 1020**（990 + RL1 +30）、**ui 680**（674 + RL1 +6，88 文件）、frozen 20/20。复审时 `R2a-verify/` 只有 build:ui、typecheck、lint、ui-typecheck 已 rc=0：index 84.10 kB（gzip 29.30）、FilterFields chunk 1.33 kB、arch OK、raised 12 条。test-core 还在跑。

### 复审 2 各条的核实

| 条目 | 结论 | 核实 |
| --- | --- | --- |
| S-1 环境只筛 Code | 已修 | `model.ts` `passesFilter`：`filter.env === "all" \|\| entry.kind !== "code" \|\| envOf(entry) === filter.env`。状态筛选仍对所有行生效，ADR-0007「后果」已写明这是对旧语义的扩展。旧存储值兼容：键 `crane_code_session_filter_v1` 和取值都没改；新测试先写入 `env: "local"` 再渲染，断言 Bot 2 行、群聊 1 行都还在，worktree 会话被筛掉，「清除环境筛选：本地」标签存在。截图 filter-open-* 里最近区的 Bot 对话和群聊在 Worktree 下仍然可见。 |
| S-2 焦点 | 已修（确认删除一项除外，见 N3-1） | `RowMenu.run`：refocus=false 时先 `row.focus()` 再派发 `DELETE_SESSION_EVENT`，所以原生 dialog 记住的是行。行被移走时，下一帧用 `focusNeighbor` 聚焦原位置。浏览器实测（browser-checks）：Esc 和取消后焦点在该行 `crane-sb-main`；延后后在下一项「Bot 库」区头，不是 body。jsdom 测试另外断言 tabIndex=0（roving 同步了）。 |
| S-3 首屏与按需加载 | 已修 | `SidebarFilter.tsx` 用 `lazy(import("./FilterFields.tsx"))`，悬停或聚焦按钮时预取；测试还断言源码里没有静态 import。首屏 index 84.50→**84.10 kB**（gzip 29.48→29.29；合并后 29.30，只是取整差）。这个数字和 78.78→84.50 的来历都已写进 PROGRESS、ROUNDS、summary。占位高度：1440 实测带占位 327.5、带字段 327.5，不跳（见 N3-2 的适用范围）。 |
| S-4 文档口径 | 已修 | ADR-0007 去掉了「筛选暂缺」并补了语义；PENDING P-11 标为已决定（15:05）。raised 已更正为「对 f66f1fb +2 条」，`f66f1fb` 基线 652 而实际 661 的情况已写明。TASKS P4 数字 9+6=15 和 652→667 对得上，再 +1 回到 651，口径一致。 |
| N-1 | 已修 | 正则 `(CustomEvent(<[^>]*>)?\|EventListener)\(` 能覆盖带泛型的写法。 |
| N-2 | 已修 | 测试真实按 Esc，等一帧后断言焦点回到「…」，还先断言了打开时焦点不在「…」上。 |
| N-3 | 已修 | 项目头只剩计数，测试断言里面没有 `.crane-ui-status-dot`；截图里计数落在点列，和 mock 一致。 |
| N-4 | 已修（有两条小意见：N3-3、N3-4） | 项目头按 Shift+F10 或菜单键不再新建，按 Shift+Enter 新建并写了 `aria-keyshortcuts="Shift+Enter"`。全仓 grep 没有别的 Shift+Enter 全局绑定：BotStage 和 RoomStage 只在输入框内用 `!shiftKey` 发送，作用域不重叠，不冲突。行和区头上的 Shift+Enter 不拦截，原生激活行为不变。 |
| N-7 | 已修 | 搜索或筛选时 `count > 0` 才展开，全空时「最近」展开以显示空提示，Bot 库只跟随搜索。m12 用例把期望从「空区也展开」反过来，属于有意行为变化，注释写了理由，不算削弱。 |
| N-10 | 已修 | 去掉 `.55` 透明度，用 `--fg-3`（= `--cr-ink-3`）。测试从 tokens.css 读侧栏底、悬停、选中三种底色（`--cr-side` / `--cr-hover` / `--cr-fill-2`，正是 sidebar.css 实际用的三个 token）逐一算 ≥3:1。我按 #6E6E73 和 #A1A1A6 复核，数值与 PROGRESS 一致。 |
| 测试只增 | 成立 | 666→674（+8）。被删的 `it(` 只有 3 行，都是同名改成 async 或改期望后重新加回；没有删任何用例或断言，N-1、N-2 都是加强。 |
| 新 raised（ProjectSidebar 675→676） | 认可 | 字段拆到独立模块后，旧列表必须多一行 import。合并 import 不可行（两个模块不同），压行又被禁止，到期 R2d（P4 删除旧列表）。 |

### 合并 `75d9484`

- **raised**：对比 JSON，r2a 9 条、integration 7 条都在合并结果里，一条不丢，没有改写。两边共有 5 条，合并后新增 1 条，共 12 条，和 Verifier 的 lint.log 一致。
- **maxLines**：合并后基线里所有文件逐个和 `75d9484` 的实际行数比，**全部相等**。没有超限，也没有多余余量。分歧项取值正确：
  - 取 r2a 的值：bots 1087、rooms 824、ProjectSidebar 676、BotRosterSidebar 1822、BotStage 1240、BotWorkbench 1552、CodeChrome 686、AgentModeWorkspace 667。
  - 取 RL1 的值：accounts 832、engine 3249、role 908、registry 912、vault 1038、gateway/server 1091、QuotaConsoleModal 2086。
- **server.ts 3227**：合并基点 `bc64344` 是 3233，r2a 是 3236（+3），RL1 是 3224（−9），合并结果 3227 = 3224 + 3。`git diff bc64344 75abcae -- src/server.ts` 和 `git diff 743968a 75d9484 -- src/server.ts` 是同一处改动：Bot 会话 PATCH 接受 projectId/pinned 的 3 行，R2a 原 raised 条目已认可过。理由成立，到期 R8-03。
- **文档**：ROUNDS 增加 RL1 行；PROGRESS 和 TASKS 两边的节都保留了。全仓没有冲突标记残留。合并改动的 ui 文件只有 RL1 自己的文件，侧栏没有受影响。

### 问题清单

**blocker**：无。**should-fix**：无。

**nit**（建议记进 TASKS R2-03b，或者直接改那一行）：
- **N3-1 确认删除后焦点落到 `<body>`：可以接受。**
  - 理由：旧 ProjectSidebar 的 `confirmDelete` 本来就没有回焦，不是本轮的回归。取消、Esc、失败（行还在）三条路径都正确回到该行。
  - 但 R2-03b 写的是「并入 P2 / P4」，到期不明确。建议定为 **R2b（P2）**。
  - 修法：`confirmDelete` 成功后、`setDeleting(null)` 之前，按被删行的位置调用 `focusNeighbor`，或者在 dialog 的 `close` 事件里兜底。
- **N3-2 `.crane-sb-filter-hold { height: 295.5px }` 是按默认字体在 1440 下实测的魔法数。**
  - 问题：切到 `data-font` 的 open-runde / mono / serif / dyslexic，或者在 Windows 字体、420 抽屉宽度下，第一次打开（没有命中预取时）仍可能跳几 px。
  - 建议：R2b Popover 原语改用 `min-height`，或记住上次的实测高度。目前影响只在首次打开，而且悬停或聚焦时已经预取，所以不阻塞。
- **N3-3 `aria-keyshortcuts` 和实际动作对不上。**
  - 问题：`aria-keyshortcuts="Shift+Enter"` 挂在项目头的折叠按钮上，但 Shift+Enter 执行的不是这个按钮本身的动作（折叠），读屏会理解成快捷键触发折叠。另外「新建」按钮的 title 写了（Shift+Enter），可这个键只在焦点在项目头时才生效。
  - 建议：在项目头加 `aria-description="Shift+Enter 在此项目新建会话"`，或者在 R2b 换成项目菜单 / R2c 收进快捷键注册表时一并处理。
- **N3-4 项目头按 Shift+F10 或菜单键时没有 `preventDefault`。** 原生 `contextmenu` 事件会继续冒泡，可能弹出浏览器或 Electron 的默认菜单。行上是拦截了的。建议在项目头也 `preventDefault()`，让「什么都不做」名副其实。
- **N3-5 搜索或筛选期间点击空分区（被强制折叠）的区头，界面没有变化，但会改写已存的折叠状态。** 清空搜索后，这个分区的折叠状态会和用户之前的设置不一样。影响小。
- **N3-6 「移到项目」移到已展开的项目时，行会重新挂载。** 旧的 `triggerRef` 已经断开，焦点去了原位置的邻行，而不是跟着被移动的行走。可以接受，建议 R2b 改为按 entry.key 找到新位置的行。

### Visual QA（逐张，对照 mock 与 HANDOFF 第六节）

| 截图 | 结论 | 说明 |
| --- | --- | --- |
| `unified-light-1440.png` | 通过 | 顺序 Bot → 项目 → 群聊 → 最近 → Bot 库。项目头 crane-ui「4」、官网改版「1」只剩计数，落在点列，蓝点消失（N-3）。空闲空心圈全强度，清楚可见（N-10）。四种状态色（琥珀、蓝、红、空心）可区分。选中行整行底色。没有溢出或遮挡，主区没有变化。 |
| `unified-dark-1440.png` | 通过 | 空心圈在暗底上明显比上一轮清楚。彩点、文字、选中底色都可辨，主区和顶栏没有变化。 |
| `crop-sidebar-unified-light-1440.png` | 通过 | 时间列和点列在各分区纵向对齐，项目计数和点列右缘对齐。群聊头像区宽度一致，标题对齐，monogram 居中。 |
| `crop-sidebar-unified-dark-1440.png` | 通过 | 同上。暗色下 monogram 底圈、空心圈对比足够。 |
| `mobile-drawer-light-420.png` | 通过（⑩ 已登记） | 项目头只剩计数，空心圈清楚，行末「时间 · 点」不挤，底部「设置与算力舱」没有被遮挡。抽屉里 Bot「+」和「添加项目」常显，是旧行为，并入 ②。浮动卡片式抽屉留待 ⑩。 |
| `mobile-drawer-dark-420.png` | 通过 | 抽屉边界、分隔线、彩点清楚，遮罩下的主区正确压暗。 |
| `row-menu-light-1440.png` | 通过 | 和上一轮一致：重命名 / 置顶 / 延后 1 小时 / 归档 / 分隔线 / 删除…（危险红）。底部空间不够时向上展开，没有越出视口。宿主行保持悬停底色并显示「…」。 |
| `filter-light-1440.png` | 通过 | 「失败 ×」标签；Bot、群聊折叠成只剩区头（chevron 向右，N-7）；项目和最近各剩一条出错的行；筛选按钮显示按下态。「已归档」是旧列表残余（P4）。 |
| `filter-open-light-1440.png` | 通过 | 弹层内容加载完成（没有残留占位）：分组 / 状态 / 环境三组；「云端」置灰；Worktree 选中；重置和完成在底部。弹层下方群聊两行、最近区的 Bot 对话都还在，S-1 生效。弹层顶边上方露出约 6 px 标签边缘，DIFF 已登记。 |
| `filter-open-dark-1440.png` | 通过 | 暗色弹层边界、选中态、置灰项都可辨。「重置」深色填充、「完成」浅色主按钮，层级清楚。没有不可见的文字。 |

**VQA 总结论：通过。** 10 张截图都没有溢出、遮挡、错位、暗色不可见或多余文案。N-3、N-7、N-10 的视觉变化符合 mock 和第六节「状态点颜色走 token、空闲为空心圆」。其余和 mock 的差距都已按 R2b / R2d 登记。

### 发布包需要排除的文件
本轮没有新增需要从仓库排除的文件。以下都在仓库外，不要放进仓库或发布包：`/workspace/crane/shots/R2a-fix2/**`、`/workspace/crane/logs/R2a-fix2/**`（含 `ui-one.sh`、`ui-perfile.py` 等辅助脚本）、`/workspace/crane/logs/R2a-verify/**`。「账号与凭证-私密」目录本轮没有涉及。
