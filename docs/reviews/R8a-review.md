# R8a 独立复审（Reviewer）

- 范围：`git diff feddd64..d5113c9`（integration → r8a head），77 个文件，+1565/−273。提交：`f2181de` R8-10 WIP（HTTP 契约 55 例）、`47b8b7a` 合入 integration、`e993784` R8-10 SSE/网关、`d2caefa` R8-01、`5a864d5` R8-06、`be53c01` R8-13、`6e5e0af` R8-02、`91d8ee8` 文档、`64a860b` R8-02 补、`d5113c9` 文档。
- 依据：HANDOFF.md 第三节硬规则（`/workspace/crane/handoff/Crane-handoff-20261130/HANDOFF.md`）；`docs/adr/0008-server-boundary-leaf-types-layers.md`；MAP §2.1/§2.4、TASKS R8-01/02/06/06b/10/13/15、DUPLICATES D-27/D-33、METRICS R8a 行与脚注 ⁶、PROGRESS「R8a」、PENDING P-07；门禁 `/workspace/crane/logs/R8a/summary.txt` 及其 `core-chunk-*.log`、`lint.log`、`frozen.log`。
- 只读：只用 `git show/diff/grep` 和读取 worktree（已在 `d5113c9`，`git status` 干净）；没有 checkout，没有安装依赖，没有起服务，没有读账号数据。本文件不提交。
- 前一位复审者已核实、本报告直接采信的部分：R8-13 UA（只改值为 `Crane/0.10.1`，`security/net.ts` 调用方头优先，无伪装，clientInfo 版本值未变）；R8-01（无 re-export 残留，`safePath` 函数体逐字相同、穿越防护在、调用次数不变）；R8-02 机制（ratchet 只减不增，arch-gate 夹具 8→9 更严）；4 条新 raised 都不是压行。

## VERDICT：PASS-WITH-NITS

没有硬规则 VIOLATION，没有 blocker，也没有 should-fix。R8-06 是逐字节搬家；R8-10 两个契约测试的断言是真的，不靠 sleep，只连 127.0.0.1；R8-02 登记的 22 条全部是 `feddd64` 上已经存在的 import；测试数 1020→1105（+85）对得上。下面 10 条 nit 可以进任务池，或在合并前顺手修。

## 我自己做的核实

1. **R8-06：`src/fs/atomic.ts` 和 `feddd64:src/auth.ts:29-33` 逐项等价。**
   - 函数签名一样：`writeJsonAtomic(path, data, mode = 0o600)`。
   - 临时文件名一样：`` `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp` ``，同目录。
   - 写入一样：`writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode })`，两空格缩进加尾换行，mode 默认 0o600。
   - rename 一样：`renameSync(tmp, path)`。
   - fsync：旧实现**没有** fsync，新实现也没有，等价。ADR 第 3 条“行为逐字节不变”成立。R8-06b 验收里写的“fsync 逐一保持”是针对另外 9 处手写实现的，跟本函数无关。
   - `5a864d5` 在 src 里除了 auth.ts 删函数和删 `renameSync/writeFileSync` 两个 import、新增 atomic.ts、server.ts 拆一行之外，其它 diff 行都只是改 import 路径，没有夹带改动。
   - 调用方：`src/` 里 35 个文件用到它（34 个调用方加 `auth.ts` 自己），全部从 `fs/atomic.ts` 引入；`git grep` 找不到任何从 `auth.ts` 引入它的地方。`auth.ts` 现在只被 `cli.ts` 和 `server.ts` 引入（都是 `DeviceStore`），符合 TASKS R8-06 的验收“入度 35→设备相关”。
   - `test/r8-06-atomic-write.test.ts` 4 例：格式和尾换行精确比对、不留 `.tmp`、默认 0o600 与显式 mode、序列化失败时目标不变、源码只有一处定义且没有从 auth 引入。都是真断言（N-4 说的是一例的标题写过头了）。
2. **R8-10：两个契约测试。**
   - **断言是真的。** `r8-10-api-contract`：31 个对象路由加 10 个数组路由，逐一断言 200、`application/json; charset=utf-8`、`no-store`、`nosniff` 和必需键。另外 15 个独立用例覆盖 401（带 `WWW-Authenticate`）、403（Origin 和 Sec-Fetch-Site）、404、400、409（带 `current`）、ticket 和未鉴权面，合计 55 例。SSE/网关测试共 13 例：
     - 原始帧解析器遇到非 `id:`/`data:`/注释的行直接 `assert.fail`；
     - 断言 `/api/events` 首帧 `ready` 没有 `id:` 行；
     - 断言一次性 ticket 第二次用会返回 401；
     - 断言会话流里持久化事件的 `id:` 行等于事件 id，并且递增，delta 不带 id，最后一条是 `done`；
     - 断言网关的 models、chat 非流式和流式（只有一个 completion id，最后是 `[DONE]`）以及错误体。
   - **不靠 sleep。** 两个文件里唯一的 `setTimeout` 是 `readFrames` 的 15 s 兜底取消，不是等待。`settings_updated` 那个用例等的是 `ready` 帧，我核对了 `src/server.ts:509-510`：服务端先 `eventBus.add(res)`，再写 `ready`，所以 ADR 和注释说的顺序保证成立。
   - **只连 127.0.0.1。**
     - 两个 `startServer` 都传了 `host: "127.0.0.1"`；
     - 网关 `srv.listen(port, "127.0.0.1")`（`src/gateway/server.ts:1071`）；
     - `fakeModel` 监听在 `127.0.0.1`（`test/helpers.ts:134`）；
     - HTTP 契约测试的账号指向 `127.0.0.1:9`；
     - `http://evil.example` 只出现在 Origin 头里，不会去连接；
     - `test/helpers.ts:7` 全局把 `CRANE_USER_HOME` 设为临时目录，读不到真实 home 的账号。
   - **网关转发不带 UA，有断言。** `r8-10-sse-gateway-contract.test.ts:289-297` 对每个上游请求断言 path、`user-agent` 不含 `Crane/`、`authorization` 不是网关令牌而是号池 key。（这例依赖前面用例先打上游，见 N-2。）
   - 两组 `before/after` 都收进了 `describe`。门禁里单跑连续 3 次都是 13/13。
3. **R8-02：分层规则是否合理。**
   - `scripts/arch/layers.cjs` 的 L0–L4 成员和 MAP §2.1 一一对应。新补归层的文件我逐个看了它们的 import，都合理：
     - `filing.ts` 零依赖，放 L0；
     - `pool-guard`、`pool-marks` 只依赖 L0，放 L1；
     - `pool-plugin-test` 依赖 `plugins/host-worker`，放 L2；
     - `magpie-usage` 依赖 L0/L1，放 L3 是保守放法；
     - `fs/*` 和 `version.ts` 只依赖 `node:*`，放 L0。
   - `.dependency-cruiser.cjs` 为 L0–L3 各生成一条 no-upward 规则，目标正好是更高的各层。另外有 `src-types-leaf-only`、`src-layer-unassigned` 和 `-target` 两条未归层规则。
   - `tsPreCompilationDeps: true`，所以 type-only 和内联 `import()` 的边也算在内，MAP 里的说法属实。
   - `scripts/arch/ratchet.mjs:97-99` 按集合比较依赖违规：名单以外的新违规会报错。
   - `test/r8-02-layers.test.ts` 3 例：每个文件恰好归一层、规则的 from/to 字符串和层定义一致、MAP §2.1 列全了具名文件。合理。
   - **22 条登记逐条核对。** 我对每一对 from→to 在 `feddd64` 和 `d5113c9` 上都 `git show` 了源码里对应的 import 行，22 条在 `feddd64` 上**全部已经存在**，而且 import 内容逐字相同。本轮没有新增任何向上依赖：

     | # | 违规 | `feddd64` 上已有的 import |
     | --- | --- | --- |
     | 1 | bot-compute → providers/presets | `import { PRESETS }` |
     | 2 | bot-compute → runtimes/catalog | `agentDef, resolveAntigravityBinary` |
     | 3 | bot-compute → runtimes/external | `runOnce, startLogin, whichSync` |
     | 4 | bot-compute → tools/index | `bash as localBashTool, toolsFor` |
     | 5 | home-init → accounts | `keyFingerprint` |
     | 6 | home-init → providers/presets | `getPreset` |
     | 7 | profiles → providers/presets | `isMagpieLoopbackGateway, PRESETS` |
     | 8 | profiles → runtimes/catalog | `resolveAntigravityBinary` |
     | 9 | provider-instances → runtimes/catalog | 多行 import |
     | 10 | role → accounts | `AccountPool` |
     | 11 | role → providers/presets | `applyPreset` |
     | 12 | role → routing | `validateRouting, isGroupRef, groupIdOf` |
     | 13 | role → runtimes/catalog | `resolveProfileDir, validateExternalRuntime, agentDef` |
     | 14 | role → tools/index | `BUILTIN_TOOLS` |
     | 15 | session → routing | 内联 `import("./routing.ts").RouteTrace` |
     | 16 | usage → accounts | `import type { AttemptRecord }` |
     | 17 | vault → accounts | `keyFingerprint` |
     | 18 | vault → providers/presets | `getPreset, PRESETS` |
     | 19 | vault → routing | 多行 import |
     | 20 | vault → vision | `mergeVisionFlags, visionGuess` |
     | 21 | engine → gateway/scheduler | `GatewayScheduler` |
     | 22 | engine → gateway/server | `GatewayServer` |

     TASKS R8-15 已经按“下沉到 L0/L1”和“由上层注入”两类登记了清理计划，同意。
4. **测试数 1020 → 1105（+85）。**
   - 新增用例按源码静态数：r8-02 有 3 例，r8-06 有 4 例，r8-13 有 10 例，r8-10-sse 有 13 例，r8-10-api 写了 17 个 `test(`。r8-10-api 里有 2 个循环，展开后是 31 个对象路由、10 个数组路由，加上 15 个独立用例，共 55 例。
   - 合计 3+4+10+13+55 = **85**。
   - 全仓 `test(` 静态计数从 1026 增到 1073，+47 正好等于新文件的静态数。改过的 4 个旧测试文件（arch-gate 15、crane 10、permissions 12、workspace-boundary 6）每个文件的用例数前后都一样，没有删除任何测试文件。
   - 我把 14 个 `core-chunk-*.log` 的汇总行加起来：tests 1105、pass 1101、fail 0、skipped 4、cancelled 0，和 summary 一致。
   - 两处改期望（arch-gate 8→9 条、“真实代码 0 违规”改成“= 登记名单”）都更严或强度相当，没有削弱。
5. **raised（本轮新增 4 条，基线累计 16 条）。** 我用 `wc -l` 对照了 `feddd64`、`47b8b7a`、`d5113c9` 三个版本：
   - accounts 832→833，engine 3249→3251，server 3227→3228，installer 881→882，registry 912→913，provider-instances 936→937，external 884→885。都是各自多出一行独立的 `import type`/`import`，没有合并 import，也没有压行。
   - mcp 703→685、zotero 1086→1085，相对 `feddd64` 是净减。它们出现在 raised 里，是因为 R8-01 中途已经把基线降到 684/1084，R8-13 再各 +1。这样记账是对的。
6. **ui/ 和冻结资产零 diff。** `git diff --name-only` 只涉及 `src/ test/ docs/ scripts/ .dependency-cruiser.cjs`。`test:frozen` 20/20 一致，test:ui 680 = 679 + 1 skip，和合入 integration 后一致。本轮没有 UI 改动，所以不需要 Visual QA。
7. **桌面包能读到版本号。** `desktop/build.mjs:17` 的 COPY 列表里有 `"src"` 和 `"package.json"`，`src/version.ts` 用 `new URL("../package.json", import.meta.url)` 能找到它。

## 硬规则逐条（A）

| 规则（HANDOFF 三） | 结论 | 证据 |
| --- | --- | --- |
| 1 冻结资产像素不变 | OK | diff 没碰 `ui/`、`assets/brand-icons/**`、avatar；`frozen.log` 20 张 0 张不一致 |
| 2 图标只用 reicon | OK（不适用） | 没有 UI 改动 |
| 3 不依赖 Magpie；不做 UA 伪装、不改写请求头；只走系统浏览器登录 | OK | UA 只有 `Crane/<package 版本>`（`src/version.ts`），`roles.ts` 保留 ` (research check)` 后缀；`security/net.ts` 调用方的头优先（前一位已核实，r8-13 测试 `:130` 有断言）；网关转发不加 UA，不泄漏网关令牌（`r8-10-sse…:289-297`）；没有新增 Magpie 依赖 |
| 4 数据格式只增可选字段；id、环境变量、存储键不改 | OK | 只搬类型，不改字段；`writeJsonAtomic` 落盘格式逐字节不变；没有改环境变量名或 `~/.crane` 路径 |
| 5 私密账号目录不进仓库、日志、报告 | OK | 新增文件只有源码、测试、文档；测试里的 key 都是合成值（`sk-contract-*`、`sk-aaaa…1111`）；`CRANE_USER_HOME` 指向临时目录 |
| 6 不复制他人产品；许可证 | OK | 没有新依赖，`package.json` 没变 |
| 7 不压行、不合并 import；测试只增 | OK | raised 4 条都是独立 import 行（见核实 5）；`session.ts`/`engine.ts` 把 `Rule` 并进已有的 `types.ts` import，是因为类型本身搬进了 `types.ts`，属于正常改指向，不算为凑行数而合并；测试 +85，没有删除也没有削弱 |

## 清单 B–J

- **B 闭环：部分（已如实登记）。** R8-01、R8-10、R8-13 完成。R8-06 只完成 `writeJsonAtomic` 的搬家，其余 9 处手写实现留给 R8-06b（D-27 标 ◐）。R8-02 的门禁已落地，但还有 22 条存量违规，挂在 R8-15。最后一条环 rooms↔engine 挂在 R8-04。没有发现“只建不迁”：34 个调用方全部改了指向，旧实现也删了。
- **C Deletion Test：OK。**
  - `fs/atomic.ts` 和 `version.ts` 都是有实际收益的单一来源。
  - 窄端口 `ToolMemory`（5 个成员）和 `ToolEgoSpaces`（2 个成员）都有 implements 方，也有 `ToolContext` 这个使用方。
  - `tools/workspace-path.ts` 去掉了 evidence 和 zotero 里调用时的动态 `import("./index.ts")`，这是真实收益。
  - 删掉的 `CraneEvent` 确实没有使用方。
- **D 依赖方向：OK。** src 环从 10 降到 1。新增的 `src/types/**` 只依赖本目录，L0 的 `fs/atomic.ts`、`version.ts` 只依赖 `node:*`。本轮没有新增任何向上依赖（22 条都是存量，见上表）。
- **E 单一来源：OK。** UA 和客户端版本只在 `package.json` 一处；`writeJsonAtomic` 只有一处定义（有测试固定）；`safePath` 只有一处定义。
- **F 测试：OK。** 新逻辑都有测试，契约测试的断言是真的（核实 2），测试数核对完毕（核实 4）。小问题见 N-1、N-2、N-4、N-6。
- **G 可访问性：不适用。**
- **H 视觉：不适用。** ui 零 diff，frozen 20/20。
- **I 性能：OK。** 改动都是模块位置和 import 层面，没有运行期新增开销。`version.ts` 在模块加载时同步读一次 `package.json`，可以忽略。
- **J 可维护性：OK，有少量杂质。** 文档（ADR、MAP、TASKS、DUPLICATES、METRICS、PROGRESS、PENDING）同步齐全；多出来的空行和文案数字见 N-3、N-5。

## 问题清单

### VERDICT 级 VIOLATION
无。

### blocker
无。

### should-fix
无。

### nit（可进任务池或顺手修）

- **N-1 arch-gate 只断言“≤22”，没有断言“是原始 22 条的子集”。**
  - 位置：`test/arch-gate.test.ts:341`
  - 问题：现在的断言是“现存违规 = 登记名单”加上“长度 ≤ 22”。如果有人用 `--update-baseline --allow-raise` 把某一条换成新的违规，数量不变，这个测试照样通过。ratchet 的集合比较会把它记进 raised，算是一层兜底，但测试本身挡不住。
  - 修法：在测试里写死 R8-02 落地时的 22 个 `rule|from → to` 键，断言 `known` 每一项都在这个集合里，保留长度断言。
- **N-2 网关“转发不带 UA”这一例依赖前面用例的副作用。**
  - 位置：`test/r8-10-sse-gateway-contract.test.ts:289-291`
  - 问题：它检查的是前两例留下的上游请求（`seen.length >= 2`）。单独用 `--test-name-pattern` 跑这一例会失败。不会出现假通过，但这不是一个自足的用例。
  - 修法：在本例里自己发一次 `/v1/chat/completions`（非流式），只检查本次新增的 `requests`。
  - 另外：`:184` 脚本里第三个回合 `{ text: "main-port" }` 没有任何用例用到（看起来是删掉的“主端口 chat”用例留下的），可以删掉，或者补上那一例。
- **N-3 删除类型后留下连续两个空行（本轮新增）。**
  - 位置：`src/session.ts:14-15`、`src/routing.ts:22-23`、`src/routing.ts:239-240`
  - 修法：各删一个空行。只会让行数减少，不涉及棘轮。
- **N-4 R8-06 “写入失败”用例覆盖的失败点比标题窄。**
  - 位置：`test/r8-06-atomic-write.test.ts:39`
  - 问题：循环引用让 `JSON.stringify` 在创建临时文件之前就抛错，所以没覆盖到 `writeFileSync` 或 `renameSync` 失败的路径（例如目标是目录）。旧实现在那些路径上同样会残留 `.tmp`，行为是等价的，所以不算回归。
  - 修法：改标题为“序列化失败时……”，或者补一例“rename 失败时目标不变”，并注明 `.tmp` 残留是保持原样的既有行为，留给 R8-06b 统一处理。
- **N-5 文案里的“35 / 34”混用。**
  - 位置：`src/fs/atomic.ts:2`（“35 个文件为了它依赖 auth.ts”）；ADR-0008 背景写的是“34 个与设备无关的文件”；DUPLICATES D-27 原文写“35 个文件 import”。
  - 修法：统一写成“34 个调用方（另有 server.ts 同时用 DeviceStore）”，或者在注释里写明口径。
- **N-6 provider-instances 的 ACP `clientInfo.version` 没有测试。**
  - 位置：`src/provider-instances.ts:350`；`test/r8-13-user-agent.test.ts:170` 只覆盖 MCP 和 external。
  - 修法：补一例断言 ACP initialize 请求里的 `clientInfo.version === CRANE_VERSION`。也可以退一步：源码扫描已经禁止写死的 `version: "x.y.z"`，在测试标题里写明这一点。
- **N-7 `runtimes/index.ts` 里 `ego.spaces` 仍是具体类型 `EgoSpaces`。**
  - 位置：`src/runtimes/index.ts:49`（`RunInput.ego`）、`:103`（`toolContext` 的 `extra.ego`）
  - 问题：两处还是内联 `import("../ego.ts").EgoSpaces`，和 `ToolContext` 已改成窄端口 `ToolEgoSpaces` 不一致。目前是 L2→L2，不构成环也不违规。
  - 修法：改成 `ToolEgoSpaces`，或者至少把内联 `import()` 换成顶部的 `import type`。
- **N-8 契约测试的环境变量没有清理。**
  - 位置：`test/r8-10-api-contract.test.ts:10`（`R8_CONTRACT_KEY`）、`test/r8-10-sse-gateway-contract.test.ts:57`（`R8_SSE_KEY`）
  - 问题：node --test 每个文件单独一个进程，所以无害。
  - 修法：在 `after` 里 `delete process.env.…`，保持干净。
- **N-9 “未鉴权面只有 ping/pair/hooks/bootstrap/local-session”标题写过头了。**
  - 位置：`test/r8-10-api-contract.test.ts:227`
  - 问题：实际只抽查了 4 个受保护路径，也没有覆盖 hooks 和 local-session，证明不了“只有”。
  - 修法：改标题为“抽查：ping 免鉴权、pair/bootstrap 拒绝、4 个受保护路径需要设备令牌”，或者从路由表遍历全部路径。
- **N-10 `session.ts` 仍以内联 `import("./routing.ts").RouteTrace` 指向 L2。**
  - 位置：`src/session.ts`（登记第 15 条）
  - 问题：R8-01 已经建了 `src/types/routing.ts`，`RouteTrace` 本可以顺手下沉，ADR 也把这个方向写进了 R8-15。
  - 修法：本轮不改，由 R8-15 处理；提醒它是最便宜的一条，可以先清。

## raised 逐条判定

| # | 条目 | 判定 | 理由 |
| --- | --- | --- | --- |
| R8a-1 | R8-01：accounts 833>832、engine 3251>3249 | **认可** | 类型改从叶子 `src/types/{routing,session,memory}.ts` 引入，各多出独立的 `import type` 行，没有合并、没有压行；降回挂 R8-04、R8-14 |
| R8a-2 | R8-06：server 3228>3227 | **认可** | 原来和 `DeviceStore` 在同一行，现在拆成单独一行 `from "./fs/atomic.ts"`；降回挂 R8-03 |
| R8a-3 | R8-13：mcp 685>684、installer 882>881、registry 913>912、provider-instances 937>936、external 885>884、zotero 1085>1084 | **认可** | 每个文件只多一行 `import { CRANE_USER_AGENT \| CRANE_VERSION }`。mcp（703→685）和 zotero（1086→1085）相对 `feddd64` 是净减，只是相对 R8-01 中途降低的基线 +1；降回挂 R8-12、R8-14 |
| R8a-4 | R8-02：登记 22 条 `src-layer-*-no-upward` | **认可** | 22 条在 `feddd64` 上逐条存在（核实 3），是新规则测出来的存量，不是新增依赖；清理挂 R8-15。建议配合 N-1 把名单锁死 |

## 发布包需要排除的文件

- 本轮新增的仓库文件都是源码、测试、文档或开发脚本。`scripts/arch/layers.cjs`、`.dependency-cruiser.cjs`、`scripts/arch-baseline.json`、`test/r8-*.test.ts` 本来就不在 `desktop/build.mjs` 的 COPY 列表（`src`、`ui/dist`、`roles`、`bin`、`package.json`、LICENSE 等）里，不用额外排除。
- 新增的 `src/fs/atomic.ts`、`src/version.ts`、`src/types/*.ts`、`src/tools/workspace-path.ts` **要随包发布**（运行期需要）；`package.json` 也必须继续留在包里，因为 `version.ts` 运行时要读它。
- 仓库外的 `/workspace/crane/logs/R8a/**`（包括 `run-chunk.sh`、`run-ui-chunk.sh`、`arch-deep-before.txt`）不要放进仓库，也不要放进发布包。
- 本复审文件 `docs/reviews/R8a-review.md` 未提交，交由 Orchestrator 决定是否随文档提交。
