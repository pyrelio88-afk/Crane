# R1b 独立复审（Reviewer）

- 范围：`git diff r0-pass..r1b`（`1acf9a0..fc45b6b`，5 个提交，16 个文件，+189/−712）；任务 R1-31（含复审补充）、R1-11；规格 SPEC §三、§六。
- 方式：只读。没有改代码，没有启动服务，没有跑测试；门禁结果看 `/workspace/crane/logs/R1b/`，截图看 `/workspace/crane/shots/R1b/`（Visual QA 结论见 `shots/R1b/VQA.md`，本文不替代它）。没有读取私密凭证目录或 `~/.crane`。
- 工作树干净，HEAD = `fc45b6b`。门禁日志写于最后一个提交之后（提交 20:50:56 UTC，test-core 日志 20:52，test-ui 日志 21:00）。

## VERDICT：PASS-WITH-NITS

没有硬规则违规，没有 blocker。有 1 条 should-fix（新测试里“不启动子进程”这半句在当前写法下不可能失败），按 §六 规则须本轮修完，再交新 Reviewer 快速复审修复部分。

---

## 硬规则逐条（§三 / 清单 A）

| 规则 | 结论 | 证据 |
|---|---|---|
| Magpie 不作网关/代理/中转/运行时依赖 | OK | `src/magpie-usage.ts` 不再 import `node:child_process`（原 `:8`），`commandSpec`/`CRANE_MAGPIE_BIN`/`spawnSync(magpie data)`/`loadMagpieCsvCosts`/`parseCsvRow`/`updateMagpieSyncPrefs` 全部删除；`src/server.ts` 删 `magpieTimer`、`runMagpieSync`、导入接口里的定时器启停、`stopScheduling` 里的 `clearInterval`、启动时恢复定时器（原 `:3240-3244`）。全仓 grep `CRANE_MAGPIE_BIN\|enrichCsvCost\|loadMagpieCsvCosts\|updateMagpieSyncPrefs\|magpieTimer\|runMagpieSync\|commandSpec`：src/ui/test/desktop/scripts/bin 为 0（只剩文档里的历史记录）。`desktop/`、`android/`、`bin/` 无任何 magpie 引用。src 里剩下的 magpie 引用都是只读导入或拦截：`profiles.ts:795-801` `isLocalMagpieGateway` / `MAGPIE_GATEWAY_DISABLED`（engine/bot-compute/hermes-bots 用来**拒绝** Magpie 网关）、`profiles.ts:877-878` 跳过 Magpie 回环、`quota-aggregator.ts:375` 与 `vault.ts:953` 排除 `x-magpie-account`、`routing.ts:528-537` `magpie://import` 解析、`home-init.ts:121` / `vault.ts:23` 旧预设迁移。另：`GET /api/usage` 以前每次请求都会 `spawnSync("magpie data")`（经 `getMagpieSyncView`），现在也没有了。 |
| 直接导入路径仍可用 | OK | `POST /api/usage/import-magpie`（`server.ts:725-731`）；`POST /api/pool/import-magpie`（`server.ts:830` 起，用量部分 `:951-957` 以 `file: <magpieDir>/usage.jsonl` 调 `syncMagpieUsage`，行为与改前一致）；CLI `crane usage import-magpie --file`（`cli.ts:305-316`，未改）；`magpie://import`（`routing.ts:528-537`、`vault.ts:683`、`cli.ts:268`，未改）。`/api/pool/sync-magpie` 404 测试未动。 |
| 不做 UA 伪装、不改写请求头 | OK | diff 中无任何 header / User-Agent 代码改动（只有 README 上下文行里原有的 `User-Agent: Crane/0.10.1`）。 |
| 数据格式只增可选字段，旧数据可读 | OK | `MagpieSyncState` 结构不变，`autoSync` 保留且仍可读（`magpie-usage.ts:94`）；导入时 `writeMagpieSyncState` 写回读到的 state，旧 `autoSync` 原样保留（测试 `test/magpie-usage.test.ts` 新用例末尾断言 `st.autoSync === true`）。`MagpieSyncView` 字段不变，`binAvailable`/`autoSync` 恒 `false`（`magpie-usage.ts:129-139`）。`MagpieSyncResult`、`/api/pool/import-magpie` 响应字段不变。 |
| 账号隔离、代理隔离、权限边界不变 | OK | 导入接口仍走设备鉴权与 Origin 检查（测试仍断言跨站 403、忽略 `file` 参数）。未触及 vault/accounts/proxy 代码。 |
| 无密钥或账号数据入库 | OK | diff 只有源码、测试夹具（假 route_id、假模型名）和文档；截图、日志、合成 home 都在仓库外（`/workspace/crane/shots`、`/workspace/crane/logs`、`/tmp/crane-r1b-home`）。 |
| 内部 id、数据目录、环境变量、存储键未改名 | OK | `state/magpie-usage-sync.json`、`CRANE_MAGPIE_DATA_DIR`、审计事件名 `magpie_usage_synced`、来源值 `magpie` 均不变。`CRANE_MAGPIE_BIN` 是删除不是改名（随 CLI 依赖一起去掉，符合任务）。 |
| 无重型/新依赖 | OK | `package.json`、`ui/package.json` 未改。 |
| 冻结资产像素不变 | OK（静态） | diff 未触及 `ui/src/avatar/**`、`CraneBotAvatar.tsx`、`assets/brand-icons/**`、`brand-resolver.ts`、`BrandIcons.tsx`。`hebaoMark.ts` 不是冻结资产。R1b 日志里没有 `test-frozen.log`，由 Verifier 合并前补跑。 |

## 清单 A–J

**A 硬规则**：OK（见上表）。

**B 闭环**：OK。CLI 依赖、定时器、CSV 增强删干净，调用方（server、cli、两个测试文件、UI）都已迁移；没有“只建不迁”。

**C Deletion Test**：OK，有一条 nit。本轮只新增了 `MagpieDirOptions`（未导出）和 `magpieDir` 选项。`magpieDir` 目前只有测试在用：生产调用方 pool 导入传的是 `file`（`server.ts:953-955`），但 `magpie-usage.ts:61` 的注释写的是“如 POST /api/pool/import-magpie 的 magpieDir”，与实际不符（N3）。

**D 依赖方向**：OK。src 里只删了 import（`server.ts:20` 少了 `readMagpieSyncState`、`updateMagpieSyncPrefs`；`magpie-usage.ts` 去掉 `node:child_process`），没有新增模块间的边。测试新增 `node:module`，属于内置模块。本轮没有附 madge 输出，按“只删边”判定不会新增环。

**E 单一来源**：OK。数据目录发现只剩 `discoverMagpieDataDir` 一处（`profiles.ts:751` 的 `magpieConfigDirectories` 本来就有，是给 providers 发现用的，属于既有重复，不是本轮引入，可进 R9 任务池）。UI 文案统一由“同步”改“导入”（页签、标题、按钮、来源筛选、通知、错误）。

**F 测试**：should-fix 1 条，nit 1 条。
- 用例数：test:core 960 → 962（R0-verify → R1b，`magpie-usage.test.ts` 2→4），test:ui 562 → 562（75 个文件，`bot-compute-ui` 6→6）。没有减少。
- 断言逐条对比：
  - 用例 1（去重/脱敏/增量）：只去掉已删除的 `enrichCsvCost:false` 选项，断言一条没少。OK。
  - 用例 2：原来用 mock magpie bin 的 CSV 把成本定为 0.425 → 现在用记录里的 `credits: 0.425` 回退，成本断言仍是 `=== 0.425`；dryRun 断言新增 `detected === true`。原 `body.magpie.autoSync === true`（持久化）改为 `autoSync === false`、`binAvailable === false`、`readMagpieSyncState(home).autoSync === false`，并在 GET 响应上再断言两字段为 false。被删的只有“通过 CLI 发现目录”和“CSV 覆盖成本”这两项已删除功能的断言，理由正当；整体比改前更强。OK。
  - `native-clients.test.ts:207`：只去掉选项，断言不变。OK。
  - `bot-compute-ui.test.tsx:389-398`：页签名改“导入”，新增“面板内无 checkbox / 无‘自动同步’文字 / 点击导入后请求体没有 `autoSync`”。断言是加不是减。OK。
  - 新用例“数据目录发现优先级”（`magpie-usage.test.ts` 末尾）：4 条 `deepEqual`，覆盖 magpieDir > env > XDG 和“显式目录缺文件时不回退”。真实断言。OK。
- **S1（should-fix）“不启动子进程”断言在当前写法下不可能失败**：`test/magpie-usage.test.ts:188` 设置了 `CRANE_MAGPIE_DATA_DIR`。旧代码 `discoverMagpieDataDir` 在有这个变量时会直接 return，根本走不到 `spawnSync`（r0-pass `magpie-usage.ts:65-69`）；CSV 增强又只在 `binAvailable || bin || CRANE_MAGPIE_BIN` 时才跑。所以把 r0-pass 的代码放进这个用例，`assert.deepEqual(spawned, [])`（`:224`）**照样通过**。这个用例能拦住旧代码，靠的是 `:225` 的 10 分钟 interval 断言和 `lastSyncAt === undefined`，不是子进程断言。因此“重新引入 `magpie data` 探测”（例如 `GET /api/usage` 每次 spawn）这类回归，目前没有任何测试能发现。监视手法本身没问题（patch CJS 对象 + `syncBuiltinESMExports()` 会更新 ESM 具名导出的 live binding；`setInterval` 在调用时按全局解析，patch 有效）。修法：这个用例不要设 `CRANE_MAGPIE_DATA_DIR`，改为把 `XDG_CONFIG_HOME` 指到临时目录下的 `magpie/usage.jsonl`，并把 `CRANE_MAGPIE_BIN` 设成一个 mock `.mjs`，让旧代码在启动和 `GET /api/usage` 时一定会 spawn；再加一个正向对照（用例里通过 ESM 导入的 `execFileSync(process.execPath, ["-v"])` 确认会记进 `spawned`），证明监视确实生效。
- **N1（nit）** 同一用例对所有 child_process 调用一律断言为空，以后服务启动如果合理地启动别的子进程，会误报。可以按 `args[0]` 过滤 magpie / `CRANE_MAGPIE_BIN`，或在注释里写明这是有意的严格约束。

**G 可访问性**：OK。删掉的是一个原生 checkbox；保留的按钮有可见文字“导入 Magpie 账单”；提示行是纯文本，完整命令放在 `title`（只能悬停看到，不影响可达性）。没有新增交互控件。

**H 视觉**：OK（以 Visual QA 为准）。看过 `compute-console-usage--1280x800--light.png`、`--420x800--dark.png`：没有自动同步开关，一行提示没有折行，无溢出。VQA 提出的“侧栏时间列消失”：本轮 diff 没碰侧栏文件（只改了 `QuotaConsoleModal.tsx`），应该是截图夹具的时间不同，不是本轮回归。§六 H 要求“没有副标题和解释性废话”，这和 R1-31 复审补充“文案写明替代路径”有冲突，见 N4。

**I 性能**：OK，而且变好了。`GET /api/usage` 不再每次同步 spawn `magpie data`（原超时 4 s）；服务不再跑 10 分钟定时器。首屏包体：`index` 65.40 kB → 65.40 kB（gzip 22.89 → 22.88）；`QuotaConsoleModal` 53.07 → 53.02 kB（gzip 13.83 → 13.88，+0.05 kB）。

**J 可维护性**：OK，有几条 nit。`server.ts` 3256→3233 行，`magpie-usage.ts` 391→307 行，`QuotaConsoleModal.tsx` 2115→2110 行，都在下降。knip 未使用文件 1→0。没有调试代码或 TODO。死代码残留见 N2。

## R1-11 hebaoMark.ts 零引用核实

OK。在 `r0-pass` 上 `git grep "hebaoMark"`（排除 docs 和文件本身）为 0；它的全部 13 个导出（`HEBAO_VARIANTS`、`HebaoVariant`、`HEBAO_PRESETS`、`HEBAO_LABELS`、`isHebaoVariant`、`resolveHebaoVariant`、`wingTargetForState`、`buildHebaoRig`、`listedHebaoTriangles`、`renderHebao`、`hebaoHeadBodySplit`、`HebaoRenderInput`、`HebaoMotionState`）在 ui/src/test/scripts/desktop 中逐个 grep 也都是 0。HEAD 上 `grep -rn hebaoMark ui src test` 为 0。文件只从 `botMark3d.ts` 导入，删掉它不会影响别处的运行；Builder 记录的 knip 死导出 189→187、类型导出 201→201 与此一致。

## 文档准确性

- README `:45`、`:138`、`:155`、`:258`、`:268`：准确。删掉的 `magpie`（`:3425`）预设行核实过：`src/providers/presets.ts` 里没有 `magpie` 预设（只有 `:30` 的回环端口判定，用来拒绝），所以删除正确，不是误删功能。`subscriptions.ts` 确实不存在了。`magpie://import` 仍写着（作为一次性迁移入口），与代码一致。
- `docs/native-clients-and-self-hosting.md`、`docs/researcher-and-ai-video-workflows.md`、`docs/video-studio.md`：准确，没有误删仍然存在的功能。
- DEVIATIONS §9.1、PENDING P-06、MAP、TASKS、PROGRESS：标记与代码一致。
- 成本变化：提交 `2653108` 的说明和 PROGRESS 都写了（CSV `cost_usd` 覆盖 → Crane 价格表 → `credits` 回退；已导入行按 `sourceId` 去重、不重算）。不会让旧账本显示异常：旧行（含当年 CSV 写入的 `currency: "USD"`）原样保留；`UsageLedger.summary` 求和本来就不按行区分币种，属于既有行为。只有一处措辞不准，见 N5。对可见行为的提醒：以前能跑 magpie CLI、但没配 Crane 价格表的用户，今后新导入的行成本会变成 `credits` 或 `null`（`costKnown=false`），提交说明里已隐含写到，可以接受。

## UI（QuotaConsoleModal）

改动范围是最小的：只有页签 label（`:94`）、类型注释（`:151-155`）、导入函数改名并去掉 `autoSync` 参数（`:985-1000`）、用量面板标题区（`:2004-2013`）、来源筛选 label（`:2037`）。文案短。删掉了开关的 JSX 和 `syncMagpieUsageNow({autoSync})` 分支；没有残留的 state、handler 或 CSS 类（本来就没有专用 CSS 类）。残留只有类型层面的（N2）。

---

## 问题清单

### blocker
无。

### should-fix
- **S1** `test/magpie-usage.test.ts:188`、`:224`：设置了 `CRANE_MAGPIE_DATA_DIR`，旧代码的 spawn 路径被跳过，导致“不启动任何子进程”断言在旧代码上也会通过，`magpie data` 探测这类回归没有测试能发现。修法见 F 节：去掉 env，改用 `XDG_CONFIG_HOME` 加 mock `CRANE_MAGPIE_BIN`，并加正向对照。用例数不变。

### nit（可进任务池）
- **N1** `test/magpie-usage.test.ts:224`：对所有 child_process 调用断言为空，太宽；可以按 magpie 过滤，或注释说明这是有意的。
- **N2** `ui/src/components/QuotaConsoleModal.tsx:151-155`：`UsageSummaryView.magpie.binAvailable` / `autoSync` 在 UI 里已经没人读（`:989` 响应类型里的 `magpie` 也没用）。服务端保留这两个字段是为了兼容，UI 类型可以删，或改成只保留实际用到的字段（该接口里的 `dir`/`lastSyncedAt`/`totalSynced` 本来就和服务端 `lastSyncAt`/`totalImported` 对不上，属于既有问题）。
- **N3** `src/magpie-usage.ts:61`：注释说 `magpieDir` 来自 pool 导入，实际 pool 导入传的是 `file`（`server.ts:953-955`），`magpieDir` 只有测试在用。改注释，或让 pool 导入改传 `magpieDir`。
- **N4** `ui/src/components/QuotaConsoleModal.tsx:2007`：提示行“其他目录：CRANE_MAGPIE_DATA_DIR 或 CLI --file”是 R1-31 复审补充要求的，但和 §六 H“没有副标题和解释性废话”冲突，VQA 也提出这是开发者噪音。建议由 Orchestrator 决定：收进按钮的 `title`/tooltip，或改成面向用户的说法。另外按钮仍用 `RefreshCcwDot`（`:2010`），和“探测并刷新全部”同一个图标，已经改叫“导入”，语义对不上（同 VQA nit 4）。
- **N5** 提交 `2653108` 说明 / PROGRESS R1b 段：“无价格时回退到 credits，currency 取账本币种”。实际上走 `credits` 回退时 `currency` 为空（`magpie-usage.ts:204`），只有走 Crane 价格时才取账本币种。改一下措辞。
- **N6** `NEXT_AGENT_PROMPT.md:82-83`：仍写着“`src/server.ts` 中仍有 `runMagpieSync`、定时器”“`src/subscriptions.ts` 中仍有…”，已经过期，会误导下一个 agent。加“已于 R1b 修复”标注（或归 R9-03）。
- **N7** `README.md:138`：“不带 --file 时读 CRANE_MAGPIE_DATA_DIR 或 ~/.config/magpie”，少了 `XDG_CONFIG_HOME/magpie`、`%APPDATA%\magpie`、`~/Library/Application Support/magpie` 这几个候选目录（`magpie-usage.ts:73-79`）。可改成“或默认 Magpie 配置目录”。

## 截图结论
- `shots/R1b/compute-console-usage--{1280x800,420x800}--{light,dark}.png`：通过（没有开关，提示一行，无溢出）。R0 没有用量页签截图，无法做前后对比。
- `shots/R1b/compute-console--*`：改动区域外与 R0 一致。侧栏时间列的差异来自夹具，不是本轮 diff 引起的（本轮没改侧栏文件）。
- 详细逐张结论见 `shots/R1b/VQA.md`。

## 发布包需要排除的文件
本轮没有新增。`/workspace/crane/logs/R1b/shot-usage.mjs` 和截图都在仓库外，不需要处理。

## 给 Verifier 的提醒
- 合并前补跑 `test:frozen`（R1b 日志目录里没有）。
- S1 修完后，`test/magpie-usage.test.ts` 用例数应仍为 4，test:core 仍为 962。

---

## 修复复审（R1b-fix）

- 范围：`git diff fc45b6b..284804f`（6 个提交，8 个文件，+67/−24）。只读：没有改代码，没有提交，没有跑测试或安装依赖。没有读取私密凭证目录或真实 `~/.crane`。
- 证据：门禁 `/workspace/crane/logs/R1b-fix/summary.txt`（六项 rc=0；test:core 962 = 958 pass / 4 skipped，test:ui 562 = 561 pass / 1 skipped，用例数与 R1b 一致）；旧代码失败日志 `s1-oldcode.log`、`s1-oldmu-only.log`；截图 `shots/R1b-fix/` 4 张（看了 1280 暗色和 420 亮色）。
- 工作树：除本文件（未跟踪）外是干净的，HEAD = `284804f`。

### VERDICT：PASS-WITH-NITS

S1 已真正修好，N1–N7 都属实修复，没有引入新问题。剩下两条 nit 不阻塞合并。

### 逐项核实

**S1（已修复）**
- 测试逻辑：删掉了 `CRANE_MAGPIE_DATA_DIR`（`envPatch` 里设为 undefined 并 delete），`XDG_CONFIG_HOME` 指到 `<tmp>/xdg`，把 `usage.jsonl` 放进 `<tmp>/xdg/magpie/`；`APPDATA` 也指到临时目录，挡住宿主机目录；`CRANE_MAGPIE_BIN` 指向 mock `.mjs`，`data` 时输出 `files: <mpDir>`。旧代码 `discoverMagpieDataDir` 在没有 env 覆盖时一定会先 `spawnSync(magpie data)`；导入时有 bin 还会跑 `usage --csv all`，所以旧代码在这里必然 spawn。环境变量在 `t.after` 里逐个恢复。
- 旧代码失败证据成立：`s1-oldcode.log`（放回 r0-pass 的 `magpie-usage.ts` + `server.ts`）not ok，监视到 3 次调用：`spawnSync … data`、`spawn … usage --csv all`、`spawnSync … data`，失败在 `:245` 的子进程断言，不是 interval 断言。`s1-oldmu-only.log`（只放回旧的 `magpie-usage.ts`，没有定时器）仍然 not ok，`GET /api/usage` 触发了 1 次 `spawnSync … data`。所以原审查担心的“重新引入 `magpie data` 探测”回归，现在由子进程断言单独拦住。
- 正向对照有效：顶部静态 `import { execFileSync } from "node:child_process"`，和 src 模块走的是同一个 ESM 具名绑定。patch 加 `syncBuiltinESMExports()` 之后，调用一次 mock，断言 `spawned.length === 1`，然后清零。这能证明监视对 ESM 路径生效。
- 过滤宽窄合适：只记录 `args[0]` 或数组 `args[1]` 里等于 `mockBin`，或匹配 `(^|[\\/\s])magpie(\.exe|\.cmd)?(\s|$)` 的调用。能覆盖 mock、裸 `magpie`、`/usr/bin/magpie`、`magpie.exe/.cmd`、`exec("magpie data")`。不会被 `magpie-mock.mjs`、`magpie-usage.*`、`crane-mp-legacy` 误触发。会把参数里带 `…/xdg/magpie` 数据目录路径的进程也算进去，这仍然属于 magpie 相关，可以接受。
- 用例数：`magpie-usage.test.ts` 仍为 4，test:core 仍为 962。

**N1（已修复）**：同上，只统计 magpie 相关调用，注释写明了理由。

**N2（已修复，服务端未动）**：只删了 `QuotaConsoleModal.tsx` 里 `UsageSummaryView.magpie` 的 `binAvailable`/`autoSync` 两个类型字段，以及导入响应类型里的 `magpie`。`ui/src` 里已经没有读取这两个字段的地方。`src/magpie-usage.ts:31-35,134-135` 的 `MagpieSyncView` 仍然返回 `binAvailable:false`、`autoSync:false`，`src/` 在本次 diff 里只改了一行注释，服务端响应字段没变。

**N3（已修复）**：`magpie-usage.ts:61` 注释改成“目前只有测试传入（pool 导入传 file）”，与 `server.ts` 一致。

**N4（已修复）**：可见的 `magpie-import-hint` 提示行删了，技术说明收进按钮 `title`（只在悬停时出现）。图标 `RefreshCcwDot` 换成 `Import`：从 `QuotaConsoleModal.tsx:11` 的 Icons 聚合导入，`Icons.tsx:71,236` 是 `outline(ImportGlyph)`，来源 `reicon-react/icons/Import`，和 `:1089` 的“迁移 Magpie”是同一个图标。截图里按钮是下载/入托盘图标，没有可见的环境变量或 CLI 文案，1280 和 420 下都没有溢出。UI 测试新增两条断言：面板里没有 `CRANE_MAGPIE_DATA_DIR` 文字，按钮 `title` 里有它。`RefreshCcwDot` 仍被“探测并刷新全部”使用，导入列表保持合理。

**N5（已修复）**：PROGRESS 里的说法和 `magpie-usage.ts:204` 一致：有价格时用账本币种，回退到 `credits` 时 currency 为空。提交 `2653108` 的旧措辞以 PROGRESS 为准（提交历史没有改写，这是合理的）。

**N6（已修复）**：NEXT_AGENT_PROMPT 改为“已在 R1b 删除，只保留一次性导入，`subscriptions.ts` 已不存在，复核时确认没有重新引入即可”，与代码一致。

**N7（已修复）**：README 列出 5 个候选目录，顺序与 `magpie-usage.ts:73-79` 一致。

**VQA nit 5、6**：记入 TASKS R7-05（底部留白、暗色表头对比度、420 宽费用列截断），格式与相邻行一致。VQA 第 2 项“侧栏时间列消失”在原审查里已判定为夹具差异，本轮没碰侧栏，不需要再动。

### 清单 A–J

- **A 硬规则**：OK。src 里只改了一行注释；没有新增子进程、网关、定时器或请求头改写；没有改名 id、env 或存储键；`package.json` / `ui/package.json` 没变；冻结资产（`ui/src/avatar/**`、`CraneBotAvatar.tsx`、`assets/brand-icons/**`、`brand-resolver.ts`、`BrandIcons.tsx`）diff 为空；没有密钥入库（mock 和数据都在 tmp）。
- **B 闭环**：OK。每一项都能对应到提交（PROGRESS 有映射表）。
- **C Deletion Test**：OK。没有新增抽象，只删了类型字段。
- **D 依赖方向**：OK。测试只新增内置模块 `node:child_process`。
- **E 单一来源**：OK。图标走 Icons.tsx 统一出口。
- **F 测试**：OK。S1 有旧代码失败证据和正向对照；core 和 ui 的用例数都没少；UI 断言是加不是减。
- **G 可访问性**：OK。按钮可见文字不变；`title` 只是附加说明，不承载必需信息。
- **H 视觉**：OK。没有副标题或解释性废话，没有溢出；剩下的视觉 nit 已经进了 R7-05。
- **I 性能**：OK。没有运行时改动，提示行删除后 DOM 略少。
- **J 可维护性**：OK。没有无关改动或调试残留；文档与代码一致。

### 新 nit（不阻塞，可进任务池）
- **N8** `test/magpie-usage.test.ts` 的 `isMagpieCall`：`mockBin` 是按整串相等比较的。如果以后有人用 shell 字符串形式 `exec("node /tmp/…/magpie-mock.mjs data")` 调用，mock 路径匹配不到，regex 也匹配不到（`magpie-mock.mjs` 不满足边界）。改成 `a.includes(mockBin)` 会更稳。旧代码用的是数组形式，所以当前结论不受影响。
- **N9** 按钮 `title` 里还留着 `CRANE_MAGPIE_DATA_DIR` / `--file`，仍是开发者措辞，只在悬停时出现，可以接受。以后做“选择目录”入口时可以一起换成用户说法（可并入 R7-05）。

### 给 Verifier
- 合并前仍需补跑 `test:frozen`（R1b-fix 日志里也没有）。
