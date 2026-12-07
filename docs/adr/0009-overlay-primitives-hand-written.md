---
status: accepted
date: 2026-12-01
deciders: Orchestrator（R2b-1 复审认可方案①，M-1 修复后 accepted）；提出：Builder（R2b-1）
---

# 0009 浮层原语（Popover / Menu+Submenu / Dialog / Sheet + 层栈）：自写，不引入 Radix

## 背景与问题

R2b 要求“Popover / Menu / Dialog / Sheet 各一份，删平行实现”（HANDOFF §七）。integration feddd64 上浮层是 13 套各写各的（DUPLICATES）：

- D-01 模态：`components/CraneDialog.tsx`（原生 `<dialog>`）+ 6 处侧栏/面板窄屏时自己拼 `role="dialog"`/`aria-modal`/焦点。
- D-03 菜单：`components/CascadingMenu.tsx`（子菜单延时 + 安全三角，只 2 处用）+ 8 处手写 `role="menu"`，键盘导航各写一套。
- D-05 外部点击 / Esc：`lib/use-popover-dismiss.ts`（capture）、4 处手写 `document.addEventListener("pointerdown")`（不 capture）、CascadingMenu 自带 Esc——两个 capture 阶段 Esc 同时关闭的竞态即来自这里。
- D-06 定位：`lib/place-popover.ts` 只有 1 处用；Bot 库菜单自己量取+夹取、CodeChrome 用 CSS 变量夹取。
- D-07 抽屉与遮挡计数：`lib/use-drawer-layer.ts`（`useReversibleDrawer` / `useModalLayerGuard`，每个工作区各接两次）；原生 Bot 视图遮挡计数 `pushOverlay/popOverlay` 两套手动调用，漏接就让 WebContentsView 盖住浮层。
- D-31 media query：5 套判断。

约束：spec §五 依赖策略（新依赖须 ADR，按总复杂度 = 代码量 + 概念数 + 依赖数 + 迁移成本选最低）；首屏包预算（R2a 后 index 84.10 kB）；`components/ui/` 在依赖最底层（depcruise：不得 import `features|modes|stream|store`，也不得 import `components/` 业务组件——本轮唯一放行 `components/Icons.tsx`，硬规则 2 图标只经它导出）；许可证只 MIT/Apache/BSD（硬规则 6）；冻结资产像素不变。

## 考虑的方案

实测（esbuild 0.x `--bundle --minify`，react / react-dom 外置；Radix 为 npm 当前版 `@radix-ui/react-popover@1.3.1`、`react-dropdown-menu@2`、`react-dialog@1`，2026-12-01 重新安装复测，与前任数字一致）：

| | ① 自写（选中） | ② Radix 三件 | ③ 混合：Radix DropdownMenu + Dialog，自写 Popover/Sheet |
| --- | --- | --- | --- |
| 形态 | `components/ui/layer.ts`（层栈：Esc 只给栈顶、外部点击自顶向下、遮挡计数、焦点工具、返回焦点兜底）、`Popover.tsx`、`Menu.tsx`（Menu / MenuItem / MenuSeparator / Submenu）、`Dialog.tsx`（原生 `<dialog>` + portal）、`Sheet.ts`（`useSheet`）、`place.ts`；`lib/overlay-sink.ts`、`lib/use-media-query.ts` | Popover / DropdownMenu / Dialog 包一层适配 Crane 样式；Sheet 用 Dialog 改造 | 菜单与居中模态用 Radix，抽屉、锚定 popover、遮挡计数自写 |
| 代码量 | 原语 1 090 行（含 CSS 26 行、两个 lib 66 行）；同批删除 647 行旧实现（CascadingMenu 177、CraneDialog 183、use-popover-dismiss 40、use-drawer-layer 202、place-popover 45）及调用方手写监听/定位；`ui/src` 生产代码净 +145 行（+1279/−1134，41 文件） | 适配层估 300–400 行 + 原有 Sheet/遮挡计数仍需自写 | 两套都要：自写 Popover/Sheet/层栈 + Radix 适配 |
| 包体（min / gzip） | 原语合计 16.8 / 6.6 kB；首屏 index 84.10 → 本轮实测值见 PROGRESS R2b-1（前任 WIP 87.96 / 31.19） | **+107.4 / +35.0 kB**（三件合计；单件 popover 70.6/25.0、dropdown-menu 96.0/32.4、dialog 41.8/14.2） | +101.3 / +33.6 kB（menu + dialog） |
| 概念数 | 5（层、Popover、Menu+Submenu、Dialog、Sheet），一套 props 风格 | Radix 部件约 25 个（Root/Trigger/Portal/Content/Overlay/Title/Item/Sub/SubTrigger/SubContent/RadioItem/…）+ Crane 自己的遮挡计数与 Sheet | ①+② 之和；两套 Esc/外部点击栈并存，正是 D-05 要消掉的竞态 |
| 依赖数 | 0 | +41 个包（28 个 `@radix-ui/*`、`@floating-ui/*`、`react-remove-scroll(-bar)`、`aria-hidden`、`react-style-singleton`、`use-sidecar`、`use-callback-ref`、`get-nonce`、`detect-node-es`、`tslib`）；均 MIT（tslib 0BSD） | 约 +38 |
| 迁移成本 | 19 个调用方改用原语（R2b-1 已完成），测试改动逐条见 PROGRESS | 同样 19 处 + 结构改写（Trigger/Content 包裹）；原生 `<dialog>` 的 top layer / `closedby` / 离场动画要放弃或重写；Radix Portal 与 Electron 原生视图遮挡计数要另接 | ② 的菜单部分 + ① 的其余部分 |
| a11y | WAI-ARIA menu：roving focus、Enter/Space、Esc 回触发钮、Tab 关闭、→/← 子菜单；Dialog 原生 top layer + inert + Tab 环绕；Sheet 窄屏 `role=dialog aria-modal` + inert + 回焦 | 成熟、覆盖更广（typeahead、RTL） | 同 ② 的菜单部分 |

## 决策

选 **①自写**。

- 包体：② 单是 DropdownMenu 就比本轮全部原语大 5 倍以上；首屏预算一次吃掉 35 kB gzip，超过 R2a 整轮的增量。
- 概念与竞态：Crane 必须自己做原生 Bot 视图的遮挡计数和窄屏 Sheet，② / ③ 都会留下两套层栈（Radix 的 DismissableLayer 与 Crane 的），D-05 的“两个 Esc 处理同时关闭”会以新形式复现。① 只有一个层栈（`layer.ts`），遮挡计数在 `useLayer` 一处登记（经 `lib/overlay-sink.ts` 报给 store，原语不 import store）。
- 原生 `<dialog>`：Dialog 保留 `showModal()`（top layer、背景 inert、`closedby="any"`、离场动画，减少动效时无动画），② 要换成 Radix 的 Portal + Overlay + FocusScope，丢掉这些并增加样式迁移。
- ③ 同时拥有两者的缺点，否决。
- ① 的已知短板（不做 typeahead、RTL 翻转），Crane 现在的菜单项都很短、只有中文 LTR，登记为不做。

### 实现要点（R2b-1）

- 层栈（`layer.ts`）：Esc 只交给栈顶；外部 pointerdown 自顶向下关闭，遇到包含目标的层或模态层（Dialog / Sheet）停止；触发钮自己的 pointerdown 不算外部（第二次点击 = 关闭，不是关了又开）。
- Tab 陷阱遵守层栈栈顶规则（`layer.ts` `isTopLayer`，评审 M-1）：与 Esc 一样只有栈顶层处理 Tab。Sheet 的 keydown 捕获只在自己是栈顶时调用 `trapTab`；抽屉开着时打开的 portal 对话框（删除会话、新建分组、导入 BotArk、App 根部的「设置」等）成为栈顶，Tab / Shift+Tab 在对话框内环绕，不再被抽屉抢走。
- 返回焦点兜底（BU-04、R2-03b）：菜单项打开对话框时菜单已卸载、对话框拿不到 opener；行菜单「删除…」确认后原行被删、opener 失效。`noteReturnFocus` 由发起方登记兜底目标（菜单触发钮 / 相邻行或分区头），下一个打开的 Dialog 取走，opener 失效时用它；无人取走 1 s 后作废。
- Dialog portal 到 `<body>`（BU-01）：宿主在折叠（`[hidden]`）槽位里时 `showModal()` 仍让整页 inert，却画成 0×0。portal 后任何折叠状态都可见可用；React 事件仍沿宿主的 React 树冒泡。
- 定位（`place.ts`）：一个 `placePopover`（翻转 + 夹取 + 变换祖先修正），`alignOffset` 让 Bot 库菜单保持旧的“触发钮右缘 − 24px”左缘。
- 滚动跟随（重新定位，评审 S-1）：带 `placement`（没有固定 `at` 坐标）的 Popover 在捕获阶段监听 `scroll`，任一祖先滚动时按触发钮当前位置重新调用 `placePopover`，菜单跟着触发钮走（恢复旧 ProjectSidebar `positionRowMenu` 的 R18-F1b 行为）；面板自身内部的滚动不触发重新定位。
- z-index 进 token，三级（低→高）：`--z-dropdown: 60`（锚定菜单）、`--z-floating: 180`（所有 JS fixed 定位的菜单 / popover，即 `[data-floating="fixed"]`，以及桌面子菜单）、`--z-toast: 200`（toast 栈，压在任何菜单之上，带「撤销」的 toast 不会被临时菜单盖住；评审 S-2）。`[data-floating="fixed"]` 抬到 180 的不止 Bot 库「…」菜单 `.crane-bot-menu`（原 60），还有 ProjectSidebar 行菜单 `.crane-pop-menu`（原 60）与 CodeChrome 标签右键菜单 `.crane-ctab-menu`（原 absolute、60，现 fixed）；统一侧栏 RowMenu `.crane-sb-menu` 原本就是 180。Dialog 与桌面子菜单在 top layer，不参与这一排序。
- 子菜单：桌面 `popover="manual"`（top layer），180 ms 打开、250 ms 关闭延时 + 安全三角；入场动画只在 `prefers-reduced-motion: no-preference` 下；触屏 / 窄屏内联展开。

## 后果

- 正面：删除 5 个旧文件；D-01、D-03、D-05、D-06、D-07、D-31 消除（DUPLICATES）；遮挡计数只有一条路径；`app-store.ts` 不再有 push/popOverlay。
- 负面：键盘/焦点细节由我们自己维护（`r2b-overlay-primitives.test.tsx`、`r2b-bug-audit.test.tsx` 固定契约）；没有 typeahead。
- 遗留（TASKS）：5 套浮层 class 家族（`crane-pop-menu`、`crane-shell-menu`、`crane-composer-popover`、`crane-sr-popover`、`crane-bot-menu`）的视觉合并归 R2b-2；Toast / Tabs / Tooltip / Kbd 原语归 R2b 后续子轮。

## 复核方法

`/tmp/radix-probe`：`npm i @radix-ui/react-popover@1 @radix-ui/react-dropdown-menu@2 @radix-ui/react-dialog@1 react@19 react-dom@19`，入口 `import * as X from "@radix-ui/…"`，`esbuild --bundle --minify --format=esm --external:react --external:react-dom --external:react/jsx-runtime`，`wc -c` 与 `gzip -9c | wc -c`；自写原语同法打包 `components/ui/{Popover,Menu,Dialog,Sheet,layer,place}`（Icons/Button/visual-exit/use-media-query/overlay-sink 外置）。
