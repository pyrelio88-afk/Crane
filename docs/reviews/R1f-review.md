# R1f 复审（R1-15a Button / IconButton 原语）

- Reviewer：独立复审者，全新上下文，只读（不改代码、不提交）。
- 范围：`git diff r1c-pass..2512ffc`（5 个提交：`35c167f`、`d36b555`、`5b8544f`、`049b4de`、`2512ffc`），对照 SPEC §二/§三/§四/§五.2/.6/.7/§六，TASKS R1-15a/b/c，DUPLICATES D-11，ADR-0005，PROGRESS R1f，`/workspace/crane/logs/R1f/stylediff/`，`/workspace/crane/shots/R1f/DIFF.md`，门禁 `/workspace/crane/logs/R1f-verify/`。
- 自己做的核实：用 PCRE 边界 `crane-(primary|secondary|icon-button|danger)(?![\w-])` 在 `r1c-pass` 与 `2512ffc` 两侧按目录 grep 计数（含模板字符串、三元拼接、`confirmClassName` 默认值）；逐条核对被删 tokens.css 分层规则的每个属性是否被 r177 未分层规则覆盖；核对 `--r7-*` 的有效来源；读 `equiv.mjs` 方法；单文件跑 `r1-15a-button.test.tsx`（**15/15 通过**）与 `bot-mode.test.tsx -t RoleCardPicker`（通过）。

## VERDICT：PASS-WITH-NITS

无 blocker，硬规则无 VIOLATION。像素中性证据可信（计算样式 A/B + 类等价 + 63/63 全屏 0 差）。should-fix 4 条都是文档/TASKS 口径与交接项，改动小、不需要重新做像素验证；修完交快速复审即可合并。门禁：build:ui / typecheck / lint（含 arch OK）/ ui-typecheck / test:core（984 = 980/0/4，与 R1c 修复相同）均 rc=0；**写本报告时 test:ui 仍在运行**，Verifier 需确认 rc=0，且数量 = r1c-pass 基数 + 15（不是 18）。

---

## A. 硬规则 —— OK
| 条目 | 结论 | 证据 |
| --- | --- | --- |
| 数据格式只增可选字段 | N/A | 只改 UI 组件/CSS/文档，没有 schema 或存储改动 |
| 无 UA 伪装 / 请求头改写 / Magpie | OK | diff 没有网络层代码 |
| 账号隔离、代理隔离、权限边界 | OK | 没有 store/api 逻辑改动；只是按钮外壳替换（如 `ComposerApprovalDeck.tsx:161-195`，`decide(...)` 调用不变） |
| 没有提交密钥 / 账号数据 / 截图 | OK | `git diff --stat` 只涉及 `ui/src`、`docs`、`scripts/arch-baseline.json`；截图与日志在仓库外（`/workspace/crane/shots`、`/workspace/crane/logs`） |
| 内部 id、数据目录、环境变量、存储键没改名 | OK | DOM id（`crane-nav-trigger`、`crane-workbench-trigger`）保留，`TopBar.tsx:96,104` |
| 没有重型依赖，新依赖有 ADR | OK | 0 个新依赖；ADR-0005 写明为什么不用 Radix Slot |
| 冻结资产像素不变 | OK（Verifier 待跑 test:frozen） | 没碰 `avatar/**`、`brand-icons`、`BrandIcons.tsx`、`brand-resolver.ts`；本轮没跑 test:frozen（PROGRESS R1f 已写明），由 Verifier 补跑 |

## B. 闭环 —— OK（R1-15a 范围内）；有 1 条 should-fix
- `components/`（不含 `components/ui/`）中旧的四类按钮：`2512ffc` 是 **0 行 / 0 处**（自己 grep，含模板字符串/条件拼接）。`crane-ghost`、`crane-btn-sm`、`crane-btn-lg` 在 `components/` 中也是 0。只剩 `UnifiedShell.tsx:124,153` 的 `crane-round-btn`，不属于 D-11 四类，已记入 R1-15c。
- 全仓剩余数（按处数，不算 `__tests__`）：`modes/agent` 49（primary 10 / secondary 15 / icon-button 23 / danger 1），`modes/bot` 61（23/25/13，**60 行**），`features/bot-appearance` 2（`BotAppearanceModal.tsx:324,371`），`stream/` 0。这和 TASKS 的 49 / 61 / 2 一致。
- 旧 CSS 规则保留到 R1-15c，这是 TASKS 把 R1-15 拆成 a/b/c 时就预定的分批，不算「只建不迁」。
- **ConfirmActionButton 的 `className` / `confirmClassName` 旧路径**（`InlineFeedback.tsx:120,221-228,246-248`）属于新旧并存。它现在的调用方：`components/` 里 2 处文字链接式触发器（`FlowDownKit.tsx:889`、`PluginStoreModal.tsx:352`，没用旧类）；`modes/` 里 5 处（`AgentWorkbench.tsx:445-446,491-492` 用自定义药丸样式加 `confirmClassName`；`BotWorkbench.tsx:813,1020,1225` 用旧类）。docstring 写的是「modes/ callers until R1-15b/c」，但 **TASKS R1-15b/c 没有删除或收窄这条路径的验收项**，而且「text-link triggers」意味着 `className` 路径会永久留下 → **S-1**。

## C. Deletion Test —— OK（有 nit）
- `Button`（`Button.tsx:45-47`）封装了三件事：类名组合（调用方再也看不到 `crane-ui-*`）、`type` 默认值、`loading → aria-busy`、`asChild`。`IconButton`（`:61-64`）封装了可访问名称的约束和 `tooltip`。两者都不是纯转发；类名只在这一处产生，这本身就是 D-11 要的「单一来源」。API 很小（4 个 variant、3 个 size、`loading`、`asChild`、`tooltip`）。
- `asChild` 的实现（`:29-34`）正确：`Children.only` 加 `isValidElement` 守卫；先过滤掉 `undefined`，所以子元素自己的 `ref`/`title`/`onClick` 不会被 undefined 覆盖；类名按「按钮类在前、子元素类在后」合并；`type` 不传给子元素。**不做 ref 合并、不串联事件**：父组件传入的 `onClick`/`ref`/`style` 会直接覆盖子元素自己的。ADR 已明确取舍，现有两种用法（`BotPoolModal.tsx:336` 的 `<a>`、`FlowDownKit.tsx:795` / `RoleCardPicker.tsx:124` 的 `<label>`）都不受影响 → 可以接受，见 N-3。React 19.3（`ui/node_modules/react`）把 ref 当普通 prop，所以 `<Button ref>`（`InlineFeedback.tsx:229`）和 `triggerProps.ref` 能正确转发，测试 `r1-15a-button.test.tsx:74-83` 证明了这一点。
- `type` 默认是 `button`（`:35`）；`PairingGate.tsx:107` 显式写了 `type="submit"`，测试 `:57-72` 覆盖了「只有 submit 会提交表单」。OK。
- IconButton 的 `aria-label`：判别联合（`:56-59`）在类型上强制非 asChild 时必填；运行期在 DEV 下抛错，生产下只 `console.error`（`:50-54`）。我认为可以接受：类型检查是第一道防线，tsc 已经挡住所有 `.tsx` 调用点，运行期检查只兜住 `aria-label={""}` 或动态空串；生产环境里因为可访问名称缺失而白屏，代价比漏报大。小缺陷：不认 `aria-labelledby`（N-4）。
- `loading` 只设 `aria-busy`（`:46`）：有一处语义缺口。CSS 的 `pointer-events:none` 只挡鼠标，挡不住键盘的 Enter/Space；`ghost` variant 没有 spinner，文字也不隐藏（`button.css:151-173` 只覆盖 primary/secondary/danger）。现在唯一的调用方 `FlowDownKit.tsx:303-304` 同时传了 `disabled`，所以没有实际问题 → N-1。
- `ghost`、`danger` 两个 variant 在 `components/` 里还没有调用方，但 `modes/` 和 `stream/` 有 16 处 `crane-ghost`、1 处 `crane-danger`，R1-15b/c 会用到，不算推测性抽象。

## D. 依赖方向 —— OK（记录 1 项）
- `Button.tsx` 只 import `react`；`components/*` 用 `./ui/Button.tsx`，方向是「原语 ← 组件」。depcruise `ui-primitives-no-upward`（`.dependency-cruiser.cjs:39-43`）没有违规；lint 的 arch 输出是「依赖方向违规 6（均已登记）」，`ui 环 0`（`/workspace/crane/logs/R1f-verify/lint.log`）。
- 记录：`stream/` 迁移前，必须在 `ui-stream-no-components`（`.dependency-cruiser.cjs:62-73`）里显式放行 `stream/ → components/ui/`。PROGRESS R1f 交接 ① 和 TASKS R1-15c 都已写上，可以。
- 建议（N-5）：再加一条规则禁止 `components/ui/ → components/(非 ui)`。现在的规则只禁止原语往上 import `features|modes|stream|store`，没有禁止原语 import 同级的业务组件，「最底层」还没有被机器强制。

## E. 单一来源 —— OK（有 nit）
- 样式位置：`button.css` 放在 `components/ui/` 下，和 tokens.css 单源原则**不冲突**。SPEC §五.1 的单源对象是「设计 token 的定义」，并要求轮次样式「并入组件」；`button.css` 不定义任何 token（`--*:` 0 处），只消费 token，这正是「轮次样式并入组件」的落地。测试 `r1-15a-button.test.tsx:162-166` 保证它读的每个变量在 tokens.css 里都有定义。
- 零裸色、零魔法圆角：OK。`button.css` 中没有 hex/rgb/hsl/white/black；`ButtonFace` / `ButtonText` 是 forced-colors 的系统色，合理。圆角只有 `var(--radius-full)`、`var(--radius-sm)`、`inherit`（测试 `:155-160` 守住了）。
- 但文件头「Values are tokens only」（`button.css:6`）说得过头：还有字面量 `700ms`、`2s`（`:169,252`，tokens.css 的 R9 动效约定写的是 “no literals”），以及 px 尺寸和透明度 → N-6。
- `--r7-*` 别名：`button.css` 读的是 `--r7-ink`、`--r7-ink-fg`、`--r7-hair-strong`、`--r7-ghost-hover/press`、`--r7-danger`、`--r7-focus`、`--r7-ease(-press)`。我核对过：这些变量同时在 tokens.css（`:2277` 的 `:root:not(#\#), :root:not(#\#) [data-mode-stage]`，特异性 1,1,0，别名到 `--cr-*`）和 r177.css（`:14-92`，裸 hex）里定义，**有效值来自 tokens.css**（特异性更高），r177 的定义是死覆盖。所以现在仍是单源，但新原语绑定在轮次命名的别名上，R1-15c 删 r177 时容易误判 → N-7。
- 新 token：
  - `--cr-on-danger: #FFFFFF`（tokens.css 中的 `:root` 主题块，暗色块不覆盖，所以两个主题同值）：合理。`--cr-primary-fg` 在暗色下不是白色，不能复用；r177 `.crane-danger` 也改用了它（`r177.css:185`）。
  - `--dur-hover: 170ms`：为了像素等价（`--r7-t` 原值 170ms）而加，`--r7-t` 改为它的别名，合理。但动效阶梯里又多了一档，离 `--dur-quick 180ms` 只差 10ms；注释也没按大小排序（`tokens.css:66`）→ N-8。
- 被删的 tokens.css 规则确实被覆盖了（逐属性核对）：被删的分层 `.crane-primary`（display / align / justify / gap / min-height / radius / border / background / color / padding / font-size / weight / letter-spacing / cursor / white-space，加 hover 的 opacity、disabled 的 opacity/cursor）、`.crane-secondary`（同上，加 hover 的 background/border-color）、`.crane-btn-sm`（min-height / padding / font-size / radius），每个属性在相同状态下都被 r177 的未分层规则（`r177.css:140-150,153-176,205-206`）设置。未分层规则恒胜分层规则，所以被删的规则从未生效。3 条 `:active` 选择器（scale .975）同样被 r177 的 `:195-198`、`:234`（同一个 no-preference 媒体条件）覆盖。OK。
- 引入顺序（`main.tsx:9-11`，r176 → button.css → r177）：
  - 未分层部分整体位于旧 r177「button system」的位置之前。我检查了 r177 中所有可能和新类打平的选择器（裸属性、`:where`、元素选择器），没有特异性打平的风险项。
  - 分层的 IconButton 基础规则从 tokens.css `@layer components` 的 `:387` 挪到了该层的末尾，同层次序因此变化。我检查了可能打平的 `.crane-sidebar-toggle[aria-expanded="true"]`（`tokens.css:482`，特异性 0,2,0），它和新 `:hover` 设的值相同（`--fg`），并且被未分层的 `:hover:not(:disabled)` 覆盖，无影响。`equiv.mjs` 用真实组合（含 `crane-sidebar-toggle`、`crane-role-picker-trigger`）在 r1f 构建中也实测了这一点。
  - 测试 `r1-15a-button.test.tsx:168-171` 锁住了 import 顺序。OK。

## F. 测试 —— OK
- 新增 `ui/src/__tests__/r1-15a-button.test.tsx`：**15 例**（Button 7、IconButton 3、ConfirmActionButton 2、CSS 3），单文件实跑 15/15 通过。PROGRESS 和 METRICS 写的「18 例」是错的 → S-2。
- 断言是真的：类名精确等于、`type`、`disabled` 不触发、`aria-busy` 有/无、ref/键盘转发、asChild 的 href/类序/无 type、无名 IconButton 抛错（含 `@ts-expect-error` 的类型断言）、tooltip→title 且 title 优先、ConfirmActionButton 默认外观与 look 路径。CSS 测试守住了零裸色、圆角白名单、变量都在 tokens.css 有定义、import 顺序。
- 没有既有测试被修改（`git diff --stat -- '*test*'` 只有新文件）。`__tests__` 中 9 处旧类断言（`m22-decluttering.test.tsx:152`、`r17-7-material-icons.test.tsx:28-32`、`r18-f1-sidebar.test.tsx:155`）断言的是仍然存在的旧 CSS 或 modes 元素，R1-15c 删规则时需要同步改，属于正当后续。
- 不足（N-9）：asChild「父 onClick 覆盖子 onClick」的取舍没有测试锁住；IconButton 生产路径（只 log 不抛）没有测试。

## G. 可访问性 —— OK（有 nit）
- focus-visible：`button.css:211-216` 是 2px `--r7-focus` 轮廓、2px 偏移，特异性和旧 `:is(...):focus-visible` 相同（0,2,0），强制 focus-visible 的 A/B 结果 0 差。
- disabled：使用原生 `disabled`，样式 `:disabled` 有 opacity 和 not-allowed 光标；IconButton 禁用态悬停仍有 `--surface-2` 底色，这是照搬的旧缺陷，已记入 R1-15c 交接 ②，并交给 Visual QA。
- aria：IconButton 强制要求名称；`aria-expanded` / `aria-pressed` 原样透传（`TopBar.tsx:98,105`）。RoleCardPicker 的「新建」补了 `aria-label="新建"`（`RoleCardPicker.tsx:123`），和可见文字一致，满足 label-in-name。
- 减少动态：`prefers-reduced-motion` 下关闭 transition 和 press 缩放，spinner 降为 2s（`button.css:128-132,204-208,246-254`）；forced-colors 有专门处理（`:255-264`）。
- 记录：
  - asChild 的 `<label>` 包住文件输入框时，label 本身拿不到焦点，焦点落在 `sr-only` 的 input 上，按钮外观上没有焦点环。`FlowDownKit.tsx:800` 的 input 是 `className="hidden"`（display:none），**键盘完全够不到**。这是 r1c-pass 已有的问题，不是本轮引入 → N-10。
  - ConfirmActionButton 默认触发器的名称回退到 `confirmLabel`（`InlineFeedback.tsx:250`，以及 `:213`），会得到「确认删除」这种不准确的名称。现在所有调用方都传了 `ariaLabel`，没有实际影响 → N-2。

## H. 视觉 —— OK（像素中性轮）
- 全屏截图：`/workspace/crane/shots/R1f/DIFF.md`，**63/63 逐像素 0 差**（9 个场景 × 1440/1280/420 × 亮/暗 = 54 张，加 home/search/settings-menu 亮色 9 张）。第一轮 25 张有差，原因已证实是 harness 批次组合不同（侧栏会话列表），两侧同批次重拍后消失，解释可信。harness 场景之间共享 seeded 状态的缺陷，建议并入 R1-34。
- 计算样式 A/B（`stylediff.mjs`，30 张、446 个强制状态元素）：按钮相关 0 差；自定义属性只多出 `--cr-on-danger`、`--dur-hover`。summarize 归为 real 的 7 处是添加 Bot 随机色块的选中态，与按钮无关。
- 类等价（`equiv.mjs`）：方法可信。成对注入、隐藏在屏外，鼠标移到 1439,899 以排除真实 hover；用 CDP `forcePseudoState` 强制状态；比较整套计算样式，含 `::before`/`::after` 和 `>span`；非 reduce 配置下关掉过渡再取终值；5 种配置各 5550 对、0 不一致。预期例外只有两条且都写明了：`animation-name r7-spin→crane-ui-spin`；sidebar-toggle 改名后旧类不再命中 TopBar 规则（真实 TopBar 由 A/B 覆盖）。`equiv-dbg.json` 中的 3 处是调试产物，已声明不作结论。
  - 局限：它比较的是 r1f 构建中「旧类」和「新类」，不直接证明 r1f 的旧类等于 base 的旧类。这一缺口由我上面逐属性核对被删规则补上了。
  - 局限：PairingGate、PluginStoreModal、ComposerApprovalDeck、FlowDownKit 评测/主题区没有进全屏场景，只有类级等价覆盖。我检查了 CSS 中所有针对旧类的上下文选择器（`system.css:205,304-307`、`r176.css:725-726`、`r178.css:37`、`modes.css:262`、`workspace.css:39,89`），它们的宿主都在 `modes/` 或 `UnifiedShell`，没有命中已迁移元素的。残余风险低。
- 逐屏目标、嵌套卡片、解释性文案：N/A（本轮不改外观）。

## I. 性能 —— OK（有 nit）
- 没有 rAF / 滤镜 / 监听器改动；spinner 是 CSS 动画，只在 `aria-busy` 时出现。
- 包体（`/workspace/crane/logs/R1f/base-build.log` 对比 `/workspace/crane/logs/R1f-verify/build-ui.log`）：`index.css` 250.29 → 254.12 kB（**+3.83 kB**，gzip +0.33），`index.js` 65.40 → 66.50 kB（**+1.10 kB**，gzip +0.52）。原因是 R1-15c 之前两套按钮规则并存，量级合理。ADR-0005 写的「包体增量：0 KB」不准确 → 并入 S-2。

## J. 可维护性 —— OK
- 棘轮只降：FlowDownKit 1075→1065，PluginStoreModal 580→566，QuotaConsoleModal 2109→2080，tokens.css 2514→2452，r177 裸色 83→82；`raised` 没有新增（`scripts/arch-baseline.json`，lint 输出 arch OK）。
- 没有 `console.log`、TODO、debugger 残留。`console.error` 只在 IconButton 生产兜底（`Button.tsx:53`），是有意为之。
- 记录：`RoleCardPicker` 在生产代码里没有 importer（只有 `bot-mode.test.tsx:666` 引用），本轮迁移了其中 8 处，属于既有死代码，建议 knip/R1 后续确认（N-11）。

---

## 问题清单

### blocker
无。

### should-fix（本轮修，只动文档/TASKS，不需要重新做像素验证）
- **S-1 ConfirmActionButton 旧路径没有删除时点**：`ui/src/components/InlineFeedback.tsx:120,221-228,246-248`；`docs/architecture/TASKS.md:50-51`。在 TASKS 中加明确的验收项：
  - R1-15b：迁完 `AgentWorkbench.tsx:440-492` 后删除 `confirmClassName` 属性；
  - R1-15c：`className` 路径要么删除，要么收窄为显式的「文字链接」外观（比如给 Button 加 `variant="link"` / `bare`，或在 ConfirmActionButton 加 `look="link"`），验收写成「`ConfirmActionButton` 不再接受任意 className 渲染裸 `<button>`」。
  - 同时把 docstring 改成和 TASKS 一致，删掉「text-link triggers」那种暗示永久保留的说法。
- **S-2 计数口径错误**，需改 PROGRESS R1f、TASKS R1-15a、DUPLICATES D-11、ADR-0005 后果段、METRICS R1f 行：
  - 「components/ 旧类 107→0」：准确值是 **r1c-pass 109 行 / 111 处 → 0**（四类，PCRE 边界，含模板字符串、三元拼接和 `confirmClassName` 默认值；按处：secondary 60、primary 33、icon-button 18）。分文件：BotPool 14、ComposerApprovalDeck 5、CraneDialog 1、FlowDownKit 12、InlineFeedback 3、PairingGate 1、PluginStore 13、QuotaConsole 49 行 / 51 处、RoleCardPicker 8、TopBar 3。finisher 的粗数 109 行是对的。
  - 剩余数应注明口径：「按处」49 / 61 / 2；`modes/bot` 按行是 60（finisher 的 60 行 = 61 处，两者都对，口径不同）。
  - 「18 例」改为 **15 例**（PROGRESS `:326`、METRICS `:42`）。
  - ADR-0005 `:58` 的「包体增量 0 KB」改为「无新依赖；index.css +3.83 kB / index.js +1.10 kB（raw），R1-15c 删旧规则后回落」。
  - 「91 个调用点」和迁移清单（90 条 = 83 OK + 6 MANUAL + 1 NOLABEL）对不上，统一成一个数，或注明含 ConfirmActionButton 内部的 4 处。
- **S-3 R1-15b/c 剩余清单漏了 `crane-ghost` 等**：`docs/architecture/TASKS.md:50-51`。R1-15c 的验收是「全仓旧按钮类=0」，但剩余数只统计了四类。还应列出：`crane-ghost` 16 处（`modes/agent` 1、`modes/bot` 14、**`stream/StreamingMessage.tsx` 1**）、`crane-danger` 已含在 agent 的 49 中、`crane-btn-sm` 58 处（随宿主一起迁移）、`modes/bot` 的 `crane-round-btn` 21 处（要不要算进 D-11 需要定下来）。否则 `stream/` 会显示「0 处」，看起来像不用迁移，而 depcruise 放宽这件事又只为它存在。
- **S-4 ADR-0005 状态**：`docs/adr/0005-button-iconbutton-primitives.md:2-4` 写着 `status: accepted`，但 deciders 是「待 R1f 复审确认」。复审通过后改为由 Orchestrator 确认，或者在合并前保持 `proposed`，不要自相矛盾。

### nit（进任务池）
- N-1 `loading` 语义：`Button.tsx:46` / `button.css:151-173`。键盘仍能触发，ghost 没有 spinner。建议 `loading` 时同时设置 `disabled`（或 `aria-disabled` 并拦截 onClick），spinner 覆盖全部 variant。等第二个调用方出现前在 R1-15b 决定。
- N-2 `InlineFeedback.tsx:213,250`：`aria-label={ariaLabel || confirmLabel}` 会把触发器命名成「确认…」。建议在类型上让默认 IconButton 路径的 `ariaLabel` 必填。
- N-3 asChild：父 `onClick`/`ref`/`style` 会覆盖子元素的同名 prop（`Button.tsx:32-33`）。在 docstring 写明「子元素不要自带这些」，或者在 DEV 下检测到冲突时警告；`disabled` 透传到 `<a>`/`<label>` 无效，asChild 时可映射为 `aria-disabled`。
- N-4 `Button.tsx:62`：运行期检查只认 `aria-label`，建议同时接受非空的 `aria-labelledby`。
- N-5 `.dependency-cruiser.cjs:39-43`：加规则 `components/ui/` 不得 import `components/`（非 ui）。
- N-6 `button.css:6`：文件头「Values are tokens only」改为「颜色/圆角/时长只用 token」，同时把 `700ms`、`2s` 换成动效 token（或新增 `--dur-spin`）。改时长是视觉变化，可放 R1-15c。
- N-7 `button.css` 全文：把 `--r7-*` 换成它们在 tokens.css 中实际别名到的 `--cr-*`（有效值不变，像素中性），让原语不依赖轮次命名。R1-15c 删 r177 时一并做。
- N-8 `tokens.css:66`：动效注释按时长排序；以后评估 `--dur-hover(170)` 能否并入 `--dur-quick(180)`（这是视觉变化，需 Visual QA）。
- N-9 测试补两例：asChild 子元素 onClick 被替换的取舍；生产路径无名 IconButton 只调用 `console.error`（mock `import.meta.env.DEV=false`）。
- N-10 `FlowDownKit.tsx:795-800`（既有问题）：主题导入的 input 是 `className="hidden"`，键盘够不到。改成 `sr-only`，并给 asChild 的 label 加 `:focus-within` 焦点环（`RoleCardPicker.tsx:124` 同理）。
- N-11 `RoleCardPicker.tsx` 生产代码里无 importer（只有测试引用），请 knip/后续轮确认是否删除。
- N-12 `IconButton` 被用于「图标+文字」的紧凑按钮（`RoleCardPicker.tsx:123-124`），这是沿用旧 `crane-icon-button` 的用法。R1-15b/c 迁移时考虑改用 `Button size="sm" variant="ghost"`，让 IconButton 只用于纯图标按钮（视觉需 Visual QA）。

## 截图结论
- 全部通过（像素中性）：`/workspace/crane/shots/R1f/DIFF.md`（63/63 0 差），计算样式 `/workspace/crane/logs/R1f/stylediff/out/report-*.json`，类等价 `/workspace/crane/logs/R1f/stylediff/equiv-{light,dark}-{reduce,no-preference}.json`、`equiv-light-reduce-forced.json`（各 5550/0）。
- Visual QA 单独出结论时：本轮没有要认可的视觉变更；禁用 IconButton 悬停底色留待 R1-15c 一起认可。

## 门禁（写报告时）
`/workspace/crane/logs/R1f-verify/summary.txt`：build:ui rc=0、typecheck rc=0、lint rc=0（arch OK，ui 环 0，依赖违规 6 已登记，raised 1 条为 R1c 旧记录）、ui-typecheck rc=0、test:core rc=0（980 pass / 0 fail / 4 skipped）。**test:ui 仍在运行**，Verifier 需核对 rc=0 且数量 = 基数 + 15。test:frozen 未跑，Verifier 补跑。

## 发布包需排除
本轮没有新增需要排除的文件。`docs/reviews/R1f-review.md` 和 `ui/src/__tests__/r1-15a-button.test.tsx` 按既有规则不进发布包；截图和日志都在仓库外。

---

## 修复复审（R1f-fix）

- Reviewer：全新上下文，只读；范围 `git diff 2512ffc..82fcf1e`（1 个提交，10 个文件：6 个文档 + 4 个源文件只改注释）。计数自己用 `git grep -P`（边界 `(?![\w-])`，排除 `__tests__` 与 CSS）在 `r1c-pass`（`012364e`）和 `82fcf1e` 两侧重新统计。
- 门禁：`/workspace/crane/logs/R1f-verify/summary.txt`（跑在 `2512ffc` 上）六项 rc=0，test:core 984（980/0/4），test:ui 591（590+1 skip，77 个文件），等于 R1c 修复基数 576 + 15；test:frozen rc=0。82fcf1e 只改注释和文档，不需要重跑（理由见 D）。

### VERDICT：PASS

S-1..S-4 已全部关闭，4 个源文件只改了注释，nit 都已登记且去向合理。可以合并。下面 2 条小遗留不阻塞，顺手修即可。

### A. 硬规则 —— OK
没有代码逻辑、依赖、数据格式改动，也没有改冻结资产或提交密钥/截图（diff --stat 只涉及 `docs/` 和 4 个 `ui/src` 注释）。

### B. S-1 ConfirmActionButton 删除时点 —— 已关闭
- TASKS R1-15b ①：迁完 `AgentWorkbench.tsx:440-492` 后删除 `confirmClassName`（连同裸 `<button>` 分支），验收列写了「`ConfirmActionButton` 不再有 `confirmClassName`」。
- TASKS R1-15c S-1：`className` 路径删除或收窄为显式的 link 外观，列出了现有调用方（`FlowDownKit.tsx:889`、`PluginStoreModal.tsx:352`、`BotWorkbench.tsx:813,1020,1225`）；验收写成「不再接受任意 `className` 渲染裸 `<button>`」。
- docstring（`InlineFeedback.tsx:120-121`）改为「TEMPORARY legacy path … removed or narrowed … in R1-15c」和「`confirmClassName` … removed in R1-15b」，已删掉「text-link triggers」这种暗示永久保留的说法。ADR 后果段补了同样的说明。三处说法一致。

### C. S-2 数字口径 —— 已关闭（自己复核全部一致）
| 项 | 文档 | 我的复核 |
| --- | --- | --- |
| components/ 四类（r1c-pass） | 109 行 / 111 处（secondary 60 / primary 33 / icon-button 18） | 109 / 111；60/33/18 ✓ |
| components/ 四类（82fcf1e，不含 `components/ui/`） | 0 | 0 ✓ |
| 剩余四类 | agent 49（10/15/23/1）、bot 61 处 / 60 行、features 2、stream 0 | 49（10/15/23/1）、61/60、2、0 ✓ |
| 单测 | 15 例 | 文件中 `it(` 15 个 ✓；test:ui 591 = 576 + 15 ✓ |
| 调用点 | 迁移清单 90（83 OK + 1 NOLABEL = 脚本 84，加 MANUAL 6；BUSY 是对 `FlowDownKit:304` 的重复标注）；另手写 5 处；合计 95 | migrate-report：83/6/1/1 BUSY，BUSY 和 `FlowDownKit.tsx:304` 的 OK 行是同一处 ✓；`components/`（不含 ui/）里 `<Button\|<IconButton` 共 95 处 ✓；FlowDownKit 10→9 的更正与清单一致 ✓ |
| 包体 | CSS 250.29→254.12（+3.83，gzip 42.83→43.16），JS 65.40→66.50（+1.10，gzip 22.88→23.40） | 与 `base-build.log` / `R1f-verify/build-ui.log` 逐字一致 ✓ |
| ADR 代码量 | Button.tsx 65 行、button.css 265 行 | `wc -l` 65 / 265 ✓ |

PROGRESS、TASKS R1-15a、DUPLICATES D-11、ADR-0005、METRICS 五处已同步。

### D. 4 个源文件只改注释 —— 已确认（逐行核对）
- `InlineFeedback.tsx`：改动的 2 行在 `/** … */` JSDoc 内（117-122），行数不变（321）。
- `Button.tsx`：改动 1 行、新增 1 行，都在文件头 JSDoc 的 `asChild` 条目内。
- `button.css`：改动 1 行、新增 1 行，都在文件头 `/* … */` 内，注释的结束符 `*/` 仍在新的第 2 行末尾。新文字里没有 `var(`、hex、`white/black`、`border-radius:`，所以 `r1-15a-button.test.tsx` 的 3 个 CSS 断言（正则 `var\((--…)`、颜色正则、圆角正则）结果不变。
- `tokens.css:66`：只调整注释里的排序，行数仍是 2452，等于棘轮值。`r9-motion.test.ts` 只匹配 `--name: linear(...)`，不读注释。
- 没有任何测试或脚本依赖这些注释文本（grep 过 `Durations`、`hover 170` 等）。所以 `2512ffc` 上的门禁结论适用于 `82fcf1e`。

### E. S-3 剩余清单 —— 已关闭（自己复核一致）
- `crane-ghost` 16 = agent 1 + bot 14 + `stream/StreamingMessage.tsx:92` 1 ✓；TASKS 分配为 R1-15b 1、R1-15c 15 ✓。
- `crane-btn-sm` 58 = agent 20 + bot 37（36 行）+ features 1 ✓；分配为 R1-15b 20、R1-15c 38 ✓。`crane-btn-lg` 剩 0 ✓。
- `crane-round-btn` 23 = bot 21 + `UnifiedShell.tsx:124,153` 2 ✓；已写明并入 R1-15c，范围扩展由 Orchestrator 决定。
- R1-15b/c 验收已改为「四类 + ghost + btn-sm/-lg (+ round-btn) = 0」，stream/ 不会再被误读为「0 处」。

### F. S-4 ADR 状态 —— 已关闭
`status: accepted`，deciders 改为「Orchestrator + R1f Reviewer（复审 PASS-WITH-NITS）；提出：Builder」，不再自相矛盾。PROGRESS「R1f 复审修复」表里也写了 S-4 的处理，一致。

### G. nit 处置 —— 合理
- N-3、N-6、N-8 当场改了注释，写法准确（asChild 覆盖语义、`button.css` 的 token 与字面量范围、时长按升序排列）。对应的行为或视觉改动进了 TASKS 任务池。
- N-1/2/4/5/9/11/12 进 R1-15b ②–⑨；N-6/7/10 进 R1-15c；N-8 的合并评估进 R1-08。凡是视觉变更的都标了交 Visual QA。N-10 和 N-11 标为既有问题。分配轮次合理（N-1 定在第二个 loading 调用方出现前的 R1-15b；N-7 定在删 r177 前）。

### H. 视觉 —— N/A
只改注释和文档。像素中性的结论沿用原审查（63/63 0 差）。

### I. 性能 —— OK
包体增量已如实写进 ADR，并注明 R1-15c 删除旧规则后回落。

### J. 小遗留（不阻塞，顺手修）
- J-1 `PROGRESS.md:325`（`35c167f` 行）还写着 button.css「只用 token」，和这轮已修正的 ADR、button.css 文件头（px、透明度、`700ms`/`2s` 是字面量）说法不一致。建议改成「颜色/圆角/时长只用 token」。
- J-2 `METRICS.md:42` 的 R1f 行，core/ui 两列仍是「待门禁²」。门禁已出结果，可以填 984 (980/0/4) 和 77f · 590+1。
