# R1h 复审（R1-15b：modes/agent 按钮迁移）

- Reviewer：独立复审者，全新上下文，只读（不改代码、不提交）。
- 范围：`git diff 412ba09..6d77bc6`（`418823b` 迁移、`8ca8783` 测试/depcruise/is-dev、`49fa87f` 合并 integration、`6d77bc6` 基线与文档）。对照 SPEC §二、§三、§五，TASKS R1-15b/R1-15c，DUPLICATES D-11。
- 证据：`/workspace/crane/shots/R1h/DIFF.md`、`/workspace/crane/shots/R1h/discard-confirm/`（含 `sheet.png`、`computed.txt`）、`/workspace/crane/logs/R1h-final/summary.txt`、`/workspace/crane/logs/R1h/stylediff/final.txt`。
- 我自己做的核实：
  1. 冻结资产：`git diff --name-only 412ba09..6d77bc6 -- ui/src/avatar assets/brand-icons ui/src/lib/brand-resolver.ts ui/src/components/BrandIcons.tsx ui/src/components/CraneBotAvatar.tsx` 结果为 **0 个文件**。
  2. 行数：AgentModeWorkspace 651→652，CodeChrome 684→685，ProjectSidebar 709→710，UnifiedComposer 497→498，AgentWorkbench 976→970。逐个看了 diff：前 4 个文件的按钮替换全是一行换一行，各自唯一的净增就是新加的 `import … from "../../components/ui/Button.tsx"`；AgentWorkbench 的 −6 来自删掉 6 行独占一行的 `type="button"`（Button 默认就是 type=button），不属于压行。
  3. 裸色 / 魔法圆角：diff 新增行里没有 `#hex`、`rounded-[Npx]`、`border-radius: <数字>`。
  4. 旧选择器改指向：在 CSS 里 grep 了 `crane-sr-filter-btn`、`crane-ctab-tool`、`crane-thread-workbench-toggle`、`crane-execution-picker`、`crane-files-viewhead`、`crane-sr-archived-head`。凡是依赖 `.crane-icon-button` 组合的上下文规则，都已改成 `.crane-ui-icon-button`（`modes.css:262`、`r177.css:562,569`、`system.css:205,304,306-307`、`workspace.css:39,89`）。其余规则只用自己的类名，不受影响。stylediff `real=0`，截图 26/26 一致，这两个证据互相吻合。
  5. 门禁（summary.txt）：build/typecheck/lint（含 arch）/ui-typecheck 全部 rc=0；test:core 985（981/0/4）；test:ui 604（603+1 skip），新增 8 例与 `r1-15b-button.test.tsx` 的用例数相符；test:frozen 20 张，0 差。

## VERDICT：PASS-WITH-NITS

硬规则没有违反，没有 blocker。冻结资产零改动，截图 26/26 一致，旧按钮类在 `modes/agent` 已清零，`confirmClassName` 已删，测试没有被削弱。**另有 2 条 should-fix，必须本轮修完，修完交新的 Reviewer 快速复审后再合并。** S-1 就是「丢弃」确认没有红色的问题，我判定它**不能延到 R1-15c**，理由见下。

---

## VIOLATION（SPEC §二 / §三 硬规则）
无。

| 规则 | 结论 | 证据 |
| --- | --- | --- |
| §二 冻结资产 | OK | 上述路径 0 diff；test:frozen 20 张 0 差 |
| §三 网关/UA/请求头/Magpie/OAuth | N/A | 只改 UI 组件、CSS、测试、depcruise 配置和文档 |
| §三 数据格式、账号与代理隔离 | N/A | 没有 store、api 或持久化改动；按钮的 onClick 逻辑逐个原样搬过来 |
| §三 不提交密钥、日志、截图 | OK | 截图和日志在仓库外（`/workspace/crane/shots`、`/workspace/crane/logs`） |

## blocker
无。

## should-fix（本轮修完）

### S-1　AgentWorkbench 两处「丢弃」确认失去错误色：本轮应修，不能延到 R1-15c
- 位置：`ui/src/modes/agent/AgentWorkbench.tsx:444`、`:489`（`confirmLabel="确认丢弃"`，现在走默认 `confirmLook`）；`ui/src/components/InlineFeedback.tsx:132`（默认 `confirmLook = { variant: "secondary", …, className: "text-[var(--err)]" }`）、`:220`；`ui/src/components/InlineFeedback.tsx:121`（docstring）。
- 现象（`discard-confirm/sheet.png`、`computed.txt`）：before 是灰底、`--err` 红字的小药丸；after 的「确认丢弃」是 `--fg` 前景色加 hairline 边框，和旁边的「取消」**完全同外观**，亮色和暗色都一样。原因是 `button.css` 的 `.crane-ui-button--secondary { color: var(--fg) }` 没有分层，而 Tailwind 工具类在 `@layer utilities` 里，层内规则压不过未分层规则，所以 `text-[var(--err)]` 不生效。
- 为什么本轮必须修：
  1. **这个回归是本轮造成的。** R1-15a 时这个缺陷只是潜在的。Git 丢弃两处之所以一直显示红色，是因为 `confirmClassName` 绕开了 Button。R1h 删掉了这条路径，红色才在这两处消失。Builder 说的「R1-15a 起就存在」只对另外 15 处默认 `confirmLook` 成立，对这两处不成立。
  2. **场景是不可撤销的数据丢失。** git discard 会丢掉工作区改动，两步确认的意义就在于第二步看起来和「取消」不一样。现在两个按钮外观相同，确认守卫的视觉作用没了。在 §四「状态、反馈」的意义上，这是功能退化，不只是外观变了。
  3. **本轮新写的 docstring 和实际不符。** `InlineFeedback.tsx:121` 写的是「always a Button … default secondary sm in the error colour」。这行是 R1h 改的，内容是错的。
  4. **测试给出了虚假保证。** `r1-15a-button.test.tsx:132,147` 只断言类名里有 `text-[var(--err)]`。jsdom 不计算层叠，所以断言能过，但这个类实际不生效。
- 修法（任选其一，都要用 `discard-confirm` 渲染脚本重拍 before/after 并附计算样式）：
  - A（范围最小，推荐本轮做）：AgentWorkbench 两处显式传 `confirmLook={{ variant: "danger", size: "sm" }}`。用的是已有 variant，不新增 CSS，确认态是实心红色，和 `ProjectSidebar.tsx:622` 的删除线程确认一致。
  - B（修根因）：把 `ConfirmActionButton` 的默认 `confirmLook` 改成 `danger`，或者在 `button.css` 里用同层规则加 `tone="danger"` 文字色变体。这会同时修好另外 15 处，但那 15 处也要截图并交 Visual QA。时间不够的话，这部分可以留给 R1-15c，A 必须本轮做。
  - 两种做法都要把 `InlineFeedback.tsx:121` 的 docstring 改成实际行为。如果走 A 而默认值暂时不改，要写明「默认值的错误色目前不生效，见 R1-15c」，不能继续写「in the error colour」。

### S-2　`asChild` + `disabled` 只加了 `aria-disabled`，激活没有拦住
- 位置：`ui/src/components/ui/Button.tsx:39-41`（`const { disabled, ...forwarded } = rest; … if (disabled) defined["aria-disabled"] = true;`）。
- 问题：`disabled` 从转发的 props 里拿掉了，换成子元素上的 `aria-disabled`，但 `onClick` 照样转发，`<a href>` 也照样能跳转。读屏会读出「不可用」，点击或按 Enter 却仍然执行。这违反 ARIA 对 `aria-disabled` 的要求：作者必须自己阻止激活。同一个文件里 `loading` 已经用 `preventDefault` 吞掉点击（`:60-63`），`disabled` 的 asChild 分支应该保持一致。测试 `r1-15b-button.test.tsx` 的 "maps disabled to aria-disabled" 只断言了属性，所以这个缺口没被发现。
- 目前生产代码里没有 `asChild disabled` 的调用方（`BotPoolModal.tsx:336`、`FlowDownKit.tsx:795`、`RoleCardPicker.tsx:124` 都没传 disabled），所以没有线上影响。但这是原语的契约，本轮已经在 TASKS ④ 里标成完成，修起来只要约 3 行。建议修法：`disabled` 时 `onClick` 改为 `preventDefault`，不调用父级的 onClick，同时设 `tabIndex` 或保留可聚焦（按 docstring 选定一种）。测试补一条：点击 disabled 的 asChild 链接，父级 onClick 不被调用，事件的 `defaultPrevented` 为 true。

## 对 arch-baseline 4 项 `--allow-raise +1` 的判定：**接受**
- `scripts/arch-baseline.json:44-48` 和 `raised` 第 3 条（`:465-473`）。
- 理由：
  1. 每项 +1 都是迁移必需的 import 行（第 2 点已核实），没有混进别的增长。
  2. 其他办法都更差：把它并进已有的 import 行，属于 R1c S-1 和 SPEC 明令禁止的「合并 import 满足 max-lines」；让 InlineFeedback 再导出 Button，会造出一个纯转发层，违反 §五.3。
  3. 走的是规定流程（`--allow-raise --reason`，有日期、理由和明细），同批 AgentWorkbench 下调 6 行，`modes/agent` 合计净 −2。这和 R1g 接受 idleEngine 上调的口径一致。
- 附带条件（记录即可，不阻塞）：这 4 个文件仍在 >400 行名单里。R1-35 拆分时要把这次上调的额度一起降回去，后续轮次不能拿「迁移 import」当理由再次上调同一批文件。PROGRESS 里写了「`418823b` 提交时前任未跑 arch」，这是流程问题，Verifier 以后要在代码提交上直接跑 `npm run arch`。

## nit

- **N-1** `ui/src/components/ui/is-dev.ts:6`：这个模块只为测试提供可 mock 的接缝。vitest 支持 `vi.stubEnv("DEV", false)`（vitest 里的 `import.meta.env` 是运行期对象），用它就不需要多一个浅模块。现在的做法功能正确，depcruise 夹具也用到了它，可以保留，但 docstring 里「这是它不内联的唯一原因」的说法不够准确。
- **N-2** `ui/src/modes/agent/ExecutionPicker.tsx:111`：IconButton 被当成「图标+文字」按钮用，而且 `aria-label` 覆盖了可见文字（label-in-name）。这个用法是旧代码带过来的，TASKS R1-15b ⑨ 已经转给 R1-15c 和 Visual QA，可以接受。到 R1-15c 时要确实改成 `Button size="sm" variant="ghost"`。
- **N-3** `ui/src/components/InlineFeedback.tsx:224`：「取消」上的 `text-[var(--fg-2)]` 和 S-1 是同一个原因，不生效，属于死工具类。已列入 R1-15c ③，这里只是提醒：修 S-1 选 B 方案时顺手一起处理。
- **N-4** `ui/src/__tests__/r1-15b-button.test.tsx:23`：`fireEvent.keyDown(…Enter)` 在 jsdom 里不会合成 click，这一行什么也没验证。真正覆盖键盘路径的是 `:24` 的 `click({ detail: 0 })`。建议删掉 keyDown 那行，或者在注释里说明。
- **N-5** `ui/src/__tests__/r1-15b-button.test.tsx:86-87`：源码扫描依赖 `process.cwd()` 是 `ui/`，而且不递归子目录。目前 `modes/agent` 没有子目录，cwd 不对时 `readdirSync` 会抛错让测试失败，不会静默通过，所以可以接受。正则可以顺带加上 `crane-round-btn|crane-pill-(primary|ghost)`，现在就锁住，免得以后回流。
- **N-6** `ui/src/modes/agent/ProjectSidebar.tsx:613`：同时传了 `disabled={busy || !roleId}` 和 `loading={busy}`，busy 时 disabled 已经生效，loading 带来的 `aria-disabled` 和吞点击是多余的。没有害处，二选一会更清楚。
- **N-7** `ui/src/styles/system.css:205`：`:is(.crane-icon-button, .crane-ui-icon-button)` 是有意的过渡双选择器。R1-15c ④ 已经列入，删旧规则时必须同批收掉，否则就成了长期并存。

## 其他已确认 OK
- **测试强度**：`r1-15a-button.test.tsx:139-148` 因为 `confirmClassName` 删除改写了断言，新断言是精确的 `toBe(...)` 完整类名，强度相当（类名口径的局限见 S-1）。`r18-f1-sidebar.test.tsx:155` 从 `crane-danger` 改成 `crane-ui-button--danger`，强度相等。没有删除任何用例，新增 8 例。
- **a11y**：`ConfirmActionButton` 的 `ariaLabel` 改成类型必填，去掉了退回到 `confirmLabel` 的名称（R1f N-2 已修）。IconButton 接受非空 `aria-labelledby`，类型上用联合约束，运行期检查用 trim。`title` 改为 `tooltip` 是一对一替换，没有丢失。所有迁移后的 IconButton 都有 aria-label。
- **loading 语义**：`aria-busy` + `aria-disabled` + 吞 click；loading 状态下的 submit 不提交表单，有测试覆盖。这一项满足 R1f N-1。
- **depcruise**：`.dependency-cruiser.cjs:45-51` 的 `ui-primitives-no-components` 规则用 `pathNot` 放行 `components/ui/` 内部依赖。`test/arch-gate.test.ts:260-274` 的夹具用例正向和反向都断言了。
- **新旧并存**：`modes/agent` 已清零；`modes/bot`、`features`、`stream` 和 7 个 CSS 文件里的旧规则，由 R1-15c 承接，有明确的验收口径（全仓 =0）。这是 a/b/c 预定的分批，不算长期并存。

---

## 复审（快速复审，`git diff 6d77bc6..023a01b`，2026-11-30）

- Reviewer：新的独立复审者，全新上下文，只读（没有 checkout，没有提交）；本节写在工作区，未提交。
- 我自己做的核实：
  - 冻结资产路径 0 diff；`scripts/arch-baseline.json` 0 diff（`raised` 没有新增，AgentWorkbench 970 行，没超过 970）。
  - diff 新增行里没有 `#hex`、`rounded-[…]`、`border-radius` 数字。
  - 在 worktree（HEAD = `023a01b`）单跑 `r1-15b-button`（10）、`r1-15a-button`（15）、`r18-f1-sidebar`（8），33/33 通过，其中「R1h S-1」用例渲染的是真实 `AgentWorkbench`。
  - 看过 `discard-confirm/sheet.png` 和 `computed.txt`：after 的「确认丢弃」亮色、暗色都是实心红底白字，和 hairline 的「取消」能明确区分。

### VERDICT：PASS-WITH-NITS

S-1、S-2 都已修好，N-4、N-5、N-6 已处理，测试没有削弱，可以合并。合并前由 Verifier 补跑一次全量 test:ui（见 RN-1）。

| 条目 | 结论 | 说明 |
| --- | --- | --- |
| S-1 丢弃确认需要 danger | ✅ 已修 | 两处都显式传 `confirmLook: { variant: "danger", size: "sm" }`，用的是已有 variant，没有新增 CSS；`InlineFeedback.tsx` 的 docstring 已改成与实际一致，不再写「in the error colour」，并指明根因留给 R1-15c ㉠；测试在真实渲染上断言 `--danger`、不带 `--secondary`，并断言「取消」不带 danger（Builder 说已做反向验证，去掉 confirmLook 会让用例失败；从断言内容看可信） |
| `discardGuard` 是去重还是压行 | **合理去重，不算压行** | 两处原本各写 2 行（`confirmLabel` 和 `disabled`），共 4 行；现在两处各 1 行展开，加 1 行注释、1 行 const，净 0。如果把 `confirmLook` 分别写在两处，每处要 +1，文件到 972。这里共享的 3 个属性在两处的语义上本来就必须一致（同一个丢弃动作的守卫，同一个 `canMutateGit`），收到一个对象里能防止两处分叉，并没有把不相关的东西塞进一行、也没有合并 import 或语句。const 那一行约 140 字符，没有超过本文件已有长行的水平。判定：可以接受 |
| S-2 asChild + disabled | ✅ 已修 | disabled 时 `onClick` 改为 `preventDefault`，调用方的 onClick 不转发，`<a>` 不跳转，元素仍可聚焦，docstring 已同步。非 disabled 时照常转发 onClick；`asChild` + `loading` 的路径仍走 busy 的 onClick，行为不变。新用例覆盖了指针点击、`detail:0`（键盘路径），以及 rerender 成启用状态后的正向断言 |
| N-4 | ✅ | 无效的 keyDown 删掉了，换成断言 `fireEvent.click(...)` 返回 false（即 defaultPrevented），比原来更强 |
| N-5 | ✅ | 正则加上了 `round-btn` 和 `pill-*`，守护范围更大 |
| N-6 | ✅（有小的视觉变化，接受） | busy 时只用 `loading`：不再有 `:disabled` 的 0.42 透明度，改为全不透明的 primary 底加 spinner（文字透明）。这是 Button 原语设计好的 loading 外观，可以接受。防重复提交现在靠 loading 吞 click 加 `pointer-events:none`；表单里按 Enter 的隐式提交走的也是对默认按钮的 click，同样会被 preventDefault，所以行为和原来一样。`createThread` 本身没有 `busy` 守卫（见 RN-2） |
| 测试强度 | ✅ 等强或更强 | r1-15b 从 8 例增到 10 例，没有删除任何用例或断言；r1-15a、r18-f1 没有改动 |
| arch / 冻结 / 裸色 | ✅ | 见上方核实 |

### 复审 nit（不阻塞）
- **RN-1** PROGRESS 里写了 test:ui 全量「推算 604→606，本轮未跑全量」。合并前 Verifier 必须在 `023a01b` 上实跑 test:ui 全量和 test:core，用实测数字替换推算值。
- **RN-2** `ProjectSidebar.tsx:288` 的 `createThread` 只在 UI 层靠 Button 的 loading 防重复提交。可以顺手加一行 `if (busy) return` 做纵深防御（这是一行逻辑改动，可以并入 R1-15c，也可以不做）。
- **RN-3** `discard-confirm` 的 after 用的是手写标记副本加真实 CSS，不是真实组件渲染。类名已经由「R1h S-1」用例在真实渲染上锁住，两者合起来作为证据足够。R1-34 harness 以后支持带 git 改动的工作区时，建议把这个状态纳入全屏截图场景。
- **RN-4** 两处丢弃的 trigger 仍走 `className` 这条旧路径（裸 `<button>`），已在 R1-15c 的 S-1 中登记，这里只是提醒：R1-15c 收窄 trigger 时，`discardGuard` 可以连 trigger 的外观一起收进去。
