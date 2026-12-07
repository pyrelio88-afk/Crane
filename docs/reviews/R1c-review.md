# R1c 独立复审（R1-06 / R1-07 / R1-09 / R1-10）

- 审查人：Reviewer，全新上下文，只读。没有改代码、没有提交、没有启动服务、没有读凭证目录和 `~/.crane`、没有执行 npm ci/install。本文件不提交。
- 输入：`git -C /workspace/crane/worktrees/r1c diff r1a-pass..c28a01d`（41 个文件，+685/−1122）；SPEC §二、§三、§五.1、§五.7、§六；TASKS R1-06/07/09/10；DEVIATIONS §3；PROGRESS R1c 节；门禁 `/workspace/crane/logs/R1c-final/summary.txt`、`test-frozen.log`、`lint.log`；`/workspace/crane/shots/R1c/DIFF.md`；`/workspace/crane/logs/R1c/stylediff/`（out-r107、out-r107b）。
- 自建只读脚本（都在 /tmp，不在仓库里）：`/tmp/r1crev-spec.mjs`（同名同特异度层叠冲突扫描）、`/tmp/r1crev-prune.mjs`（逐条核对 182 条被删声明）、`/tmp/r1crev-scan.mjs`（token 定义分布）。用的是仓库里已有的 `node_modules/postcss`。

## VERDICT：PASS-WITH-NITS

没有 blocker，硬规则全部 OK。R1-06/07/10 像素中性有静态层叠证明，R1-09 只有表格 11→12px 一处变化。冻结资产 20/20 张 0 差。
有 2 条 should-fix，必须在本轮修完，修完交给新 Reviewer 快速复审：
- S-1：为了压行数，把两个 token 写在同一行。
- S-2：token 单源还有残留，死声明也没清干净。

两条都像素中性，一起修正好能腾出行数，**不需要调高棘轮**。

---

## 重点 1 · 像素中性与层叠顺序

**结论：等价。** 依据如下：

1. **token 块是原样搬过去的。** 把 `r1a-pass:system.css:23-257` 和 `tokens.css:2329-2561` 逐行 diff，只有 3 处不同：
   - 新增头注释；
   - 删掉 `--cr-r-1/2/3/pill` 和 `--radius-sm/md/lg/xl: var(--cr-r-*)` 一行（R1-06）；
   - 删掉 `.crane-dialog` 选择器（R1-10，死类）。

   块内 0 条嵌套声明（全部在顶层，**未分层**），也全是自定义属性。
2. **加载顺序变了，但胜负不变。**
   - 旧顺序：tokens → 中间文件（workspace … crane-avatar）→ [token 块] → system 其余规则。
   - 新顺序：tokens → [token 块] → 中间文件 → system 其余规则。

   只有一种情况会改变胜负：中间文件里某条**未分层**声明，属性同名、特异度相同，而且匹配同一个元素。`/tmp/r1crev-spec.mjs` 把搬移块里 169 个属性的每个选择器的特异度，和 tokens.css 2329 行之前的未分层规则、所有中间文件、system.css 逐一对比：**0 处同特异度冲突**。
   - re-point 用 `:not(#\#)`，特异度 (1,1,0)/(1,2,0)，高于各模式选择器 (0,1,0)–(0,3,0)。
   - `:root`/`:root[data-theme]`/`:root[data-font]` 上的 `--cr-*`、`--font-ui`，在其他文件里没有任何未分层定义。

   system.css 其余规则和 token 块的相对顺序不变。
3. **`@layer` 与 `@theme static`。**
   - 圆角改用 `@theme static`（进 Tailwind 的 theme 层，`:root,:host`）。旧值：@theme 8/8/8/14/14/14/14/9999，re-point 覆盖后 sm/md=8、lg/xl=14。新值 xs/sm/md=8、lg/xl/2xl/3xl=14、full=9999，**逐项相同**。
   - 全仓（r1a-pass）除 @theme、base 层和 system.css re-point 之外，没有任何文件定义 `--radius-*`。所以删掉 re-point 里 `[data-mode-stage]` 那份 `--radius-*`，不会让哪条模式级覆盖“露出来”。
   - `static` 多输出了未使用的 `--radius-xs`、`--radius-3xl`（产物 grep 确认，全仓无引用），无影响。
   - 产物 CSS 对比：`--cr-r-1:var(--radius-sm)` 单一定义；`--radius-*` 每个只定义一次。
4. **182 条「被覆盖的 @layer 声明」：全部核过，不止抽 15 条。** `/tmp/r1crev-prune.mjs` 按 `r107-pruned-root-decls.txt` 的行号，在 `a2535ee^:tokens.css` 中定位每一条，检查三点：
   - (a) 位于 `@layer base`；
   - (b) 不是 `!important`（分层的 important 会反过来压过未分层的普通声明）；
   - (c) 选择器只匹配根元素，并且旧 system.css 有一条**无条件、未分层**、选择器为 `:root` 或 `:root:not(#\#)` 的同名声明。

   结果 **bad=0**。分布：base `:root` 57、`@media (prefers-color-scheme: dark) :root:not([data-theme=light])` 35、`[data-theme=light]` 36、`[data-theme=dark]` 36、`@media (prefers-reduced-transparency) :root` 7、`[data-glass=off]` 7。

   逐类代表（16 条）：

   | 原行 | 选择器 | 声明 | 覆盖它的未分层声明 |
   | --- | --- | --- | --- |
   | 21 | `:root` | `--font-sans: "Geist"…` | `--font-sans: var(--font-ui)` |
   | 88 | `:root` | `--bg: var(--bg-light)` | `--bg: var(--cr-side)` |
   | 103 | `:root` | `--caret-color: var(--accent)` | `--caret-color: var(--cr-accent)`（design-system-craft 的断言改成这条，正确） |
   | 110 | `:root` | `--crown: var(--accent)` | `--crown: var(--cr-ink-1)` |
   | 135 | `:root` | `--space-1: 6px` | `--space-1: 6px` |
   | 136 | `:root` | `--text-lg: 15px` | `--text-lg: var(--cr-fs-4)`（15px） |
   | 197 | `:root` | `--scrollbar-track: transparent` | re-point 同值 |
   | 247 | `@media(dark) :root:not([data-theme=light])` | `--bg: var(--bg-dark)` | re-point 无条件定义，dark 下取 `--cr-side` 的暗色值 |
   | 249 | 同上 | `--panel` | `--panel: var(--cr-raised)` |
   | 264 | 同上 | `--focus-ring` | `--focus-ring: var(--cr-accent-soft)` |
   | 296 | `:root[data-theme=light]` | `--panel` | 同上 |
   | 321 | 同上 | `--material-thin` | `--material-thin: var(--cr-side)` |
   | 352 | `:root[data-theme=dark]` | `--accent: var(--accent-dark)` | `--accent: var(--cr-primary)` |
   | 1874 | `@media(reduced-transparency) :root` | `--material-blur-thick: 0px` | re-point `0px` |
   | 1876 | `:root[data-glass=off]` | `--material-blur-regular: 0px` | re-point `0px` |
   | 24 | `:root` | `--font-mono` | `--font-mono: var(--cr-font-mono)` |

   自定义属性在根元素上计算一次，后代继承的是计算值。根上同名的未分层声明必然胜出，所以这些声明在任何状态下都不会生效，删掉是安全的。
5. **动态证据和静态结论一致。**
   - out-r107b 的计算样式 A/B：非 SVG 的差异只有随机色块的选中环 `crane-swatch`，以及相对时间导致的会话行宽度（71↔75px）。
   - `test:frozen` 20/20 张 0 差。
   - DIFF.md 和独立 VQA（`shots/R1c/VQA.md`）都判定截图差异全部是噪声。我抽看了 `screens-diff/code-session--1440x900--dark.png`，红点只落在会话行的“N 分”上。
6. **R1-09 只有表格变了 1px。**
   - `StreamingMessage.tsx:86`（代码块）12px → `--radius-code`=12px，0 变化；`:122`（表格）11px → 12px，经允许。
   - 气泡 18px → `--radius-bubble`=18px，涉及 `BotStage.tsx:1065,1089`、`RoomStage.tsx:654`。
   - 审批卡 `rounded-[14px]` → `--radius-lg`（14px）。
   - 另外配对检查了所有 `var(--cr-r-*)` → `var(--radius-*)` 的替换行（294 对）。映射一律是 1→sm、2/3→lg、pill→full，非测试文件 0 例外。

## 重点 2 · 冻结资产

- `BrandIcons.tsx` 本轮 0 改动：`:57,75,178` 仍是 `rounded-[var(--cr-r-1)]`。别名 `tokens.css:97` 写的是 `--cr-r-1: var(--radius-sm)`，在 base 层 `:root`，计算值 8px，和旧值一样；全仓没有其他地方重新定义 `--cr-r-1`。品牌图标 4 张冻结图 0 差。
- `.crane-brand-raster { border-radius: 22.5%; }` 的豁免（`scripts/arch/collect.mjs` 的 `RADIUS_EXEMPT`）是合理的：这条规则属于 §二.2 VendorBrandIcon 的栅格裁切，22.5% 是超椭圆近似，进 token 反而会让冻结外观可以被调动。豁免范围也收得够紧：
  - 按“文件 + 完整规则正则”匹配，用的是非 global 的 `replace`，第二份副本会照常计入；
  - `test/arch-gate.test.ts` 新增用例覆盖了“改值仍计入”和“换文件仍计入”；
  - 只此一条（`system.css:188`）。
- 头像 keyframes 没动：diff 里删掉的 `@keyframes` 只有 crane-mark-pop、crane-drawer-right-in、crane-bot-spark、crane-bot-idle-alive。`crane-avatar.css` 只做了两处 `var(--cr-r-*)` 改名，值相同。`ui/src/avatar/**` 0 改动。

## 重点 3 · R1-10 死类

- 复算：`r1a-pass` 与 `c28a01d` 全部 CSS 的类集合相减，正好 **61 个** = 51 个死类 + 10 个仅测试引用，和 DEVIATIONS 的清单逐项一致。
- 对 61 个类**全部**在 `ui/src`（含测试）、`ui/index.html`、`desktop`、`src`、`test` 中做了整词 git grep，结果分三类：
  - 生产代码 0 引用；
  - 命中的只有前缀误报：`crane-bot-about-list/-title`、`crane-msg-row-offscreen`（仍在 `tokens.css:1231`）、`crane-swatch-custom-row/-chip/…`、`crane-form-label-row`、`crane-eval-empty-sub`（测试断言不存在）；
  - 测试里的反向断言：`test/native-clients.test.ts:170`。
- 动态拼接：`crane-…${}` 模板全集只有 `crane-${mode}-left/right-pane`、`crane-bot-${id}`、`crane-bot-account-${…}`、`crane-code-tab-${…}`、`crane-plush-${…}`、`crane-brand-raster${…}`、`crane-int-…`，以及 src 里的临时文件名，**没有一个能拼出被删的类**。`is-*` 只有 is-ok/is-selected/is-active/is-exited，`is-invalid` 0 引用（`.crane-member-grid` 的 className 是静态的，`BotRosterSidebar.tsx:1234`）。`classList.add` 只有 `crane-msg-locate`。
- 选择器层面的风险都排除了：
  - `:is()` 只改了一处：`:is(.crane-mode-menu, .crane-bc-menu)` 改成 `:is(.crane-bc-menu)`，两个参数同为类级，特异度不变；
  - 被删的 `:has(.dead)` 全是正向用法（`workspace.css:140`、`modes.css:364-365`），没有 `:not(:has(.dead))`；
  - 逗号列表只删项，不影响其余选择器的特异度。
- 另外删除的 `crane-bot-spark`、`crane-bot-idle-alive` 两个 keyframes：唯一的 `animation` 使用者是 `r1a-pass:tokens.css:1691-1700` 的同名死类，另一处出现是 `:548-549` reduced-motion 列表里的选择器，非 CSS 文件 0 引用。删除正确。
- 10 个仅测试引用的类，测试改动没有削弱，见重点 4。其余 8 个（m22 里的 `crane-palette-foot` 等）测试本来就断言“不存在”，删掉 CSS 后断言仍然成立。

## 重点 4 · 测试改动

| 文件 | 改动 | 判定 |
| --- | --- | --- |
| m12-shell-and-sidebar `:226` | 改读 tokens.css 中原样搬入的 re-point 块，断言内容不变 | 正当；变量名 `systemCss` 现在读的是 tokens.css，见 N-2 |
| design-system-craft `:45-46` | `--caret-color: var(--accent)` → `var(--cr-accent)` | 正当：原断言指向被覆盖的死副本，新断言是实际生效值，更强 |
| bot-stage-audit `:75-76` | `await waitFor(() => expect(onLocated).toHaveBeenCalledOnce())` | 正当：被动 effect 的 flush 时序问题。“恰好一次”的断言保留，产品代码未动，没有削弱 |
| r10-final `:153-156` | 原断言 `indexOf(-1) < x` 永远成立；改成定位真实的 `<span>Bot 形象</span>`（`BotRosterSidebar.tsx:1038`，排在 `:1043` config 之前），并断言 ≥0 | **加强** |
| m21 `:129-160` | `--cr-r-*` 断言改为 @theme 值 + system.css 不得定义 `--cr-*`/`--radius-*`；暗色对话框正则改匹配 `dialog` | 正当，等强或更强；另新增 R1-09 用例 1 个（含 `--radius-code` 两条断言） |
| m22 `:106` | “非分级圆角”白名单从 `var(--cr-r-` 放宽到 `var(--(radius\|cr-r)-` | 必要，但放得过宽，见 N-1 |
| m22 `:152` | `--cr-r-pill` → `--radius-full` | 正当 |
| test/arch-gate | +1 豁免用例 | 新逻辑有测试 |

数量：test:core 977 → 978，test:ui 562 → 563（75 个文件）。没有测试被删除或改成只跑不断言。

## 重点 5 · 规避棘轮：两个 token 挤在一行

`tokens.css:12`：`--radius-bubble: 18px; --radius-code: 12px; /* … */`。PROGRESS 明说是“为不超 tokens.css max-lines 棘轮（2561）”。SPEC §七把“为了减少行数牺牲可读性”列为禁止事项，按此判 **should-fix（S-1）**，不判 blocker，因为它像素中性，影响局限在一行。但这是一个会被效仿的先例（r1d 也有同类做法），必须在本轮纠正。

修法（推荐 A，不需要调高棘轮）：
- **A（推荐）：** 先做 S-2 的死声明清理。光 `@supports light-dark()` 里的 30 条死声明，加上 `--code-muted` 的 5 处，就能净减 30 多行，失去引用的 `*-light/*-dark` 源变量还能再删一批。之后把 `--radius-bubble`、`--radius-code` 拆成各占一行，注释分开写，tokens.css 仍低于 2561。
- **B：** 如果以后真的是因为加 token 而需要放宽：允许 `npm run arch:update` 调高单个文件的上限，但必须在 `scripts/arch-baseline.json` 写明理由（`raised` 条目加原因字段），并在 PROGRESS/DEVIATIONS 登记，交 Reviewer 认可。不要用压行代替。
- **C（中期）：** 拆分 tokens.css（2561 行，远超 400 的目标）：
  - `tokens.css` 只放 `@theme` 和 token；
  - base 层的元素规则、`@layer components` 分到对应文件；
  - 或者拆成 `tokens/theme.css` + `tokens/legacy-repoint.css`。

  建议作为 R1-08 之后的独立任务。

同时建议给 r1d 和后续 Builder 立一条规则：**禁止以合并行、合并 import 的方式满足 max-lines**。lint 能识别的部分可以加一个简单检查：`@theme` 块内每行最多一个 `--x:` 声明。

## 重点 6 · 单一来源

- **tokens.css 是 `--cr-*`、圆角、字体/字号/间距的唯一定义处：** system.css 里没有 `--cr-*`、`--radius-*` 定义，裸色 0。
- **`--cr-r-*` 计数如报告所说是 4：** `BrandIcons.tsx` 用了 3 处 + 别名定义 1 处（不含测试）。TASKS R1-06 验收栏仍写着“`--cr-r-` 计数=0”，偏差有理由（冻结），但应该改掉验收文字或登记到 DEVIATIONS，见 N-3。
- **残留（S-2）：**
  - `system.css:100` 仍有一条 token re-point：`:root:not(#\#), :root:not(#\#) [data-mode-stage] { --code-muted…; --code-muted-light…; --code-muted-dark… }`，没有随块一起搬走。
  - 因为它的存在，tokens.css 里分层的 `--code-muted` 声明全是死的：`tokens.css:86,182,200,212,223`，以及 `:115` 里 `--code-muted-light/-dark` 的定义。
  - 中间文件里没有 `--code-muted*` 定义，所以把这条搬进 tokens.css 的块里是像素中性的。
  - `system.css:238` 的 `.crane-bot-center { --bot-chat-width … }` 是组件局部的布局变量，不算设计 token，可以留下。
- **范围外（N-5，进任务池）：** 轮次文件里仍有约 278 条未分层的旧 token 定义：modes 80、r176 64、r177 128、r178 6，选择器是 `:root`、`[data-mode-stage=…]` 及其暗色变体。除 `.crane-terminal-plate`、`.crane-shape-cell` 这两条元素级定义外，**全部被 re-point（1,1,0）/（1,2,0）覆盖、从未生效**。
  - R1-07 的范围只写了 system.css，所以不算本轮违规，但 §五.1 的目标没有完全达成。
  - 另外 `design-system-craft.test.tsx:43,47` 断言的正是 modes.css 里这类死声明（`[data-mode-stage="bot"] --selection-bg/--caret-color`），和 DEVIATIONS §4 的“测试断言死数据”属同一类问题。

## 重点 7 · `@supports light-dark()` 残留

**应该在本轮删掉（并入 S-2）。**
- `tokens.css:152-190` 共 37 条声明。其中 30 条的属性（`--bg … --material-solid`、`--code-bg/head`、`--scrollbar-track/thumb` 等）在搬移块里有无条件、未分层的根元素定义，和已删的 182 条完全同类，**从未生效**。
- 剩下 7 条 `--code-fg/muted/string/number/type/fn/keyword` 没有被 re-point 覆盖，是真的在用（其中 `--code-muted` 在 S-2 修完前其实也被 `system.css:100` 覆盖）。
- 这些不是新问题，但 R1-07 声称“删除被覆盖的 @layer 根元素声明”，这一块是漏网的（裁剪脚本没有深入嵌套在规则里的 `@supports`）。保留它会让 tokens.css 里同时存在两套 `--bg` 定义，读代码的人会误以为 `light-dark()` 在起作用。
- 删掉之后，再用 grep 确认 `--bg-light/-dark … --material-*-light/-dark` 等源变量是否已无引用，无引用的一并删除。`--accent-*`、`--selection-bg-*`、`--raise-*` 在别处还各有 2 处引用，要保留。

---

## 清单 A–J

**A. 硬规则：OK**
- 数据格式、旧数据可读：N/A（只改 CSS/TSX 的 className 和测试）。
- 无 UA 伪装、无改写请求头、无 Magpie：OK，diff 不涉及 src/ 网络代码。
- 账号/代理隔离、权限边界：OK，未触及。
- 无密钥/账号数据入库：OK，diff 只有样式、测试、文档和 arch 脚本。
- 内部 id、数据目录、环境变量、存储键：OK，未改。
- 无重型依赖，新依赖有 ADR：OK，无新依赖（package.json 未改）。
- 冻结资产像素不变：OK。`/workspace/crane/logs/R1c-final/test-frozen.log` 20 张比对 0 张不一致，rc=0；`BrandIcons.tsx`、`ui/src/avatar/**` 0 改动。

**B. 闭环：OK。** `var(--cr-r-*)` 在非测试文件里全部迁完（CSS 和 14 个 TSX）；旧的 `--cr-r-2/3/pill` 定义已删；唯一保留的是冻结用别名，有理由。

**C. Deletion Test：OK。**
- 新抽象只有两个语义 token：`--radius-bubble`（保留 18px 气泡值）、`--radius-code`（统一代码块和表格），各自封装了一个设计决定，有注释；
- `RADIUS_EXEMPT` 封装冻结豁免，有测试。
- 没有纯转发层。

**D. 依赖方向：OK。** 没有改 import。`lint.log`：`arch: OK … 环 src 10、ui 0；依赖方向违规 7（均已登记）`，与基线一致。

**E. 单一来源：部分达成。** `--cr-*`、圆角、字体/字号/间距 token 已单源。残留见 S-2（`system.css:100`、`tokens.css:152-190` 和 `--code-muted` 的死副本）和 N-5（轮次文件，范围外）。

**F. 测试：OK。** 数量 978 / 563 都没有减少；修改有理由，r10-final 由空断言改成了真断言；新逻辑（豁免、R1-09 token）有测试。小问题见 N-1、N-2、N-6。

**G. 可访问性：OK。** 删掉的 `:focus-visible` 只属于死类 `.crane-web-inspector-proxy`；reduced-motion 列表只去掉了死类；没有改焦点、aria 或对比度的生效值（计算样式 A/B 0 差）。

**H. 视觉：OK（有一项待 VQA）。**
- 320 张全屏截图对 R0：116 张 0 差，204 张差异都归因于相对时间、头像待机帧、随机预览、抗锯齿，附重拍对照和同服务器 A/B（`shots/R1c/DIFF.md`、`shots/R1c/VQA.md`）。我抽看 `screens-diff/code-session--1440x900--dark.png`，与结论一致。
- 待 Visual QA：表格圆角 11→12px，截图集里没有对话记录场景，**没有截图证据**。建议在截图集里补一个带代码块和表格的会话场景。

**I. 性能：OK。** 主 CSS 从 272.9 KB 降到 254.0 KB（−18.9 KB），gzip 从 46.4 KB 降到 43.5 KB（−2.9 KB）。没有新增动画或滤镜。

**J. 可维护性：有一条 should-fix（S-1）。** 行数都没超过棘轮（tokens 2561、system 309、modes 493、r176 726、r177 748），但 `tokens.css:12` 是为了压行而挤成一行。死代码见 S-2；注释措辞见 N-4。

---

## 问题清单

### blocker
无。

### should-fix（本轮必须修）
- **S-1** `ui/src/styles/tokens.css:12`：`--radius-bubble`、`--radius-code` 同行声明，是为了不超 max-lines 棘轮而牺牲可读性（违反 SPEC §七）。修法：每个 token 单独一行，注释分开写；行数靠 S-2 的删除腾出来，**不要**调高棘轮。如果 S-2 之后仍然超限，按“重点 5”里的 B 走登记流程。
- **S-2** 单源残留和死声明清理（全部像素中性）：
  1. 把 `ui/src/styles/system.css:100` 的 `--code-muted` re-point 移到 tokens.css 的 RB1 块里，放进 `:root:not(#\#), :root:not(#\#) [data-mode-stage]` 块末尾；
  2. 删除 `tokens.css:152-190` `@supports (color: light-dark(...))` 中被 re-point 覆盖的 30 条声明；
  3. 删除 `--code-muted` 的分层死副本：`tokens.css:86,182,200,212,223`，以及 `:115` 的 `--code-muted-light/-dark`；
  4. 用 grep 确认后，删除已无引用的 `*-light/*-dark` 源变量。

  验证：
  - 用 `logs/R1c/stylediff` 的 A/B 重跑，或至少用 `/tmp/r1crev-spec.mjs` 同法核对，确认没有同特异度冲突；
  - m21 再加一条断言：`system.css` 不得含 `:root:not(#\#)` 的 token 块（或者 `not.toMatch(/(^|[;{ ])--(?!bot-chat-)[\w-]+\s*:/m)`）；
  - 修完重跑 `test:frozen`。

### nit（可进任务池）
- **N-1** `ui/src/__tests__/m22-decluttering.test.tsx:106`：白名单放宽到任意 `--radius-*`，“非分级圆角”检查实际上不再约束分级。建议改为显式名单：`var\(--(?:radius-(?:sm|lg|full|bubble|code)|cr-r-1)\)`。
- **N-2** `ui/src/__tests__/m12-shell-and-sidebar.test.tsx:226`：变量名 `systemCss` 读的是 tokens.css，改名为 `tokensCss`。
- **N-3** `docs/architecture/TASKS.md:26`：R1-06 验收栏仍写着“`--cr-r-` 计数=0”，实际是 4（冻结别名）。请改验收文字或登记到 DEVIATIONS，并加一道防线：arch 或 m21 断言 `--cr-r-` 只出现在 `BrandIcons.tsx` 和 `tokens.css:97`，防止有人新增 `var(--cr-r-1)`。
- **N-4** `ui/src/styles/tokens.css:2327-2328` 注释说“no stylesheet loaded in between declares any of these properties with equal or higher specificity”。“higher”多余（特异度更高的声明前后都赢），应改为“equal specificity (unlayered)”。
- **N-5** 轮次文件里约 278 条从未生效的旧 token 定义（modes/r176/r177/r178 的 `:root`、`[data-mode-stage]`）。另外 `design-system-craft.test.tsx:43,47` 断言的是这类死声明，建议并入 R1-08：删除死定义，测试改为断言生效值。
- **N-6** `ui/src/__tests__/m22-decluttering.test.tsx:153`：`.crane-empty-inline` 的规则已经整条删掉，这个 `not.toMatch` 现在必然成立。可以删掉，或改成断言类名不存在。
- **N-7**（不属于本 diff）`bot-mode`“custom inline validation”在负载下接近或超过 5 s 超时（PROGRESS 提到 run1-3），建议单独排查或提高该用例的超时，避免门禁不稳定。
- **N-8** 合并 integration（含 r1d）时，tokens.css 和 r1d 新增的两个勾号 token、r1d 的同行或合并 import 写法，要按 S-1 的规则统一处理。

## 截图结论
- 冻结资产：头像（accessories/colors/expressions/shapes）× 亮/暗 × 1x/2x，以及品牌图标 × 亮/暗 × 1x/2x，共 20 张 0 差 → **通过**（`/workspace/crane/shots/R1c/frozen`）。
- 全屏 18 场景 × 9 宽 × 亮/暗：通过，差异全部可解释（`/workspace/crane/shots/R1c/screens`、`screens-diff`、`DIFF.md`、`VQA.md`）。
- 未覆盖：StreamingMessage 表格圆角 11→12px，需要补截图或由 Visual QA 认可。

## 发布包需要排除的文件
本轮新增的仓库文件只有文档和测试，无需额外排除。`/workspace/crane/logs/R1c*`、`/workspace/crane/shots/R1c*` 都在仓库外，保持不入库、不进发布包。本文件 `docs/reviews/R1c-review.md` 按指示不提交。

---

## 修复复审（R1c-fix）

范围：`c28a01d..d88bfdc`（合并 `01f4da7`，S-2 `b937071`，S-1/N-8 `a2e74a9`，nits `cce2566`、`cdd80ed`，棘轮 `9569acc`，文档 `5da7cab`、`d88bfdc`）。只读复核；没有运行 npm 安装；测试结论取自日志并逐项核对。

### VERDICT：PASS（S-1、S-2 已关闭；`--allow-raise` 接受；剩 4 条 nit，可进任务池）

**A. 合并 `01f4da7`：OK**
- `--remerge-diff` 共 4 处冲突：METRICS、PROGRESS 两边都保留；arch-baseline 采用 r1c 的下调值；tokens.css 保留 r1c 对 R3 Materials 死块的删除，r1d 那一侧只删了一个空行。
- r1d 删掉的 `BotMotionAvatar.tsx`、`botFaceMark.ts`、`botMark3d.ts` 在 `d88bfdc` 中都不存在。全仓只在注释和测试说明里还提到这三个名字。`crane-shape-cell` 和 Materials 类都没有被带回来。
- r1d 的两个勾号 token（`--crane-swatch-check-on-light: #17181c`、`--crane-swatch-check-on-dark: #fff`）保留，已拆成每行一个（`tokens.css:20-22`）。
- PROGRESS、METRICS、ROUNDS：对 `07f4c78` 和 `c28a01d` 两侧做行级 `comm`，缺失行数都是 0。TASKS 有 7 行不同，逐行看过，都是 R1-06/07/08/09/10/34/35 的状态更新，属于有意修改。
- `git diff 07f4c78 d88bfdc -- scripts/arch-baseline.json`：maxLines 只降（modes 524→493、r176 739→726、r177 752→748、tokens 2687→2514，system.css 条目删除）；rawHex 里 system.css 条目删除；magicRadius 清空；unusedKeyframes 删了 2 个。唯一上升的是 BotRosterSidebar 1838→1846（见 C）。

**B. S-2：关闭**
- **99 条声明的账能对上：** `:root` 63 条（60 个源变量 + `--code-muted` 默认值 + `--code-muted-light/-dark`）+ `@supports` 31 条 + 分层 `--code-muted` 副本 3 条 + system.css re-point 中的 light/dark 2 条 = 99。
- **`@supports` 31 条全部核对，不只是抽查：** 脚本提取 `tokens.css:2339` 起的 `:root:not(#\#), :root:not(#\#) [data-mode-stage]` re-point 块，这 31 个属性名全部在块里，都是无条件、未分层、始终匹配根元素的声明，所以这 31 条从未生效。剩下的 6 条 `--code-fg/string/number/type/fn/keyword` 没有被 re-point，是真的在用，保留正确；m21 已断言这 6 个名字。
- **62 个源变量名在全仓逐个 grep（排除 docs/），全部核对：** 没有 `var()` 读取，也没有 JS/TS 读取。唯一命中是 `DESIGN.md:24-25` 的说明文字，里面写的值本来就和代码不一致，见 nit R-3。
- **`--code-muted` 值不变：** 在同一个选择器下仍是 `var(--cr-ink-2)`（`tokens.css:2401`）。全仓其他 CSS 都没有 `--code-muted*` 定义，读取方只有 `StreamingMessage.tsx:37,87`，所以移位不改变层叠胜负。
- **计算样式对比可信：**
  - 自定义属性的取法：遍历所有样式表的 `cssRules`，递归进 `@layer`、`@supports`、`@media`，收集两侧全部 `--*` 名字，在 html、`[data-mode-stage]`、dialog 等 5 个节点上用 `getPropertyValue` 读值。
  - 70 张截图里值差异为 0；标准属性差异除噪声外为 0。
  - 我另外对 70 份报告的 `varsOnlyBase` 取交集：正好 65 个名字，与 `expected-removed-vars.txt` 双向相等（本轮 S-2 的 62 个 + R1-06 的 `--cr-r-2/3/pill`）；s2 清单里的 62 个源变量名也与之逐一相同。对照基线是 `07f4c78`，覆盖了 R1c 的全部改动，比只对 S-2 更严格。
  - 小缺点：噪声规则把 `.crane-swatch` 上任何属性的差异都算作噪声，范围偏宽。好在本轮只动了变量，变量差异为 0 已经兜住；以后复用这个脚本时应该收窄。
- **新增 m21 断言：** system.css 不定义 token（只剩 `--bot-chat-*`）；`--code-muted` 在 re-point 块里；`@supports` 只剩 6 条。`test:frozen` 20/20 一致。
- `--accent/selection-bg/raise-*` 的 light/dark 源变量只因为 `design-system-craft` 还在断言才保留，tokens.css 注释和 TASKS R1-08 都写明了。可以接受。

**C. S-1 / N-8：关闭；`--allow-raise` 接受**
- tokens.css 中一行含两个以上自定义属性声明的行数：合并后 32 → 现在 0。m21 已加防回退断言；拆行后 postcss 声明多重集不变。`--radius-bubble` 和 `--radius-code` 各占一行，注释分开写。
- BotRosterSidebar 的 `import type` 已恢复成每行一个名字（9 行）。
- **1838→1846 的理由成立：**
  - 行数链条：r1a-pass `b82482d` 是 1845；r1d 把 `BotMotionAvatar` 的 import 合理地拆成两个 features 模块（+1），又把 import type 压成一行（−8），得到 1838；本轮恢复多行（+8）得到 1846。超出原值的 1 行来自 r1d 的正当拆分，其余 8 行就是撤销压行。
  - 替代方案只有两种：重新压行（违反 SPEC §七），或在本轮做无关的拆文件，后者已在 R1-35④ 立项。所以走“重点 5·B”的流程是正确选择。
- raised 记录格式正确：`{date:"2026-11-29", reason, items:["max-lines …: 1846 > 1838（棘轮）"]}`，与 `arch-metrics.mjs:76` 和 `arch-gate.test.ts:186-188` 的结构一致。lint 日志显示“raised 1 条”，PROGRESS 已登记并请 Reviewer 认可。**判定：接受。**

**D. N-3 及其他 nit：属实**
- **N-3：** `collect` 逐文件统计 `var(--cr-r-*)`（剔除注释）；`compare` 用模块私有常量 `LEGACY_RADIUS_ALLOW = {BrandIcons.tsx: 3}` 判定。这个名单不进基线，`--allow-raise` 也放不宽。
  - `arch-gate` 新增 1 例，覆盖 4 种情况：BrandIcons 3 处 + tokens 别名通过；新 TSX 引用失败；注释不计；CSS 引用和 BrandIcons 第 4 处都失败。测试是真的。TASKS R1-06 的验收文字已改为“`var(--cr-r-` 引用 = 4（冻结 BrandIcons 3 + 别名 1）”。
  - 局限：只统计 `var()` 引用，新增一个 `--cr-r-2: …` 定义不会被拦截（见 nit R-4）。
- N-1 已改为显式白名单 `--radius-(sm|lg|full|bubble|code)|--cr-r-1`。
- N-2 已改名。
- N-4 措辞已改为 “unlayered with equal specificity”（`tokens.css:2236`）。
- N-5 已记入 R1-08。
- N-6 改为 r178 全文不得有 dashed，r178 实际 0 处，断言有意义。
- N-7 未处理，已如实声明。

**E. 门禁（分块）：可证明全部文件都跑到了**
- test:core：4 块 × 32 = 128 个文件，等于 `ls test/*.test.ts` 的数量。各块计数 174 + 297 + 194 + 319 = **984**，pass 980，skip 4，fail 0。
- test:ui：12 份日志 Tests 合计 **576**（575 + 1 skip），文件合计 **76**。我把日志里 ✓/❯ 行的文件名去重：76 个，与 `ui-files.txt` 逐一相同。`vitest.config.ts` 的 include 范围（`src/**` 60 个 + `test/vitest` 16 个）也是 76。
- build、typecheck、lint（arch OK，依赖方向违规 6）、ui-typecheck 都是 rc=0。
- 小瑕疵：`chunks.txt` 记账混乱，有标签与日志名对不上的块（如 “chunk 4 (4 files)”），也有被细分后重跑的 8 文件块。不影响上面的结论（见 nit R-2）。

**F. 表格 11→12px 截图：差异只在四角**
- 我用 PIL 独立重算了 1280 亮和 420 暗两组：差异包围盒正好是表格外框；24px 网格单元全部落在表格四个角（上 y≈312–360，下 y≈456–504；x 在表格左右边）。代码块 0 差。
- 1280 暗多出的一个单元 (48,288) 是侧栏头像的待机帧。
- `table-radius-zoom.png` 显示圆弧整体外移约 1 像素一档，填充、边框和表头底色都不变。**可以认可，VQA 项关闭。**
- 小出入：420 暗我算出 151 px，JSON 写的是 158 px，单元位置完全相同，推测是重拍覆盖造成的。

**G–J：** 可访问性、性能都没有退化（只删了死声明）。单一来源：system.css 已不含任何 token，§五.1 中本轮范围内的部分已达成，轮次文件那部分归 R1-08。可维护性：tokens.css 降到 2514 行，没有靠压行。

### 新 nit（不阻塞，进任务池）
- **R-1** `stylediff/analyze.py` 把 `.crane-swatch` 上的一切差异都当噪声。以后复用时应只放过选中环相关的属性（outline、grid-template）。
- **R-2** `gates/chunks.txt` 的块标签和日志名不一致。以后 `chunk.sh` 应该在日志里写出本块的文件列表。
- **R-3** `DESIGN.md:24-25` 还列着已删除的 `--bg-light/-dark` 等源变量，值也早就过时，应随 R1-08 更新文档。
- **R-4** N-3 防线只统计 `var(--cr-r-*)`，可以再加一条：`--cr-r-` 的定义只允许出现在 tokens.css 那一个别名上。
