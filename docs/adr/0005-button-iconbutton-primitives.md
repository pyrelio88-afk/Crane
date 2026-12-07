---
status: accepted
date: 2026-11-29
deciders: Orchestrator + R1f Reviewer（复审 PASS-WITH-NITS，`docs/reviews/R1f-review.md`）；提出：Builder（R1f，R1-15a）
---

# 0005 Button / IconButton 原语：轻量组件 + variant 映射，不引入 Radix Slot

## 背景与问题

D-11：443 个 `<button>` 中约 200 个手写叠加 `crane-primary / crane-secondary / crane-icon-button / crane-danger`（以及 `crane-ghost`、`crane-btn-sm/-lg`）。这些类在 `tokens.css`（`@layer components`）、`system.css`、`r176.css`、`r177.css`、`r178.css`、`modes.css`、`workspace.css` 中被定义与反复覆盖（`.crane-icon-button` 5 个文件 28 处规则，`.crane-primary` 3 个文件 20 处），最终外观取决于层叠顺序。R1-15a 要建 `components/ui/` 下的按钮原语并迁移 `components/` 内全部调用方，且本轮**像素不变**（计算样式逐元素等价）。

约束：spec §五 依赖策略（新依赖须 ADR，按总复杂度 = 代码量 + 概念数 + 依赖数 + 迁移成本选最低）；`components/ui/` 处于依赖最底层（depcruise：不得 import features/modes/stream/store）。

## 考虑的方案

| | ① 纯 className 帮助函数 | ② 轻量组件 + variant 映射（选中） | ③ 组件 + Radix `Slot`（`@radix-ui/react-slot`） |
| --- | --- | --- | --- |
| 形态 | `buttonClass({variant,size})` 返回字符串，调用点仍写 `<button className={…}>` | `<Button variant size loading asChild>`、`<IconButton aria-label tooltip>`，类名只由 `Button.tsx` 产生 | 同 ②，`asChild` 由 `Slot` 实现 |
| 代码量 | 约 15 行 TS | `Button.tsx` 65 行（含注释）+ `button.css` 265 行 | 约 55 行 TS + 同一份 CSS |
| 概念数 | 1（函数），但 `type="button"`、`aria-busy`、图标按钮可访问名称都要调用点自己记 | 2 个组件、4 个 variant、3 个 size、`loading`、`asChild` | 同 ②，另加 Slot 的 props/ref 合并语义 |
| 依赖数 | 0 | 0 | +1（`@radix-ui/react-slot` 及其 `compose-refs`） |
| 迁移成本 | 低，但无法强制：旧类可继续手写，“旧类 = 0” 只能靠 grep | 中：迁移清单 90 个调用点（10 个文件；脚本替换 84（其中 1 处手补 `aria-label`）、动态 className 手工改 6），另手写 5 处（asChild 2、`ConfirmActionButton` 内部 3），合计 95 处 `<Button>/<IconButton>`；类型系统挡住无名图标按钮 | 同 ②，外加包体与一条依赖 ADR |
| a11y 保证 | 无 | `type` 默认 `button`；`loading` → `aria-busy`；IconButton `aria-label` 类型必填 + 运行期检查 | 同 ② |

总复杂度：① 代码最少但把规则留给每个调用点，等于没解决 D-11；③ 与 ② 唯一差别是 `asChild`，而本仓库只有两种 asChild 用法（`<a href>`、包着 file input 的 `<label>`），自写即可，不值得一个依赖。**选 ②。**

## 决策

### 组件（`ui/src/components/ui/Button.tsx`）
- `Button`：`variant = primary | secondary(默认) | ghost | danger`，`size = sm | md(默认) | lg`，输出 `crane-ui-button crane-ui-button--<variant> [crane-ui-button--<size>]` + 调用点 `className`。
- `loading`：设置 `aria-busy`（CSS 在标签上叠加 spinner）；需要阻止点击时调用方同时传 `disabled`（与旧 `ConfirmActionButton` 行为一致）。
- `asChild`：自写，约 6 行——`Children.only(children)`，非元素直接抛错，过滤掉值为 `undefined` 的 props 后 `cloneElement`，`className` 合并（按钮类在前、子元素类在后）。不做 ref 合并与事件链合并：现有两种用法都不需要；以后需要时再评估 Radix Slot（届时另起 ADR）。
- `IconButton`：`aria-label` 在类型上必填（判别联合：非 `asChild` 时 `"aria-label": string`；`asChild` 时可选，语义由子元素自带）。运行期再查一次空白名称：开发 / 测试（`import.meta.env.DEV`）直接抛错，生产构建只 `console.error`，不让线上白屏。`tooltip` 暂时落成原生 `title`，Tooltip 原语（R1-23）落地后替换。

### 样式（`ui/src/components/ui/button.css`）与层叠位置
- 旧规则逐条翻译为 `.crane-ui-*`，**选择器特异性与原规则相同**；颜色、圆角、过渡时长只用 token（目前经 `--r7-*` 别名，R1-15c 改读 `--cr-*`），px 尺寸、透明度与 spinner 的 `700ms`/`2s` 仍是字面量（R1-15c 处理）。
- 在 `main.tsx` 中 import 于 **`r176.css` 之后、`r177.css` 之前**：旧按钮规则原本就分布在这里——IconButton 的基础规则在 `tokens.css` 的 `@layer components`（新文件里同样包在 `@layer components` 中，调用点的 Tailwind 工具类如 `p-0`、`text-*` 照旧胜出），其余在 `r177.css` 的未分层“button system”段。位置 + 特异性都不变，因此原来赢 / 输给它们的每条规则（r177 之后的 `r177-bot-net`、`r178`、`r179`、`system.css` 等）结果不变。
- 旧规则保留到 R1-15c：`modes/`、`stream/`、`features/` 仍在用旧类。`tokens.css` 中已无调用方的分层 `.crane-primary/.crane-secondary/.crane-btn-sm` 规则（被 r177 未分层规则完全覆盖、从未生效）本轮删除；`tokens.css`、`r177.css`、`system.css` 中 3 处只服务于 TopBar / 导航按钮的选择器改指 `.crane-ui-icon-button`（这些元素已迁移）。

### 新增 token
- `--cr-on-danger: #FFFFFF`（tokens.css 主题 token 块，亮暗同值）：危险按钮上的文字色。r177 `.crane-danger` 的 `color: #fff` 同时改用它，r177 裸色 83→82。
- `--dur-hover: 170ms`（tokens.css 动效 token 块）：控件悬停 / 颜色过渡时长。`button.css` 用它；r177 的 `--r7-t` 改为 `var(--dur-hover)` 的别名，值不变。

### keyframes 改名
- 原语的 loading spinner 使用 `@keyframes crane-ui-spin`（`button.css`），不复用 r177 的 `r7-spin`：原语不依赖轮次样式文件里的名字，R1-15c 删除 r177 旧规则时 `r7-spin` 随之删除。两者关键帧内容相同（`to { transform: rotate(360deg) }`），`animation-name` 是计算样式中唯一预期的差异（见下）。

## 验证

- 计算样式 A/B（`/workspace/crane/logs/R1f/stylediff/`）：同一服务器，r1c-pass 的 `ui/dist`（路由替换）对 r1f 构建，14 组 30 张（home、search、settings-menu、settings-modal、compute-console、bot-pool、add-bot-api、bot-native、bot-webview；1440/420，亮/暗），逐元素比较含 `::before/::after` 的计算样式并强制 hover/active/focus-visible 状态（446 个状态元素）。除既定噪声（svg 内头像变换、相对时间行宽、添加 Bot 随机外观色块选中态）外 0 差；自定义属性只多出 `--cr-on-danger`、`--dur-hover`。
- 类等价（`equiv.mjs`）：在 r1f 构建中注入“旧类元素 / 原语类元素”成对样本（4 variant × 3 size × 3 组工具类、`<a>`/`<label>` asChild、7 组 IconButton 组合），5 种属性（无、disabled、aria-busy、aria-pressed、aria-expanded）× 5 种状态 × 5 种上下文（body、`<dialog>`、Bot / Code stage、`.crane-workbench`），亮 / 暗 × reduce / no-preference（另加 forced-colors 一次）：每次 5550 对比较、**0 不一致**；750 处预期差异全部是 `::after` 的 `animation-name: r7-spin → crane-ui-spin`。
- 单测 `ui/src/__tests__/r1-15a-button.test.tsx`（15 例）。

## 后果

- 好处：`components/` 内旧四类按钮 r1c-pass 109 行 / 111 处 → 0；按钮外观只有一个来源（`button.css`）；无名图标按钮在类型与开发期都会失败。
- 代价：R1-15c 之前两套规则并存（`button.css` 与旧规则同值），改按钮外观要两处同步；原语刻意复制了一个旧缺陷——禁用的 IconButton 悬停时仍出现 `--surface-2` 底色（分层 `:hover` 规则没有 `:not(:disabled)`），修复属视觉变更，留给 R1-15c 交 Visual QA。`ConfirmActionButton` 暂留两条旧路径供 `modes/` 调用方使用：`confirmClassName` 在 R1-15b 删除，任意 `className` 裸 `<button>` 在 R1-15c 删除或收窄为显式文字链接外观（TASKS R1-15b/c 验收项）。
- 包体增量：无新依赖；R1-15c 前两套规则并存，`index.css` 250.29→254.12 kB（**+3.83 kB**，gzip 42.83→43.16，+0.33 kB），`index.js` 65.40→66.50 kB（**+1.10 kB**，gzip 22.88→23.40，+0.52 kB）（vite build 输出，`/workspace/crane/logs/R1f/base-build.log` 对 `/workspace/crane/logs/R1f-verify/build-ui.log`），R1-15c 删旧规则后 CSS 回落。同批删除：tokens.css 中 3 组从未生效的分层按钮规则与 3 条 `:active` 选择器。
