# R2b-1 复审（Reviewer + Visual QA）

- 分支 `r2b`，head `fe87dc9`（最后一次代码提交 `077c412`）；基线 integration `58400e3`；diff：`git diff 58400e3...fe87dc9`（64 个文件，+2244/−1196）。
- 范围：浮层原语（`components/ui/{layer.ts,Popover.tsx,Menu.tsx,Dialog.tsx,Sheet.ts,place.ts,overlay.css}`、`lib/overlay-sink.ts`、`lib/use-media-query.ts`），以及 UI 审计 BU-01（含补充）、BU-02、BU-03、BU-04/R2-03b、BU-05、BU-08、BU-15。
- 依据：`docs/adr/0009-overlay-primitives-hand-written.md`、PROGRESS R2b-1 节、`/workspace/crane/logs/R2b-1/summary.txt`、`/workspace/crane/shots/R2b-1/DIFF.md`、审计 `/workspace/crane/audit/ui/BUG-AUDIT-UI.md`、handoff `docs/SPEC.md` 与 `mock/`。
- 只读审查，没有改源码。复现时在 `ui/src/__tests__/` 临时放了一个探针测试，跑完已删除，没有提交。

## 结论

**代码：FAIL**。只有 1 项 must-fix，改动面小（Sheet 的 Tab 陷阱没有查层栈），修完复审即可通过。其余是 3 项 should-fix 和若干 nit。

**Visual QA：PASS-WITH-NITS**。10 张有差异的截图都是有意改动，与 SPEC 一致（子菜单有开关延时和安全三角区；BU-03 去掉空槽位占的高）。没有发现溢出、裁切或对比度问题。不过 DIFF.md 对 `botmenu-group--1440` 的差异解释不对，z-index 的说明也不准确（见 S-2、S-3）。

已跑的单文件测试（前台，都在 110 s 以内）：`r2b-overlay-primitives`、`r2b-bug-audit`、`r2b-bug-audit-2` 共 37/37 通过。

---

## must-fix

### M-1 窄屏抽屉（Sheet）打开期间，从抽屉里打开的 Dialog 内 Tab 失效（BU-01 portal 带来的回归）

- 位置：`ui/src/components/ui/Sheet.ts:147-148`（`document.addEventListener("keydown", trapTab(..., panelRef.current), true)`），与 `ui/src/components/ui/Dialog.tsx:174`（`createPortal(..., document.body)`）组合触发。
- 原因：Sheet 在 document 的捕获阶段对所有 Tab 执行 `trapTab(event, panel)`。BU-01 之后 Dialog 被 portal 到 `<body>`，已不在抽屉面板的 DOM 里。于是 Dialog 内的 Tab 被 Sheet 判为“焦点在面板外”，先 `preventDefault()`，再把焦点拉到抽屉第一个可聚焦元素：
  - 真实浏览器中，抽屉已被 `showModal()` 设为 inert，`focus()` 不生效，结果是 Tab 和 Shift+Tab 什么都不做，键盘用户无法从「取消」移到「删除」；
  - jsdom 中，焦点被 Dialog 自己的 trapTab 再拉回关闭按钮，同样不是下一个字段。
- 影响面：≤760 px 时统一外壳左栏是模态 Sheet（`UnifiedShell.tsx` `useSheet`），这期间在侧栏里打开的所有 Dialog 都受影响：删除会话、新建线程、添加项目、新建分组（含「新建分组并移入」）、导入 BotArk、已归档 Bot、Bot 形象等。`after/dialog-confirm--420--*.png` 正好就是这个状态。修复前这些 Dialog 在抽屉的 DOM 里，Tab 是正常的，所以这是本轮引入的回归。另外，经 `setModal` 打开、挂在 App 根部的对话框（如「设置」）在 420 宽、抽屉开着时，修复前就有同样的问题，修 M-1 会一并修好。
- 复现（临时探针，已删）：`useSheet({ open: true, modalWhen: "(max-width: 760px)" })` 的面板里放一个 `<Dialog>`，在 Dialog 的第一个输入框上派发可取消的 `keydown Tab`，得到 `defaultPrevented === true`，`activeElement` 变成「关闭弹窗」。
- 建议修法：Tab 陷阱应与 Esc 一样只交给层栈栈顶。可在 `layer.ts` 导出 `isTopLayer(element)`（或让 `useLayer` 返回 `isTop()`），Sheet 的 keydown 只在自己是栈顶时调用 `trapTab`；或者至少在 `event.target` 位于其他已打开的模态层（`dialog[open]`）里时直接 return。Bot 库的「…」菜单也是 portal 到 body 的，这个修法也能顺带消除在抽屉里对它按 Tab 时焦点被抽屉抢走的问题（该问题修复前就存在）。
- 回归测试：用上面的探针形式，断言 Dialog 内 Tab 没有被 preventDefault，焦点留在 Dialog 内；再加一个 Shift+Tab 的用例。

---

## should-fix

### S-1 ProjectSidebar 行菜单丢了滚动时重新定位（R18-F1b 行为回退）
- 位置：`ui/src/components/ui/Popover.tsx:77-78`（带 placement 时只监听 `resize` 和 ResizeObserver）；调用方 `ui/src/modes/agent/ProjectSidebar.tsx:409`。
- 原因：旧 `positionRowMenu` 有 `window.addEventListener("scroll", reposition, true)`，已在 diff 中删除。现在菜单是 `position: fixed`，侧栏一滚动，菜单就和「…」或右键点脱开。统一侧栏的 RowMenu 和 Bot 库菜单修复前就没有处理滚动，现在三处行为一致，但对 ProjectSidebar 来说是退化。
- 建议：Popover 带 `placement`（且没有 `at`）时，用捕获阶段监听 `scroll` 并重新执行 `place()`；或者滚动时关闭菜单。二选一后写进 ADR，并补测试。

### S-2 z-index：`[data-floating="fixed"]` 把所有 JS 定位的菜单都抬到 180，高于 toast（70），而文档说只改了 Bot 菜单
- 位置：`ui/src/components/ui/overlay.css:5`，`ui/src/styles/tokens.css:91-92`（新 token）与 `tokens.css:1189`（`.crane-toast-stack` 仍是硬编码 70）；DIFF.md 第 22 行。
- 实际受影响的不止 `.crane-bot-menu`（60→180），还有 ProjectSidebar 行菜单 `.crane-pop-menu`（原 60，JS 固定定位）和 CodeChrome 标签右键菜单 `.crane-ctab-menu`（原为 absolute、z 60，现在改成 fixed、z 180）。RowMenu 本来就是 180。所以 DIFF.md 写的「其余浮层的 z-index 没动」不对。
- 层级关系：菜单现在压在 toast 上面。toast 在底部居中，420 宽时可能和侧栏底部的菜单重叠，带「撤销」的 toast 有可能被临时菜单盖住。两种顺序都说得通，但 SPEC 要求 z-index 层级进 token，现在只进了两级。建议补 `--z-toast`（并明确它和 `--z-floating` 谁在上；我倾向 toast 在菜单之上，常见做法也是这样），然后修正 DIFF.md 和 ADR「实现要点」里的 z-index 描述。Dialog 和桌面子菜单走 top layer，不受影响。

### S-3 Visual QA 文档：`botmenu-group--1440` 的差异原因写错了
- 位置：`/workspace/crane/shots/R2b-1/DIFF.md` 第 19 行。
- 实测：对比图里侧栏列表的位置差约 166 CSS px，不是 18 px（基线「Bot 库」区头约 y≈216 CSS px，after 约 y≈382 CSS px）。after 里 Bot 库的「设计师」行贴近底部，菜单因此向上翻转（flipY）。所以这是两次截图的侧栏滚动位置不同，不是 BU-03 的 18 px。菜单相对触发钮的位置是对的：左缘等于 trigger.right − 24（`browser-checks.txt` 已核），向上翻转也符合 placePopover 的规则。但这组对比图证明不了菜单在像素上与基线一致。
- 建议：在同一滚动位置（例如先把触发钮 `scrollIntoView({ block: "center" })`）重拍这两张，或者把 DIFF.md 的解释改成“滚动位置不同，菜单向上翻转”，并去掉“与第 2 条同源”。

---

## nit

- N-1 `ui/src/components/ui/Menu.tsx:86-88, 262-267`：在子菜单里按 Tab 只会让子菜单因 onBlur 关闭（且仅限键盘打开时），父菜单仍开着，焦点却已经离开菜单。建议子菜单的 keydown 遇到 Tab 时，调用父 Menu 的 `close("tab")`（经 MenuContext）。
- N-2 `ui/src/modes/agent/CodeChrome.tsx:372`：标签右键菜单没有 `triggerRef`，按 Esc 关闭后焦点落到 `<body>`。建议 Menu 打开时记下 `document.activeElement` 作为没有 trigger 时的回焦目标。
- N-3 `ui/src/components/InlineFeedback.tsx:56`（BU-08）：`children` 为 `0`（`{count && …}` 的形态），或者为全是假值的数组（`[false, null]`）时，仍然不会回落到错误文案。目前没有这样的调用方，可以用 `React.Children.toArray(children).length === 0` 统一判断。
- N-4 `ui/src/components/FlowDownKit.tsx:709`（BU-15）：已经存过 `language: "en"` 的用户（审计里能复现）打开设置时，会看到一个被禁用的选项处于选中状态，再保存会继续写回 `en`。建议载入时把 `en` 归一成 `zh-CN`，或者在保存时忽略它。禁用并标注、而不是直接隐藏，这个选择本身合理，符合审计给出的两种修法之一。不过“（即将支持）”算一点解释性文案，与 SPEC「不要解释性文案」有轻微张力，由 Orchestrator 定。
- N-5 `ui/src/features/sidebar/UnifiedSidebar.tsx:75-76`（BU-05）：语义是对的，下面单独说明。但 `.crane-sb-project-toggle[aria-disabled="true"]` 没有任何视觉反馈（悬停底色和手型光标都还在，`sidebar.css:10,50`），建议参照 `r176.css:228` 和 `r179.css:27` 的写法，至少把光标改成 default。
- N-6 `ui/src/__tests__/r18-f1b-row-menu-placement.test.tsx`：`vi.unstubAllGlobals()` 放在用例末尾，断言一失败 matchMedia 桩就会泄漏到同文件后面的用例。建议移到 `afterEach`。
- N-7 `ui/src/components/ui/Menu.tsx:255, 264`：一行写三条语句（`event.preventDefault(); event.stopPropagation(); …`）。不是为了凑行数上限（arch 基线没有上调），只是可读性的问题。
- N-8 `ui/src/components/ui/layer.ts` `noteReturnFocus`：菜单项执行后留下的弱 note 会存活 1 s，期间任何打开的 Dialog 都可能把它取走。opener 优先，所以实际无害；建议在注释里写明这个边界。
- N-9 ADR 0009 的 `status: proposed`：本复审认可方案①（见下）。M-1 修完后可改为 accepted，同时在「实现要点」补一句：Tab 陷阱也遵守层栈栈顶规则。

---

## 重点审查项

### 可访问性
- **焦点陷阱**：Dialog 用原生 `showModal()`，背景 inert，`trapTab` 让 Tab 在 Dialog 内环绕，正确。Sheet 有 inert、Tab 环绕、进入时多次重试聚焦，正确。**问题只在 Sheet 和 Dialog 叠在一起时（M-1）**。
- **Esc**：层栈只把 Esc 交给栈顶；IME 输入法组字时不处理；Dialog 层没有 `onDismiss`，交给原生 `cancel` 事件处理。菜单叠在 Sheet 上时，第一次 Esc 只关菜单（r18-f1b 测试改成用真实原语后更可靠）。Popover 嵌在 Dialog 里时，第一次 Esc 只关 Popover（overlay-primitives 测试已覆盖）。都正确。
- **焦点归还**：Popover 和 Menu 按 Esc 回到触发钮，菜单选择后若焦点落在 body 也回触发钮。Dialog 先回 opener，opener 不在了再用 `noteReturnFocus` 兜底（BU-04 回到菜单触发钮；R2-03b 删除后回到相邻行）。设计清楚，测试覆盖（`r2b-bug-audit` BU-04 / R2-03b）。BU-02 用 `"none"` 分支，避免重命名输入框的焦点被抢回，正确。
- **aria**：Menu 是带 `aria-label` 的 `role=menu`；菜单项 `tabIndex=-1`，只有当前项是 roving 的 tab 停靠点；子菜单触发钮带 `aria-haspopup="menu"`、`aria-expanded`，打开时带 `aria-controls`；`menuitemradio` 有 `aria-checked`。Dialog 用 `aria-labelledby` 指向标题 h1。Sheet 仅在模态时给出 `role=dialog aria-modal tabIndex=-1`，宽屏停靠时没有这些属性，正确。
- **portal 后屏幕阅读器的结构**：Dialog 挂在 `<body>`，靠 top layer 加 inert 读出，标题由 aria-labelledby 关联，不依赖宿主 DOM，没有问题。Menu 和 Popover 没有 portal（Bot 库菜单修复前就 portal），DOM 顺序仍紧跟触发钮，Tab 关闭后焦点会自然流向下一个元素。

### z-index 层级
- `.crane-bot-menu` 60→180 本身合理：菜单固定定位，需要压过滚动列和侧栏抽屉，与 `.crane-sb-menu` 原来的 180 统一。但改动范围比文档写的大，toast 仍是硬编码的 70，见 S-2。Dialog 和桌面子菜单在 top layer，不参与这一排序。

### portal 后事件和样式作用域
- React 合成事件仍沿 React 树冒泡（Menu 的 keydown 用 `closest('[role="menu"]') === menu` 过滤掉子菜单和 Dialog 冒上来的事件），行为和 portal 前一致。
- 原生 DOM 监听：这些宿主里没有用 `container.contains()` 判断“外部”的原生监听（已 grep `onBlur|relatedTarget|addEventListener(pointerdown|mousedown|click)`）。层栈把 Dialog 当作模态层，它下面的 Popover 不会因为 Dialog 里的点击而关闭。**唯一漏掉的就是 Sheet 的原生 keydown 捕获（M-1）。**
- 样式：`dialog` 相关规则都是全局的（`tokens.css` 226-296、2413-2420，`system.css` 44/53，`workspace.css` 72，`r177.css` 132）。BotRosterSidebar 和 ProjectSidebar 对话框内部用到的类（`crane-roster-dialog`、`crane-bot-source-list`、`crane-field`、`crane-primary` 等）没有找到依赖侧栏祖先的后代选择器。`[data-mode-stage="bot"] .crane-bi …` 只作用于 Inspector，Inspector 不经过 Dialog。截图 `dialog-settings`、`dialog-confirm`（1440）四张逐像素一致，可以佐证。

### BU-05 的 aria-disabled 语义
- 选 `aria-disabled` 而不是 `disabled` 是对的：表头按钮仍在 roving 导航序列里（`data-sb-nav`），读屏会报“不可用、已展开”，`title` 说明原因，`aria-expanded=true` 与实际状态一致。点击、→、← 都走 `onClick` 的守卫，不会写入折叠状态（`roving.ts` 的 ←/→ 调用 `target.click()`，同样被守卫拦下）。只缺视觉反馈（N-5）。

### BU-15 禁用而非隐藏
- 合理：符合审计给出的修法之一，用户能看出这个功能还没做，又不会误存一个没有效果的设置。遗留的已存 `en` 值见 N-4。

### ADR 0009 是否成立
- **成立。** 实测数据可以复核：Radix 三件 +107 kB / +35 kB gzip，外加 41 个包。原生 `<dialog>` 的 top layer、`closedby`、离场动画，以及 Electron 原生视图遮挡计数，用 Radix 都需要重写或另外接入。Radix 的 DismissableLayer 和 Crane 自己的层栈并存，会让 D-05 竞态以新形式复现，这个论证站得住。自写版本只有一个层栈，遮挡计数只在一处登记（`useLayer` → `overlay-sink` → store，原语不 import store，符合 depcruise）。
- 不足之处：ADR 声称“一个层栈”统一了 Esc 和外部点击，但 Tab 陷阱仍是各层各自在 document 上监听，没有纳入栈（M-1 的根因）。修复时一并收进层栈，ADR 的论点就完整了。不做 typeahead 和 RTL 已登记，可以接受。

### 被改的旧测试（13 个文件）：等价或更严，没有削弱
逐个文件统计 `it(` 与 `expect(` 的数量：没有减少的；r10-final、r18-f1b、codex-audit-ui、r2a-unified-sidebar、bot-mode、m12 有增加。
- r10-final：`useModalLayerGuard` 换成 `useSheet`，并用桩把视口设为窄屏，**新增**断言 `aria-modal="true"`，更严。
- streaming-and-shell：换成 `useSheet`；已有的 matchMedia 桩匹配 1100px，inert、aria-modal、Esc 回焦的断言都保留，等价。
- m22：扫描范围加入 `components/ui/`，路径改为 `ui/Dialog.tsx`，扫描面更大。
- design-system-craft：`subtitle` 属性已删除，原来的“副标题不渲染”断言改成“标题容器只含标题文本”，语义等价，而且不再依赖一个已被忽略的属性。
- r2a-fix-sidebar：`usePopoverDismiss` 的契约（按触发钮不关闭、外部按下关闭、Esc 关闭）原样移到 Popover 上断言，等价。
- r18-f1b：原来的手写 document 监听换成真实的 Menu 和 Sheet，**新增**“首项获得焦点”的断言，更严（unstub 的位置见 N-6）。
- codex-audit-ui：`useReversibleDrawer` 换成 `useSheet`，**新增**“非模态时 sheetProps 为空”的断言。
- r2a-unified-sidebar：原地切换加「返回」项改成了子菜单，测试改为断言 ←/→ 开关、焦点位置和最终调用，行为覆盖面更大。
- rb2、r17-7、bot-inspector：只改了 import 或属性名（`dialogRole` 换成 `sheet`），等价。
- bot-mode：键盘事件从发给 document 改成发给当前焦点（与浏览器一致），**新增**“打开即聚焦首项”的断言。文件 input 改从 baseElement 取，**新增**“不在 container 内”的断言，用来固定 BU-01。语义更严。
- m12：slot 数 5→6，**新增** data-slot 顺序断言（BU-03），更严。

### 硬规则
- 冻结资产：`ui/src/avatar/**`、`assets/brand-icons/**`、`brand-resolver.ts`、`BrandIcons.tsx`、`Icons.tsx` 在 diff 中都没有改动；DIFF.md 记录 frozen dpr1、dpr2 共 20 张 0 张不一致。
- 图标：新代码只从 `components/Icons.tsx` 导入（`ChevronRight`、`X` 等），没有直接引入图标库。
- import：没有合并；arch 基线没有上调（BotRosterSidebar 1822→1707，ProjectSidebar 下降）。

---

## Visual QA（单独结论：PASS-WITH-NITS）

逐张查看了 `cmp/` 的 10 张对比图，以及 `after/` 中的 `rowmenu-move-hover`、`bu01-new-room`、`bu02-rename`、`bu03-snoozed`、`git-popover`（与 `base-extra` 并排对比，一致）。

| 截图 | 判断 |
|---|---|
| `rowmenu-move` 1440/420 × 亮暗 | 有意改动。「移到项目…」从“原地换成列表加返回项”改为子菜单：1440 宽时在右侧弹出（`rowmenu-move-hover`，子菜单顶边与触发项对齐，距视口底 8 px 以内被夹取，没有越界），420 宽时在触发项下方内联展开（缩进 12 px）。符合 SPEC §设计基调“子菜单开关有延时，并使用安全三角区”。1440 宽时子菜单右缘压在 composer 左边框上，属于正常的浮层覆盖，不是裁切。亮暗两套对比度正常。 |
| `dialog-confirm--420`、`botmenu-group--420` × 亮暗 | 有意改动。BU-03 去掉了空的延后/归档宿主占的高度，列表上移 18 CSS px；对话框和菜单本身不变。注意：这个 420 状态下 Dialog 里的 Tab 是坏的（M-1），截图看不出来。 |
| `botmenu-group--1440` × 亮暗 | 菜单外观、左缘（trigger.right − 24）和翻转逻辑都正确；但两张图的侧栏滚动位置差约 166 px，DIFF.md 归因写错（S-3）。z 60→180 在截图里看不出来。 |
| 其余 26 张 | 逐像素一致（DIFF.md 已重算，口径可信）。 |

在所有截图中没有发现文字溢出、截断、浮层被裁切，或颜色与背景过于接近的情况。

---

## 修复清单（给 Builder）

1. M-1：让 Sheet 的 Tab 陷阱遵守层栈栈顶规则，并补 Dialog 叠在 Sheet 上时 Tab 和 Shift+Tab 的回归测试。
2. S-1：Popover 带 placement 时处理 `scroll`（重新定位或关闭），补测试。
3. S-2：加 `--z-toast` token 并确定与 `--z-floating` 的先后，修正 DIFF.md 和 ADR 里的 z-index 说明。
4. S-3：在同一滚动位置重拍 `botmenu-group--1440`，或更正 DIFF.md 的说明。

---

# 快审（修复复审，2026-12-02）

- 范围：`git diff fe87dc9..6c808c9`（b3ec05a … 6c808c9，18 个文件 +545/−40）。全新上下文、只读；只写本节。
- 亲跑：`r2b-1-review-fixes.test.tsx` + `r18-f1b-row-menu-placement.test.tsx` 22/22 通过（17.7 s）。没有跑全量门禁，门禁数字取自 `/workspace/crane/logs/R2b-1/fix/`。

## 结论

**代码：PASS-WITH-NITS**。M-1、S-1、S-2、N-1..N-8（以及 N-9、S-3 文档）都已修好。改动面小，修法与上轮建议一致。新增测试 12 例，各有修复前失败的证据。下面的问题都不阻塞合并。

**`tokens.css` 2439→2440 上调：认可。** 理由见第 2 节。

**Visual QA：PASS-WITH-NITS**。重拍的 4 张里菜单和对话框本身没有变化。不过侧栏底部「已归档」分隔线上方的间距变大了约 18 CSS px，DIFF.md 第 2 条把它归因错了（见 Q-1）。冻结资产没有改动。

## 1. 逐条核查

| 项 | 修法（位置） | 判断 | 修前失败证据 |
|---|---|---|---|
| M-1 | `layer.ts:116` 新增 `isTopLayer`：找到自身所在的栈位后，它上面的每一层都必须嵌在它里面才算栈顶；`Sheet.ts:149` 只在抽屉是栈顶时才执行 `trapTab` | 已修。portal 到 body 的 Dialog 或 Bot 库菜单会接管 Tab；嵌在抽屉里、没有 portal 的菜单不影响抽屉仍是栈顶。`useLayer` 的 `element` 与 `panelRef` 是同一个节点（`Sheet.ts:44`），查找不会落空 | `m1-before.log`：Tab、Shift+Tab 2 例失败；另 2 例（对话框自身两端环绕、没有对话框时抽屉自己环绕）修前修后都通过，作为防回退用例 |
| S-1 | `Popover.tsx:81-87`：捕获阶段监听 `scroll` 并重新执行 `place()`；有 `at` 时跳过，面板内部的滚动也跳过；cleanup 中移除监听 | 已修，恢复了 R18-F1b 的行为，ADR 已写入 | `s1-before.log` 2 例失败 |
| S-2 | `tokens.css:93` 定义 `--z-toast: 200`，`:1190` toast 栈改用它；`overlay.css` 注释已更正 | 已修。三级层次为 60 < 180 < 200；ADR 和 DIFF.md 的影响面说明（bot、pop、ctab 菜单）已更正 | `s2-before.log` 1 例失败 |
| N-1 | `Menu.tsx:290-294`：子菜单内按 Tab 时，先关闭子菜单，再调用 `parentMenu.close("tab")` | 已修。没有调用 preventDefault，与父菜单的 Tab 行为一致 | `nits-before.log` |
| N-2 | `Menu.tsx:56-83`：没有 trigger 的菜单在打开时记下当前焦点（在 `autoFocus` 之前），Esc 或选择后焦点回到它 | 已修。Popover 默认 `initialFocus="none"`，子组件的 layout effect 不会先抢焦点，所以记下的焦点可信 | 同上 |
| N-3 | `InlineFeedback.tsx:57` | 已修（边角情况见 Q-5） | 同上 |
| N-4 | `lib/appearance.ts:123` `applySavedLanguage`；`App.tsx:107`、`FlowDownKit.tsx:578` | 已修（等价性见第 2 节） | 同上 |
| N-5 | `sidebar.css` 新增 `.crane-sb-project-toggle[aria-disabled="true"] { cursor: default }` | 已修，达到上轮建议的最低要求（悬停底色仍保留，可以接受） | 同上 |
| N-6 | `r18-f1b…test.tsx`：`unstubAllGlobals` 移到 `afterEach` | 已修，断言没有改 | 只改位置，不需要失败证据 |
| N-7 | `Menu.tsx:273-275, 284-288`：一行多语句拆开 | 已修 | — |
| N-8 | `layer.ts` `noteReturnFocus` 注释 | 已修 | — |
| N-9 / S-3 | ADR 0009 `accepted`，「实现要点」补了 Tab 与滚动跟随；DIFF.md 第 3 条改为量测结论；登记 TASKS R2b-6 | 已修（DIFF.md 第 2 条仍有误，见 Q-1） | — |

测试只增不减：本轮 diff 中旧测试没有删掉任何一行 `it(` 或 `expect(`，没有改超时或 vitest 配置。

## 2. 0cfe7c8（门禁修复）

- **`applySavedLanguage` 行为等价**：e450f7d 的内联写法是 `if (language === "zh-CN" || language === "en") setLanguage("zh-CN")`，抽出的函数逐字相同；其他值（包括 undefined）也同样不改 store。参数类型 `(language: "zh-CN") => void` 可以接收 store 的 `(l: LanguageCode) => void`。两处调用都只占一行，原来的注释挪进了 helper 的 JSDoc，没有丢。这是去重复，**不是压行**。
- **`tokens.css` +1：认可。** 理由：① 上轮 S-2 要求 z-index 进 token，`--z-toast` 与已有的 `--z-dropdown`、`--z-floating` 放在同一组 token 里是唯一合理的位置，拆到别的文件反而会把三级层次分散开；② 这一行就是单纯的一个声明，没有压行，也没有为了抵消而删掉别处的行；③ baseline 的 reason 写明了降回时机（R2b-2，把 toast 和菜单样式迁出 `tokens.css`）。条件：R2b-2 的验收里要明确写上「tokens.css ≤ 2439」（见 Q-2）。
- **其他基线值只降不升，属实**：`scripts/arch-baseline.json` 的 diff 里，AgentWorkbench 970→965、CodeChrome 686→635、ProjectSidebar 676→625、UnifiedComposer 498→496、BotRosterSidebar 1822→1707、BotStage 1240→1218、app-store 409→408、r176.css 675→673，knip exports/types 141/184→139/182（删掉的条目对应 CascadingMenu 和 place-popover 两个已删除文件）。唯一上调的是 tokens.css。实测 `wc -l` 为 tokens 2440、FlowDownKit 1065、App 380、BotRosterSidebar 1707，与基线一致。

## 3. Visual QA

- `botmenu-group--1440` 亮暗：菜单相对触发钮一致（左缘为 trigger.right − 24，顶边为 trigger.bottom + 4，不翻转）。我复算了 after 上移 32 设备 px 后与 base 的差异：侧栏 300–1100 行 0 像素差，菜单只有抗锯齿差异。暗色对比度正常，删除项的红色清楚。
- `dialog-confirm--420` 亮暗：对话框本身逐像素一致，暗色「删除」按钮对比度正常。
- **Q-1（视觉变化归因写错）**：两组图里的整体位移原因相同，都是侧栏底部的 `code-extras` 宿主（「已归档」）从 47 px 变成 65 px。宿主补上 `crane-shell-slot` 后，命中了 `modes.css:151` 的 `:is([data-mode-stage="code"], .crane-shell-slot) .crane-code-tree { padding: 2px 8px 16px }`；而滚动列停在底部，所以上方内容整体上移。依据：420 宽时底部「已归档」到「设置与算力舱」这一段在 base 与 after 中位置不变（从下往上数，第一处差异出现在约 y=1404 设备 px），变化的是「Bot 库」与分隔线之间的空白，约 23→41 CSS px，1440 宽时同样如此。DIFF.md 第 2 条写的「空的延后/归档宿主不再占高度」不对，上轮复审也照这个说法认了，这里一并更正。这个变化肉眼可见：已归档上方的空白变大。它对齐的是 Code 模式里代码树的统一内边距，可以视为有意，但 DIFF.md 应该明确把它列为一项视觉变化，并由 R2b-2 决定保留还是收紧。不阻塞。
- 冻结资产：`git diff 58400e3..6c808c9` 对 `ui/src/avatar/**`、`CraneBotAvatar.tsx`、`BrandIcons.tsx`（VendorBrandIcon）、`Icons.tsx`、`assets/brand-icons/**`、`brand-resolver` 都没有改动；本轮 diff 也没有新增图标库 import 或 `<svg>`。frozen dpr1 和 dpr2 各 10 张，0 张不一致（`fix/frozen-dpr{1,2}.log`；dpr2 前两次是构建阶段 OOM，rc=137，没有跑到比对，第三次通过）。

## 4. 门禁日志核对（`gates-summary.txt`，head 0cfe7c8）

- build:ui、typecheck、lint（含 arch）、ui typecheck 的 rc 都是 0。
- test:core 合计 **1105**：`core/tally.txt` 14 块，合计 1090 = 1086 通过 / 0 失败 / 4 跳过；加上 arch-gate 两组 8/8、7/7。与修复前的 1105 相同。
- test:ui 合计 **729**：`ui/tally.txt` 23 块、92 个文件，727 通过 + 1 跳过 + 1 失败；比修复前的 717 多 12 例，正好是新文件 `r2b-1-review-fixes` 的用例数。唯一的失败在 c05 `bot-mode`「Add Bot 表单校验」，超时 5449 ms，属于 HANDOFF 列出的已知 flake；单独重跑 16/16 通过（`bot-mode-single.log`）。
- frozen 20/20，没有改任何超时。

## 5. 问题清单（都不阻塞）

- Q-1 `/workspace/crane/shots/R2b-1/DIFF.md` 第 2、3 条，以及 PROGRESS「视觉变化」：位移归因应统一为 code-extras 宿主 47→65 px（`ui/src/styles/modes.css:151` 的代码树内边距）；把「已归档」上方空白约增加 18 CSS px 明确列为可见的视觉变化，保留还是收紧由 R2b-2 决定。
- Q-2 `docs/architecture/TASKS.md:95`（R2b-2）：验收栏补一句「tokens.css 降回 ≤ 2439（撤掉 R2b-1 S-2 的 +1）」，与 baseline 的 reason 对上。
- Q-3 `ui/src/__tests__/r2b-1-review-fixes.test.tsx:234-243`（N-4）：只覆盖了设置页路径。App 启动路径 `App.tsx:107` 没有测；「保存不写回 en」也只是经 store 间接断言。可以补一个启动路径用例，或者直接对 `applySavedLanguage` 做单测。
- Q-4 `ui/src/components/ui/Popover.tsx:13`（160 字符）、`ui/src/components/ui/Sheet.ts:14`（150 字符）：新改的注释行没有按文件约 120 字符的习惯折行。两个文件分别只有 109 行和 160 行，离上限很远，所以不算压行，只是格式问题。
- Q-5 `ui/src/components/InlineFeedback.tsx:57`：`[0, null]` 这样的数组仍会显示「0」。目前没有这样的调用方，可以忽略，或者改成判断 `toArray` 后的每一项都是 `""` 或 `0`。
- Q-6 DIFF.md「冻结资产」节仍然只引用 `final/` 077c412 的日志，建议补上 `fix/frozen-dpr{1,2}.log`（0cfe7c8）。

建议：按 PASS-WITH-NITS 进入 Verifier；Q-1、Q-2、Q-6 是文档，可以随合并顺手改掉，或并入 R2b-2。
