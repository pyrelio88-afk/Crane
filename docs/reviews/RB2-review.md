# RB2 Review — 原生 Bot 回合终态与群聊/网关热修

- 审查对象：分支 `rb2`，head `365c521`（已 merge integration `f020be8` = rb1-pass）；基线 `git diff f020be8...365c521`（29 文件，+1069/−53）
- 依据：HANDOFF.md 第三节硬规则、docs/SPEC.md、docs/decisions/user-decisions.md；BUG-AUDIT-LIVE.md（BL-01/02/03/05/06/08）、BUG-AUDIT-UI.md（BU-09/10/11）；ADR-0010；PROGRESS「RB2」节、TASKS RB2-G1..G6；门禁日志 `/workspace/crane/logs/RB2/`
- Reviewer：全新上下文，只读（只写本文件）。日期 2026-12-02

## 结论：**PASS-WITH-NITS**

无 must-fix。9 项审计条目都修在根因上，每项有新增回归测试，修前失败证据我已独立复现（见「验证」）。硬规则无违反。有 4 条 should-fix（1 条行为风险、1 条升级路径、1 条 BL-06 覆盖不全、1 条测试强度），可在合并前修，也可登记为缺口后合并（由编排方定；S-1、S-3 建议修）。

## 验证（Reviewer 自跑，单文件、前台 <110 s，临时 worktree 已删除）

| 项 | 结果 |
| --- | --- |
| 新测试在 **f020be8**（integration，未含 RB2）上跑：`rb2-gateway-contract` | 7/7 fail ✔ |
| 同上 `rb2-bot-turn-state` | 10/11 fail；唯一通过的是「scoped session clear」（对照例，见 S-4）✔ |
| 同上 `rb2-rooms` | 4/4 fail ✔ |
| rb2 head 上三个 core 文件 | 22/22 pass |
| rb2 head 上 ui `rb2-bot-room-state.test.tsx` | 4/4 pass（11.7 s） |
| 探针 A（临时测试，已删）：子会话 `sessionId=sub1` 清空后再问，上游 user 只有新消息 | pass：子会话的上下文确实被清，行为正确（但仓库测试没断言这一点，见 S-4） |
| 探针 G（临时测试，已删）：升级前就已成功、转写行 id 为随机 UUID 的投递记录停在 accepted，重新核对 | 结果为 `failed_not_accepted`，见 S-2 |

`/tmp/rb2rev-base` worktree 已 `git worktree remove --force` 并 prune；探针文件未留在仓库里。

## 逐项：根因与测试

| 条目 | 审计根因 | 修法（核对后） | 是否修在根因上 | 测试 |
| --- | --- | --- | --- | --- |
| BL-01 | user 行在调用模型前写进会话日志，停止/失败后孤立重放（engine bot-api 与订阅 CLI 两条分支、群聊） | `settle()` 在回合结束写 `done{cancelled\|error, contextDropFrom}`，`SessionLog.entries()` 跳过该区间（session.ts:366-369、429-436）；崩溃回合由 `closeOpenBotTurn` 收尾；两条分支都接了（engine.ts:2100-2101、2196-2197） | 是。Code 会话不写该字段，行为不变；`recover()` 只扫 Code 角色，不会和 Bot 日志冲突（已核对 engine.ts:3199-3240） | BL-01 ×3 + 群聊 1 例，修前全部失败 |
| BU-09 | 停止/500 后卡在 uncertain；原生 Bot 核对恒 uncertain；部分回复不入库 | 停止：转写写 user 和部分回复（`status:"cancelled"`），投递记录 `done+cancelled`；bot-api 失败标 `notAccepted`，结果为 `failed_not_accepted`；转写行 id = requestId，重试幂等（appendMessages 按 id 去重，bots.ts:825-840）；原生 bot-api 按本地转写核对（server.ts:2904-2912） | 是。另见 S-1（agent 模式重试）与 S-2（旧记录） | BU-09 ×4 core + ×2 ui |
| BL-02 | 清空只清转写，会话日志保留 | 运行中返回 409；否则 `resetBotContext` 追加 `compaction{reset}`，`modelMessages` 遇到 reset 不加摘要头（context.ts:337）；`compact()` 的 older 从 `view()`（keepFrom 之后）取，清空前的内容不会再被摘要回来（已核对 context.ts:480-503） | 是 | BL-02 ×2（第 2 例强度见 S-4） |
| BL-03 | Bot 池没有 onAttempt / beforeRequest | 账本记 `bot-<id>`，带单价；`budget` 为可选字段，经 `update()` 写入并校验 | 是（订阅 CLI 分支 → RB2-G4，已登记） | BL-03 ×2 |
| BL-05 | `message_start` 没有 usage，`message_delta` 只有 output | 补 `usage/stop_reason/stop_sequence`；delta 带 input/output/cache；`anthropicUsage` 减去 cache 的口径与 providers 一致（anthropic.ts:74 的 input 包含 cache，openai 的 prompt_tokens 也包含） | 是 | BL-05 ×2（含 SDK 累积逻辑） |
| BL-06 | ModelRequest 只有 temperature/maxTokens | 新增可选 `stop/topP/toolChoice`，两种协议互转；做不到的回 501 | openai/anthropic 两个 provider 修了；**Responses provider 与插件 translateAndFetch 路径仍静默丢弃**，见 S-3 | BL-06 ×5 |
| BL-08 | 群聊 Bot 分支 `events: []` | `turnOpts.emit` 收集 assistant 事件（含 usage）交给 `speak()` | 是 | BL-08 1 例（tokens=1400，tokenCap 停下） |
| BU-10 | create 不写 mode；三处 UI 各自取值 | create 写 `mode:"auto"`；UI 三处都改用 `roomMode()`（旧数据读作 auto，与服务端 `mode !== "manual"` 一致） | 是 | core 1 + ui 2 |
| BU-11 | 内层 break 后不设 stop | 内层 break 之后，`queue` 里还有被点名的成员时写停止行，列出未发言成员 | 是 | BU-11 1 例 |

## 合并冲突处理

- `scripts/arch-baseline.json`：`raised` 共 22 条，两侧都保留，顺序为 RB1 S-1 → RB2 热修 → RB2 merge 重记。我核对了实际行数与基线：bots 1127（f020be8 1108 + RB2 +19）、engine 3289（+38）、gateway/server 1115（+26）、rooms 844（+8）、server 3263（+20）、session 454（+14）、BotStage 1245、BotWorkbench 1553、RoomStage 805，与 `wc -l` 完全一致，`git diff --numstat` 也吻合。理由都成立：新逻辑已下沉到 `bot-turn.ts`、`providers/request-params.ts`、`room-mode.ts`，余下是调用点和可选字段。没有压行，没有合并 import（gateway/server.ts:16 是在同一模块的原 import 里追加 `type ModelRequest`，不是把两行并成一行）。合并重记一条写明「同一批行，不要重复计数」，**认可**。
- `bots.ts` 的 budget：写入在 `update()` 第 721 行，RB1 S-1 的 `assertStoreWritable` 在第 698 行，**在其之后** ✔。`appendMessages` 的 `status` 透传仍走 RB1 已加检查的 lastActivity 路径（bots.ts:860/883）✔。
- `rooms.ts`：自动合并无误。RB1 S-2 的 `writeJsonAtomic` 与 RB2 的 create/run/speak 三处互不重叠；import 分组遗留仍记在 RB1-G6 ✔。

## 硬规则

| 规则 | 结论 |
| --- | --- |
| 1 冻结资产 | diff 未触及 `ui/src/avatar/**`、CraneBotAvatar、`assets/brand-icons/**`、brand-resolver、VendorBrandIcon；test:frozen 20/20 零差（frozen-dpr1/2.log）✔ |
| 2 图标只经 Icons.tsx | 无新图标、无 SVG ✔ |
| 3 UA / 请求头 | 未改 UA 与请求头；新增字段只写进请求体 ✔ |
| 4 数据格式只增可选字段 | `done.contextDropFrom`、`compaction.reset`、`BotRecord.budget`、转写行 `status`、投递 `cancelled`、`ModelRequest.stop/topP/toolChoice`，全部可选；`RoomMeta.mode` 原本就存在；转写 id 类型本来就是 `number\|string`；旧日志可读（旧版本读到新日志时退化为修前行为，ADR 已写明）✔ |
| 5 凭证 | 测试只用合成 Key（`rb2-fixture-key`、`sk-synthetic-not-real`）；diff 中没有 GLM 格式（`[0-9a-f]{32}\.[A-Za-z0-9]{16}`）、`sk-…`、Bearer 字面量 ✔ |
| 7 不压行 / 测试只增 / 不弱化 | `test/`、`ui/src/__tests__/` 只新增 4 个 rb2-* 文件，没有改旧测试，没有改超时；core 1140→1162，ui 680→684 ✔ |

## 安全（Key 泄露）

- bot 聊天失败：`errMsg = redactText(...)` 之后才进投递记录和 SSE（server.ts:3096）；群聊失败用 `redactLogText`（rooms.ts:605）；`botNotCommitted` 只往 error 上加 `notAccepted`，不改 message。
- 网关 501 文案是固定字符串，不回显请求体。账本只记 usage 和单价。停止时的 `partial` 是模型输出，与正常回复同等对待。
- 结论：没有发现新的 Key 泄露面 ✔。

## 问题清单

### must-fix
无。

### should-fix

- **S-1 agent 模式失败也标 `notAccepted`，「重试发送」会把已执行过的工具步骤再跑一遍** — `src/engine.ts:2038`（`throw owned ? botNotCommitted(error) : error`）。`owned` 只看是不是 bot-api，不看本回合有没有跑过工具。比如 agent 模式 Bot 在第 2 步遇到上游 500，第 1 步的 `write_file`/`bash` 已经执行了，现在会被判成 `failed_not_accepted` 并给出「重试发送」（修前是 uncertain，没有重试入口）。write/exec 是 `ask`，重试时会再次请求批准，所以风险有缓冲，但这不符合 SPEC §9「幂等重试」。
  修法：只在本回合没有落盘 `tool_result` / `tool_call` 时才标 `notAccepted`。例如 `settle` 里用 `log.currentTurn().some(e => e.type === "tool_result")` 判断，有就抛原错误（保持 uncertain，或者只给「放回输入框」）。补一例：agent 模式「工具一步后 500」→ `deliveryStatus` 不是 `failed_not_accepted`。

- **S-2 升级前就在途的投递记录会被核对成 `failed_not_accepted`，用户可能重复发送** — `src/server.ts:2904-2912`。按 id 精确匹配（`row.id === requestId`）只对 RB2 之后写的行成立。升级前已成功、但投递记录停在 accepted/uncertain 的回合，转写行 id 是随机 UUID，现在一律判为「回合没有完成，可以重试」（探针 G 已复现），点重试就会把同一消息再发给上游并计费一次。
  修法：精确 id 匹配不到时，先退回原有的 `matchPostBaselineReply(rec)`（记录带 baseline 字段），匹配到就判 done；只有记录是 RB2 之后创建的（例如在 `start()` 时写一个可选标记），或 baseline 也匹配不到时，才判 `failed_not_accepted`。补一例「旧 id 已成功 → done」。

- **S-3 BL-06 覆盖不全：`openai-responses` provider 和插件 translateAndFetch 路径仍静默丢弃参数** — `src/providers/responses.ts:63` 附近只写 `temperature`；`src/gateway/server.ts:525-528`（`translateAndFetch` 的请求对象）没有带 `opts.params`。网关选到 Responses 协议账号或无账号插件时，`stop/top_p/tool_choice` 照样被吞掉，与本轮「做不到的回 501 而非丢弃」的原则矛盾。
  修法：Responses provider 写 `top_p` 和 `tool_choice`（`{type:"function", name}` 形状，`required`/`none`/`auto` 原样）；Responses API 没有 `stop`，所以 `req.stop?.length` 时抛 `HttpError(501)`，或在 `runCompletion` 里遇到这类候选时 501。插件路径把 `...opts.params` 带进请求，插件不支持时在网关层 501。补两例契约测试。不在本轮修的话，在 TASKS 登记 RB2-G7。

- **S-4 「scoped session clear」测试没有断言子会话被清** — `test/rb2-bot-turn-state.test.ts:206-215`。这例只断言主会话保留上下文，修前也能通过（prefix-fail 里唯一的 ok）。所以「带 sessionId 只清该会话」这一半没有回归保护。行为本身正确（探针 A 通过）。
  修法：在同一例末尾追加：向 `sessionId: "sub1"` 再发一条，断言 `userTexts(...)` 等于 `["<新消息>"]`。只加断言、不改原断言，测试数不变。

### nit

- **N-1** `src/room-talk.ts:97`：停止行写「（1 条）」，工作台写「每轮最多回复 1 次」，量词不一致。建议改成「次」。
- **N-2** `src/gateway/server.ts:973`（流式）及非流式 stop_reason：上游因 stop sequence 停下时，Anthropic 协议应返回 `stop_reason: "stop_sequence"` 加命中的 `stop_sequence`，现在固定 `end_turn` + `null`。BL-06 已透传 stop_sequences，建议 ModelReply 带上命中的序列（拿得到时）后映射过来；拿不到就保持现状并在 ADR 记一句。
- **N-3** `src/providers/request-params.ts:56-66`：Anthropic `tool_choice.disable_parallel_tool_use` 和 OpenAI `parallel_tool_calls` 仍静默丢弃。建议互转（`parallel_tool_calls:false` ↔ `disable_parallel_tool_use:true`）或回 501。
- **N-4** `src/server.ts:2851-2852`：先 `clearMessages` 再 `clearBotContext`，后者没有 try。会话日志损坏时（SessionLog 抛错）会出现转写已清、上下文未清、返回 500。建议先清上下文再清转写，或 catch 后返回明确的 409/500 文案。
- **N-5** `src/bots.ts:721`：`validateBotBudget` 抛 400 时，同一次 `update()` 里前面的字段已经改了内存（与 computeHost/runtimeBinding 的既有写法相同）。建议把校验提到 `assertStoreWritable` 之后、第一处赋值之前。
- **N-6** `src/context.ts:502`：上一次压缩是 reset 时，摘要提示仍会拼出「Summary of the conversation before this part:」加一个空摘要。建议 `prev && !prev.reset` 时才加。
- **N-7** `docs/architecture/MAP.md` 的 bot-delivery.ts 行数仍是 258（现在 264），ADR-0010 状态仍是 `proposed`。合并时由编排方改为 accepted 并刷新行数。
- **N-8**（Visual 证据）`/workspace/crane/shots/RB2/after/bu10-room-mode--*`：工作台打开时顶栏状态文字被挤出可见区，BU-10 的顶栏一致性只能靠运行日志的 innerText 和 ui 测试证明。建议补一张关闭工作台的顶栏截图。

## Visual QA（BU-09 / BU-10 / BU-11）：**PASS-WITH-NITS**

依据：读 `ui/src/modes/bot/{BotStage,BotWorkbench,RoomStage}.tsx` 与 `room-mode.ts` 的 diff，并逐张看了 `/workspace/crane/shots/RB2/{base,after}/`（1440×900，light/dark）。未另拍截图，Builder 的 base/after 已覆盖四个场景。

- **bu09-stop**：修后保留用户消息和已流出的 `[S1-0]…[S1-6]`，气泡内多一行「已停止」（`text-xs text-[var(--fg-2)]`，走 token，与「正在回复」同一个样式），不再出现「送达状态待确认」。没有输出时文案是「已停止 · 未产生回复」✔。
- **bu09-fail**：修后显示「发送失败 · … · 重试发送 · 放回输入框 · 移除」，可以重试 ✔。失败行是上游英文原文，宽度撑满后换行；底部错误横幅为空。两者修前就存在，属 BU-07/BU-08，已登记 RB2-G6，本轮不扣分。
- **bu10-room-mode**：工作台「调度方式」选中「自动接力」，与新写入的 `mode:"auto"` 一致；三处 UI 只读 `roomMode()` ✔（顶栏证据见 N-8）。
- **bu11-replies**（light/dark）：系统停止行「已到每轮回复上限（1 条），未发言：贝塔评审员、伽马记录员。」，用的是既有的居中弱化样式，深浅色都清楚可读 ✔（量词见 N-1）。
- 没有新增颜色字面量、圆角、图标或动效；冻结资产零差。

## 给编排方

- 可以按 PASS-WITH-NITS 进入 Verifier。S-1、S-3 建议本轮修（各附一例测试），S-2、S-4 改动很小，也建议一并处理；不修的登记到 TASKS（RB2-G7 起）。
- 本审查没有创建任何定时任务，也没有改仓库里其他文件。

---

## 快审（修复提交 `b4c04b4`..`288c35e`，含 arch `7e61559`）：**PASS-WITH-NITS**

Reviewer：全新上下文、只读（只改本文件）。审读 `git diff 2ebb6c9..288c35e`（20 文件，+359/−28），对照修前证据 `/workspace/crane/logs/RB2/fix/*-before.log`。

### 验证

- 单文件重跑（HEAD `288c35e`）：`rb2-bot-turn-state` 19/19、`rb2-gateway-contract` 11/11、`rb2-rooms` 5/5，各 < 3 s。
- 修前独立复现：把 `2ebb6c9` 的 `src/` 导出到临时目录，配上新测试文件跑：S-1×3、S-2、N-4、N-5、N-6、S-3×3、N-2 都失败；S-1「工具之前失败仍可重试」在修前也通过，这是预期，它守的是不回归。S-4 只加了断言，在 `2ebb6c9` 上通过是预期的；修前证据是在 `f020be8`（不含 BL-02）上跑出来的失败，说法成立。N-1 修前失败见 `N-1-before.log`。临时目录已删。
- 测试只增：`test/` 的 diff 只删了 1 行（合并 import），没有删任何断言或测试。`test(`/`it(` 计数 1129→1142（+13），与 PROGRESS 写的 core 1162→1175 一致。没有改超时。
- 没有发现 Key 泄露：fixture 用的是合成 Key（`sk-rb2fixture…`、`rb2-fixture-key`、`sk-synthetic-not-real`）。新增行都不超过 180 列，没有压行，没有合并 import。

### 逐条

| 条目 | 结论 | 说明 |
|---|---|---|
| S-1 | **部分修好** | `botTurnRanTools` + `engine.ts:2038`：工具跑过之后，错误不再标 `notAccepted`；`server.ts:2917` 把 owned 的 uncertain 保持在 uncertain。500 这条路径修好了。**还剩一条路**，见下面 S-1′。 |
| S-2 | 修好 | `server.ts:2915`：requestId 精确匹配不到时，退回 `matchPostBaselineReply`；cancelled 只取精确匹配到的行，对旧数据是对的。副作用可接受：同一段 prompt 后来换新 requestId 发送成功时，旧的孤儿记录会被判成 done，结果是少一次重发，不会多发。 |
| S-3 | 按评审范围修好 | Responses 写 `top_p`/`tool_choice`；带 stop 时回 501。`paramCarriers` 在 `runCompletion` 里过滤，被过滤的候选不发上游、不记惩罚；无账号插件带上了 `...opts.params`。同类残留见 N-10。 |
| S-4 | 修好 | 原例末尾加了子会话断言，原断言没动。 |
| N-1 | 修好 | 量词改成「次」。 |
| N-2 | 修好，**合规** | `ModelReply.stopSequence?` 是新增的**可选**字段（`types.ts:306`），只在内存里的回复对象上，不落盘，不改旧格式，符合硬规则 4。非流式响应现在总会带 `stop_sequence: null`，与 Anthropic 协议一致。插件里 Anthropic 线路的解析（`plugins/worker-runner.ts:200`）没取序列，那条线路仍报 end_turn，算小残留，可并进 RB2-G9。 |
| N-4 | 修好，**顺序安全** | 见下面「N-4 顺序」。 |
| N-5 | 修好 | budget 校验已经提到第一处赋值之前。 |
| N-6 | 修好 | `prev && !prev.reset`。 |
| N-7 | 修好 | MAP 里 bot-delivery 264、bot-turn 76 与实测一致；ADR-0010 已改为 accepted。 |
| N-3 / N-8 | 已登记 | 分别登记为 RB2-G7 / RB2-G8，可以接受。 |

### 专项核查

**S-1：uncertain 不翻成可重试，会不会让正常失败永远卡在 uncertain？** 不会。
- 没跑过工具的失败仍然带 `notAccepted`，直接进入 `failed_not_accepted`（测试「fails before any tool result is still retryable」守着这一条）。
- 崩溃后残留的 `sending`/`accepted` 记录不是 uncertain，重新核对后仍按「孤儿」处理，可以重试。
- 只有「跑过工具后失败」和「升级前就留下的 uncertain、而基线匹配又没命中」这两类会一直停在 uncertain。这是有意的保守做法。UI 上 uncertain 始终有「移除」（`ui/src/modes/bot/BotStage.tsx:1138-1145`），用户可以移除后重新发送（新的 requestId），不会被卡死。
- 小建议（N-11）：uncertain 只有「重新核对」和「移除」两个按钮，对 owned Bot 来说，「重新核对」恒定是空操作。可以考虑给 uncertain 也加「放回输入框」，不阻塞合并。

**S-1′（should-fix，建议合并前修）：工具之后遇到 400/429/503 或连不上，仍判 `failed_not_accepted`，重试会重放工具。**
- 位置：`src/server.ts:3045-3053`（`definitelyNotAccepted`）配合 `src/engine.ts:2038`。
- 原因：agent 第一步只有 tool_call、没有文本 delta，所以 `wasAccepted` 仍是 false。错误没有 `notAccepted`，但状态码 429/503/400 在白名单里，于是直接被判成不可能已接收。
- 探针：仿照「S-1 HTTP」那一例，只把第二步的上游状态换掉。`{tools:[list_dir]}` 之后接 429，结果是 `deliveryStatus:"failed_not_accepted"`（"all accounts failed … openai 429"）；503 和 400 的结果相同。现有测试只用了 500，500 不在白名单里，所以没测出来。
- 429/503 恰恰是最常见的瞬时失败。
- 修法（一行）：`engine.ts:2038` 跑过工具时给错误打上 `accepted: true`（`definitelyNotAccepted` 会先判 `err?.accepted === true`）。补一例 429 测试。不修的话，登记 RB2-G10，并把 PROGRESS/TASKS 里「S-1 已修」改成「部分」。

**S-3：`paramCarriers` 跳过候选 / 回 501 会不会误伤不带这些参数的正常请求？** 不会。
- `unsupportedParamFor` 只在 `provider === "openai-responses"` **且** `stop` 非空时才命中。`params` 缺省时是 `{}`，此时 `filter` 原样返回全部候选，501 只在「有候选但全部带不了」时才抛。
- `openai-responses` 是 `providers/index.ts:18` 里唯一映射到 ResponsesProvider 的 provider。
- `stop`/`topP`/`toolChoice` 在 src 里只由网关写入（grep 确认），engine 和 Code 角色调 Responses 时不会触发 `writeResponsesParams` 的 501。
- 合约测试也验证了：被 501 拒掉之后，同一个 Responses 账号紧接着的正常请求是 200。

**N-4：先清上下文、再清转写，顺序安全吗？** 安全，而且比原来的顺序好。
- `resetBotContext` 是只追加的 compaction(reset) 标记，重复执行是幂等的。
- 如果 `clearMessages` 在上下文清掉之后抛错（`writeJsonAtomic` 写失败，或 RB1 的 `assertStoreWritable`），状态是「模型已忘、转写还在」。用户再点一次清空就能收敛，不会泄露隐私。
- 反过来的顺序（原来的写法）会留下「转写清了、模型还记得」，这正是隐私上需要避免的方向。
- 只有一个文案小问题：这种情况下外层返回的 500 不说明「上下文已清」，不阻塞。

### arch 上调：**认可**（三项都认可）

| 文件 | 基线 → 实测 | 核对 |
|---|---|---|
| `src/server.ts` | 3263 → 3272 | diff +11/−2，净 +9：S-2/S-1 共 4 行，N-4 的 try/catch 5 行，都是逻辑和注释。 |
| `src/gateway/server.ts` | 1115 → 1121 | 净 +6：插件请求实参拆成多行并带上 params（+4），`paramCarriers` 调用点（+2）。过滤、501 和 `anthropicStop` 已经下沉到 `providers/request-params.ts`（107 行），已经尽量减少主文件的增量。 |
| `src/bots.ts` | 1127 → 1129 | +2：N-5 的预校验。 |

- `wc -l` 实测与基线一致，没有压行。
- 理由用 `--allow-raise --reason` 写入，逐文件写清楚，并对应到 R8-03 / R8-12。
- 这几处在 R8-03 / R8-12 降回，那一轮负责落实。

### 问题清单

- **S-1′（should）**：`src/engine.ts:2038`、`src/server.ts:3045-3053`。工具之后遇到 400/429/503/连不上，判 `failed_not_accepted`，重试会重放工具。修法和测试建议见上文。
- **N-9**：`src/plugins/worker-runner.ts:200`。插件 Anthropic 线路没有取 `stop_sequence`，N-2 在插件线路上不生效。建议并进 RB2-G9。
- **N-10**：`src/plugins/host-worker.ts:325-334`（`completeAccount`）。**有 Vault 账号**的插件调 `translateAndFetch` 时只传 temperature/maxTokens，stop/topP/toolChoice 仍被静默丢掉。RB2-G9 里写的「自带 translateAndFetch 的插件已能收到」只对无账号路径成立，建议 G9 扩成这两条路径一起修。
- **N-11**：`ui/src/modes/bot/BotStage.tsx:1106-1146`。owned Bot 的 uncertain 只能「重新核对（空操作）/ 移除」，建议加「放回输入框」。

### 给编排方

- 可以进 Verifier。S-1′ 是一行修复加一例测试，**建议合并前修**（这里重放的是工具副作用，与 S-1 原本要防的是同一件事）；如果不修，按上文登记 RB2-G10，并更正 PROGRESS/TASKS 里的 S-1 状态。
- N-9、N-10 并进 RB2-G9。
- 本快审没有创建定时任务，只改了本文件。
