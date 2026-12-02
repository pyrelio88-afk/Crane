# RB1 独立复审（Reviewer）

- 范围：`git diff 58400e3...ad628f8`（integration r8a-pass → rb1 head），35 个文件，+1205/−83。提交：`b56f08f` WIP、`51da00d` BC-01/03/13/10、`49674e0` BC-11、`92011aa` 测试、`6ece1e4` arch ①、`7ec6616` TASKS、`df47a19` BC-22/28、`1e5b94d` arch ②、`567bf11` TASKS、`e084d58` 合并 r8a、`ad628f8` 文档。
- 依据：`/workspace/crane/audit/core/BUG-AUDIT-CORE.md`（BC-01/02/03/04/10/11/12/13/22/28 原文与「建议修法」）；HANDOFF.md 第三节硬规则；PROGRESS「RB1」节；TASKS「RB1 / BUG-AUDIT」节；`/workspace/crane/logs/RB1/summary.txt`、`prefix-fail.txt`、`prefix-fail-bc22.txt`。
- 只读：没改源码，没跑全量门禁。只做了下面几件事：
  - 在 head 上逐文件跑了 8 个 `test/rb1-*.test.ts` 和 `test/rl1-fix2-proxy-guard.test.ts`：31 例全过。
  - 用 `git archive 58400e3` 导出修复前的源码到 `/tmp/pre`，抽查了 BC-10、BC-13、BC-22 三个测试在修复前是否失败。
  - 写了两个探针测试，放在仓库外：`/workspace/projects/ac0e5e66-9c10-40b5-ad6c-91e17d250281/work/rb1-review-probes/probe-bc22.test.ts`、`probe-bc10.test.ts`。
- 本次提交只增加本文件。

## VERDICT：FAIL（只有 1 条 must-fix，改动面很小）

各条 BC 基本都修在根因上，不是绕开。测试是真断言，我抽查的修复前确实失败。arch 三次上调我认可。硬规则没有违反。

但 BC-22 是 high 级安全项，它的出口还漏了一个：主端口 `POST /api/pool/:pid/test` 会把上游回显的号池 Key 明文写进 HTTP 200 响应体。我用探针复现了。修复是一行 `redactText` 加一个测试，修完可以直接给 Verifier，不需要整轮重审。

---

## must-fix

### M-1 BC-22 出口遗漏：`POST /api/pool/:pid/test` 的完成探测回退把上游错误原文回给客户端
- **位置**：`src/server.ts:1083`。`completionFallback` 的 catch 里是 `const msg = String(err?.message ?? …).slice(0, 180)`，随后 `json(res, 200, { …, error: msg })`。
- **为什么漏了**：这是 HTTP 200 的正常返回，不经过主 catch（`src/server.ts:3149`），所以本轮加在主 catch 上的 `redactText` 管不到它。
- **触发条件**：`/models` 探测返回 401/403/404/405 时，会改发一次真实 completion。OpenAI 兼容上游 401 的典型回复是 `Incorrect API key provided: <key>`，Key 落在前 180 个字符以内。
- **复现**（`probe-bc22.test.ts`）：
  1. 新 home 里加一个号池 Key（32 位 hex，无厂商前缀），上游假服务 401 时回显 Key；
  2. 调 `clearKnownSecrets()` 模拟新进程，重新构造 `Crane`；
  3. 调 `POST /api/pool/<pid>/test`。
  - 结果：返回 `200 {"ok":false,…,"error":"openai 401: {\"error\":{\"message\":\"Incorrect API key provided: 9c1e4b7a…1a4c.\"}}"}`，`LEAK pooltest: true`。
  - 同一次运行里，网关端口对同一个 Key 已正确脱敏（`«secret:pool:e933f039»`）。所以登记本身是对的，漏的只是这个出口。
- **为什么是 must-fix**：
  - 任何配对过的设备都能触发，Key 会到这个设备上。
  - 审计 BC-22 的目标就是号池 Key 不出 Core，`/api/pool` 其余地方也都只给指纹。
  - 任务说明要求覆盖「HTTP 响应两端口」。
- **修法**：
  - `msg` 改成 `redactText(String(…)).slice(0, 180)`，先脱敏再截断，避免截出半个 Key 让精确匹配失效。
  - `src/pool-plugin-test.ts:39` 同样过一次 `redactText`。插件凭据本身算 RB1-G2，但这里也会带出号池 Key 或代理信息，顺手一起改。
  - 在 `rb1-bc22-pool-key-redact` 加一例：401 回显 Key 时，`/api/pool/:pid/test` 的单 Key 和 `all` 两种响应里都没有明文。
  - 更稳的做法（可选）：`json()` 对 `status ≥ 400`，或对 body 里的 `error` 字段，统一过 `redactText`。这样 `server.ts` 里几十处 `json(res, e.status ?? 400, { error: e.message })` 的局部 catch 也都覆盖了。

---

## should-fix

### S-1 BC-10：写被拒绝前内存已经改了，返回 503 后列表里出现「幽灵」记录
- **位置**：
  - `src/bots.ts:648-649`：`create()` 先 `this.bots.set(id, rec)` 再 `this.save()`；在这之前的 `setProxyUrl` 已经把代理写进 `secrets/bot-proxies.json`。
  - `update`、`reorder`、`remove` 也是先改 Map 再 `save()`（`src/bots.ts:733/748/758`）。
  - `src/projects.ts:146` 的调用方同理。
- **复现**（`probe-bc10.test.ts`）：`bots.json` 截掉 3 字节后启动，`create({id:"ghost"})` 抛 503，但紧接着 `bots.list()` 返回 `["ghost"]`。
- **影响**：
  - API 告诉用户失败，UI 刷新后却看得到这个 Bot，还可以继续操作它；重启后它又消失。
  - 附带写入的代理密钥等副作用留在磁盘上。
  - 这正好落在任务问的「503 语义」上。
  - `rooms.ts` 的 ThreadFlags/ThreadMarks 是先 `assertStoreWritable` 再改，没有这个问题（`src/rooms.ts:797`）。
- **修法**：
  - 在每个会改动的公开方法入口先 `assertStoreWritable(this.corrupt)`，或者 `save()` 失败时回滚；
  - 测试补一条断言：被拒后 `list()` 不含新记录。

### S-2 BC-10：重命名发生在「读」时，但 threads.json/marks.json 仍是非原子写，另一个进程读到半截文件会把正在用的文件挪走
- **位置**：
  - 写端：`src/rooms.ts:800`、`:833` 仍是 `writeFileSync`，先截断再写；
  - 读端：`src/store-guard.ts:51` 解析失败就 `renameSync`。
- **场景**：
  - `src/cli.ts:65` 中，除了 serve/chat 之外的每个 CLI 子命令（`crane usage`、`crane accounts …`）都会 `new Crane(...)`，从而构造 ThreadFlags/ThreadMarks，而且不拿 home lease（`cli.ts:62` 只有 serve/chat 拿）。
  - 如果 Core 正在写 threads.json，CLI 进程恰好读到空文件或半截文件，就会判为损坏，把 Core 正在用的 threads.json 改名成 `.corrupt-*`。备份里是半截内容。
- **影响**：
  - Core 下次 `set()` 会从内存重写整份文件，通常能自愈。
  - 但如果 Core 在下次写之前退出，重启后分组、置顶、印章全部为空，备份也是坏的。
  - 修复前同样的竞态只会让 CLI 进程自己读到 `{}`，不会动文件。所以这是「读时改名」新带进来的风险。
- **修法**（任选其一，前者更好）：
  - ThreadFlags/ThreadMarks 改用 `writeJsonAtomic`。审计 BC-10 的建议修法第 3 条就是这个，2 行改动。
  - 或者只在持有 home lease 的进程里改名，其余进程只标记为只读。

### S-3 BC-10：读失败（不是解析失败）仍按「文件不存在」处理，下一次保存照样覆盖
- **位置**：`src/store-guard.ts:44`，`catch { return { state: "missing" }; } // … nothing to protect`。
- **问题**：
  - 文件存在但 `readFileSync` 抛 EPERM/EBUSY/EACCES 时（Windows 杀毒或云盘同步锁、权限错误），store 会从空表开始。
  - `bots.ts`/`projects.ts` 的下一次 `save()` 就用空表覆盖原文件，这正是 BC-10 要防的结果。
  - 注释说「没什么要保护的」，不对：文件就在那里。
  - 这与审计 BC-17「读失败不等于空」同一类，而 BC-17 的修法写的是「和 BC-10 一起按『读失败不等于空』统一处理」。
- **修法**：`existsSync` 为真而读失败时，返回 corrupt 但不改名（`backup: undefined`），拒绝写入。只有 ENOENT（读之前被删的竞态）才算 missing。补一个单测，例如把文件换成目录，或用 mock 让 `readFileSync` 抛 EACCES。

### S-4 BC-22 测试没覆盖「重启后从读路径登记」，修复前失败的原因也不是泄露
- **位置**：`test/rb1-bc22-pool-key-redact.test.ts:41-58`。
- **问题一：只测了写入路径。**
  - Key 是在同一进程里经 `changePool` 写入时登记的（写入路径）。
  - 真实场景是 Core 启动，`keys.json` 早已存在，靠 `ProviderVault.secrets()` 在读出时登记（`src/vault.ts:343`）。这条才是任务问的「注册时机有没有窗口」。
  - 我的探针在 `clearKnownSecrets()` 后重建 `Crane`，网关端口确实已脱敏，所以行为是对的，但仓库里没有测试守住它。
- **问题二：修复前的失败证据不针对泄露。**
  - `prefix-fail-bc22.txt` 里第 1 例在修复前失败的原因是 `crane.gateway.resetPools is not a function`。这是本轮新增的 API，跟泄露无关。
  - 我把这一行改成 `resetPools?.()` 后在 `58400e3` 上重跑，第 1 例确实因为泄露失败（`the upstream's explanation survives with the key replaced`）。结论没错，但证据要补。
- **修法**：
  - 加一例：在已有 `keys.json` 的 home 上 `clearKnownSecrets()` → `new Crane` → 两端口 401 回显，响应和文件里都没有明文；
  - 第 1 例的 `resetPools()` 改成不依赖新 API（或者在证据文件里注明上面这次重跑）。

### S-5 RB1-G2（插件 OAuth 凭据、provider-instance 凭据未登记）被登记为 H 风险后整体延后，需要编排方明确接受
- **问题**：
  - 审计 BC-22 原文的修法明确包含「号池/provider-instance/插件凭据每次解析出明文时 registerSecret」，以及「classify/PoolError 构造处按本次请求用到的 key 精确替换」这层兜底。本轮只做了 `keys.json`。
  - 登记写得是清楚的（`docs/architecture/TASKS.md` RB1-G2），但 high 级安全项留下一个 H 风险缺口进入 R8，属于范围决定，不是 Builder 能单方面定的。
- **建议**：
  - 由 Orchestrator 在合并前明确接受，并在 PENDING 里留一条；
  - 或者本轮先做低成本的部分：`PluginHost` 已有 `readAllSecrets()`（`src/plugins/host-worker.ts:180`），把其中的字符串值，以及 JSON 值里的 token 字段，也 `registerSecret`。

### S-6 BC-12 只修了一半：网关仍不执行 `expiresAt`、`keyModels`
- **审计原文**：BC-12 的现象里写了「`AccountPool.unusable()` 里的 `expiresAt`、`keyModels`、`maxImages` 这些规则，网关也一条都没用上」，建议导出 `usableFor(cfgId, model, now)` 公共判定。
- **本轮实际**：只把 `unsupportedUntil` 抽成共用判定（`src/pool-marks.ts:40`、`src/gateway/candidates.ts:59`）。
- **仍然存在的问题**：
  - `vault.expand` 会给槽位带上 `keyModels`、`expiresAt`，但 `src/gateway/` 里没有任何地方读它们；
  - 结果是限定模型的 Key、已过期的 Key 仍会被网关派单。
- **修法**：本轮不要求修，但要在 TASKS 里登记（建议 R8-08，与 D-28 一起），当前 RB1 节没有这一项。

---

## nit

- **N-1** `src/http-status.ts:37` 放了 `isPlainObject`，`src/store-guard.ts:11` 为了它依赖 HTTP 状态模块。存储守卫依赖 HTTP 模块方向别扭。建议把 `isPlainObject` 移到中立的 L0 工具，或直接内联。`store-guard.ts` 本身更适合放在 `fs/` 下，例如 `fs/store-guard.ts`，与 `fs/atomic.ts` 同组。
- **N-2** `import … from "./store-guard.ts"` 插在 `node:fs` 与 `node:os` / `node:path` 之间（`src/bots.ts:3`、`src/projects.ts:3`、`src/rooms.ts:21`）。不违反「不合并 import」，但打乱了「先 node: 内置、后本地」的分组。
- **N-3** BC-04 的第 1 例（`test/rb1-bc04-plugin-relogin.test.ts:41`）在测试里自己接线 `liftPluginAccount`，所以修复前它也通过（`prefix-fail.txt`：pass 1）。它测的是 helper 和真实 worker，不是引擎接线；引擎接线由第 2 例守住。PROGRESS 把它写成主回归测试，建议标注为「helper + 真实 worker」用例。
- **N-4** 修复前证据文件只保留了 `not ok` 行，没写怎么在修复前的源码上跑的。比如 bc01 第 3 例 import `gateway/errors.ts`，修复前这个模块不存在，它为什么算 pass？建议补一行方法说明，例如「哪些新模块拷进了修复前的源码树」。
- **N-5** 网关禁用 TTL 30 分钟（`src/gateway/candidates.ts:15`）意味着真正被吊销的 Key 每 30 分钟会被重试一次（每个槽位一次失败请求、一条账本失败记录）。这是合理的取舍，但应写进 PROGRESS 或文件头，并与 R8-08 统一冷却对齐。
- **N-6** `sharedPools`（`src/gateway/server.ts:117`）仍然只增不减。审计 BC-03 顺带提到给它设上限或在供应商变更时清理，本轮未处理，也未登记。
- **N-7** BC-13：`readBody` 收严后，其余没有 `status` 的内部异常仍以 500 回内部 TypeError 文本（审计建议的第二半）。归 R8-05 即可，建议在 RB1 节写一句。
- **N-8** BC-10：审计建议「启动时在 health 和 UI 里提示」，本轮只有 `console.error`。重启后 store 从空表开始，备份留在原处，用户看到的是数据「不见了」。建议登记一个 health 字段或 UI 提示任务。
- **N-9** BC-11：`currentDateLine()` 把 IANA 时区名和偏移发给上游模型（`src/runtimes/index.ts:86`）。这是审计给的格式，功能上没问题；如果在意隐私，可以只发偏移。`monthKey` 仍在 `usage.ts` 里单独实现，没进 `local-date.ts`，与「单一来源」的说法略有出入。
- **N-10** `scripts/arch-baseline.json` 中 RB1 的三条 raised 里，第三条（merge 重记）与前两条重复列出了 `rooms.ts`、`vault.ts`。可以接受，但以后降回时要注意别重复计数。

---

## 逐项核实（任务点名的问题）

### 每个 BC 是否修在根因上
| BC | 结论 | 依据 |
| --- | --- | --- |
| BC-01 | 根因已修 | 审计列出的四个写出口都已收口：`json()` 用 `writableJsonReply`（`src/server.ts:333-337`）；主 catch 用 `errorStatusOf`（`:3145`）；网关用 `writeGatewayError`（永不抛，写失败就 `res.destroy()`）；`streamError` 只认 400–599，厂商码放进 `vendorCode`。来源端也都收窄了：host-worker `:223/:345`、gateway 中间件 `:462`。`grep writeHead(` 已经没有直接接收变量状态码的地方（chatgpt.ts 回调页的 code 是常量）。 |
| BC-02 | 根因已修 | catch-all 兜底分支已删除；`providerServes` 是唯一判定，路由和 `/v1/models` 共用；instance 模型不再列出（RB1-G1 登记了相应的死字段）。未知模型 404 `model_not_found`，0 次上游请求，两端口、两协议的形状都有测试。 |
| BC-03 | 根因已修 | 禁用记录带上凭证身份和时间（`gatewayCredId`），身份变化或超过 TTL 即解除；`resetPoolHealth` 同时作用于角色池和网关池（`src/server.ts:1096-1097`）。sharedPools 无界增长见 N-6。 |
| BC-04 | 根因已修 | `onAccountSaved` 在 `"user"` 时调用 `liftPluginAccount`，对角色池和网关池做 `reset`，并写回 `pool-<role>.json`（`AccountPool.reset` 会 `saveState`），所以重启后不需要 fp 比对；`"refresh"` 不动。 |
| BC-10 | 解析失败的根因已修；有 S-1/S-2/S-3 三个缺口 | 损坏文件改名备份并拒绝写入，测试是真的（修复前 3 例失败：`expected 1 / actual 0` 备份数）。 |
| BC-11 | 根因已修 | `runtimes/index.ts` 和 `memory.ts` 都改用 `local-date.ts`；`src/` 里已经没有 `toISOString().slice(0,10)`。 |
| BC-12 | 部分修复 | `unsupported` 已经共用一个判定；`expiresAt`、`keyModels` 未修（S-6）。 |
| BC-13 | 根因已修 | `readBody` 统一拒绝非对象 body；需要非对象 body 的三条路由改用 `readJson`（见下）。 |
| BC-22 | 号池 Key 的登记机制正确；漏了 M-1 一个出口；读路径缺测试（S-4）；G2 需编排方决定（S-5） | 见下。 |
| BC-28 | 已修 | 新增规则 `\bcr[dg]_[A-Za-z0-9_-]{30,}`；`rememberTokenFp` 时 `registerSecret(token,"gateway")`。`ensureToken`、`rotateToken` 都会走到这里。 |

### BC-22 出口逐个核对
| 出口 | 状态 |
| --- | --- |
| 网关端口错误体 | ✅ `writeGatewayError` 用 `redactText`；探针确认重启后同样脱敏 |
| 主端口 `/v1/*` 错误体 | ✅ 主 catch 用 `redactText`（`src/server.ts:3149`）；`model_not_found` 走 `writeGatewayError` |
| SSE 错误事件（chat.completion.chunk / Anthropic `event: error` / `response.failed`） | ✅ `streamFailure` 原本就用 `redactText`（`src/gateway/server.ts:100`），现在已知值表里有了号池 Key，能生效 |
| usage 账本 | ✅ `usage.ts:106` 用 `redactLogText`；`classify` 里的 message 也先经 `redactLogText`，`disabled.reason` 同样受益 |
| 日志 | ✅ crash-guard 用 `redactLogText`；网关、主端口、accounts、providers 没有直接 `console.*` 上游文本 |
| 会话事件、`attempt_failed` | ✅ 走 `redactDeep`，与已知值表共用 |
| **主端口 `/api/pool/:pid/test`** | ❌ M-1 |
| 插件、provider-instance 凭据 | ⚠️ 已登记为 RB1-G2（S-5） |

**登记时机**：
- `ProviderVault.secrets()` 是所有读取路径的唯一入口：`expand`、`view`、`test`、`secret()` 都走 `readableSecrets()` 或 `secrets()`。上游请求前一定先经过 `expand` 或 `secret()` 读出 Key，所以「用 Key 之前就已登记」成立。
- 写入时也登记，Key 变更立即生效。
- 网关令牌与号池在同一个 `secrets/keys.json`，所以也会被登记。
- 唯一的窗口是不经过 vault、直接读 `keys.json` 的路径：`gateway/server.ts:165/183/204` 只读网关令牌，已单独登记；插件库属于 G2。
- 副作用我也查了：已知值会作为 `forbidValues` 进入子进程 env 过滤（`runtimes/external.ts:68`、`provider-instances.ts:725`）。号池 Key 原本就不该给子进程，网关令牌没有经 env 注入的地方，所以没有回归。

### BC-10 的 503 语义
- **正常首次启动**：不受影响。文件不存在返回 `missing`（bots/projects 在 `existsSync` 处提前返回），有对照测试；`rb1-bc10` 第 4 例和全量门禁都通过。
- **同进程并发写**：不受影响。各 store 都是同步写，`corrupt` 标记只在构造时设置一次。
- **跨进程**：有 S-2 的新风险。
- **拒绝写入的语义**：有 S-1 的不一致。
- **读失败**：S-3。
- 重载（`load()` 再次调用）时 `corrupt` 不清除，与「直到重启」的说明一致。

### BC-13 `readBody` 改严：调用点逐个核对
- `src/server.ts` 共 113 处 `readBody`/`readJson`，其中 4 处是 `readJson`：
  - `:354` 是 `readBody` 的实现；
  - `:447` channels webhook，任意 JSON，行为不变；
  - `:1542` 角色 duplicate，仍接受 `null`，有对照测试；
  - `:1770` 会话 fork。
- 其余 109 处改为拒绝非对象。我核对了所有客户端：
  - UI 的 `apiFetch`/`streamPostSSE`：所有 `JSON.stringify(<变量>)` 传的都是对象（patch/payload/target/appearance/body 等，`target` 的类型是 `{path}|{patch}`）；
  - Android `MainActivity.java`：全部是 `JSONObject`；
  - Electron `main.mjs`：没有 body。
- 原本带 `?? {}` 的路由，过去接受 `null` 后取空对象，现在 `null` 回 400。客户端从不发送 `null`，所以对现有调用方没有破坏。`.catch(() => ({}))` 的两处（`:2620/:2628/:3093`）把 400 吞成 `{}`，与过去等价。
- 空 body 仍读作 `{}`，有对照测试。

### BC-11 与 usage `dayKey` 的历史兼容
- `usage.ts` 的 `dayKey` 修复前就是本地日期（`getFullYear/getMonth/getDate`），`localDayKey` 是同一个算法。历史账本的日期键不变，完全兼容。
- 记忆条目只是新写入的日期改为本地，旧行不改；去重正则 `^- \d{4}-\d{2}-\d{2}\s+` 不受影响。
- 仓库里没有任何地方解析 `Current date:` 这一行。
- 审计里同类的 BC-25（`--since` 按 UTC）不在本轮范围，也没被误改。

### arch 上调与归层
- **三次 raised，共 19 条历史，RB1 占 3 条，我认可**：
  - bots +9、rooms +12、server +15、vault +3、gateway/server +1：与 diff 的实际增行逐项核对一致。我没发现压行或合并 import（新增名字加进同模块已有的 import 不算合并）。
  - gateway/server.ts 合并后是 1089，低于 RB1 前的 1091，已自动下调。
  - 第三条是合并后的重记，理由写清楚了，其中 server.ts 多出的 +1 来自 R8-06。
  - 降回的去处（R8-03/05/06）在 TASKS 里有登记。
- **归层合理**：
  - `http-status.ts`、`local-date.ts` 零依赖，放 L0 正确。
  - `store-guard.ts` 放 L0 可以接受（fs 原语加 503 错误形状），更好的位置见 N-1。
  - `pool-reset.ts` 运行时只依赖 `pool-marks.ts`（L1），对 `accounts.ts` 是 type-only 依赖，放 L2 合理，被 L3 `engine` 和 L4 `server` 向下调用。
  - 没有新增 knownViolations（仍是 22 条）。

### 缺口登记 RB1-G1 / G2 / RB1-14
- G1（`instances` 字段只写不读，L）和 RB1-14（BC-14 剩余错误形状，L → R8-10）登记得当，验收可执行。
- G2 写清楚了，但风险是 H，需要 S-5 那样的明确决定。
- 另外建议补登：S-6（BC-12 剩余部分）、N-6（sharedPools）、N-8（损坏提示）。

### 硬规则（HANDOFF 第三节）
- **数据格式只增可选字段**：✅
  - 网关错误体新增 `type/param/code/upstream_status`；主端口新增 `upstreamStatus`；均为新增字段。
  - `/v1/messages` 的 `model_not_found` 改为 Anthropic 形状，`error.message` 仍在。
  - `.corrupt-*` 是新增文件；`disabled.keyFp` 是已有的可选字段。
- **凭证不进日志和响应**：除 M-1 外 ✅。`store-guard` 只打印文件名。
- **UA**：本轮没有改动。✅
- **不压行、不合并 import**：✅（N-2 只是 import 顺序问题）。
- **测试只增不减、不弱化**：✅ 新增 26 例；`rl1-fix2-proxy-guard` 只加了 1 条断言；`test/` 下没有删除或改写任何既有断言。
- **arch 上调走 `--allow-raise --reason`**：✅ 已由本复审认可。

## 复审建议
- 只修 M-1：`server.ts:1083` 和 `pool-plugin-test.ts:39` 过 `redactText`，加 1 例测试。修完后由 Verifier 在新 head 上跑 test:core 即可，不需要重新审整轮。
- S-1 至 S-4 建议同一提交顺手修（都是几行，S-2 的修法正是审计原文的建议）。
- S-5、S-6 由编排方决定是否进 R8，并写进 TASKS/PENDING。

---

## 快审（修复后）

- 范围：`git diff 844d654..ec88402`（代码最后提交 fc4a8d9，ec88402 只改 TASKS）。
- 方式：只读审阅；单独跑了 `test/rb1-bc10-corrupt-store.test.ts` 和 `test/rb1-bc22-pool-key-redact.test.ts`，16/16 通过。
- 核对的证据：`logs/RB1/prefix-fail-fix.txt`，以及 `logs/RB1/fix/` 下的门禁日志：
  - core 合计 1140 = 1136 通过 / 0 失败 / 4 跳过；
  - arch OK，raised 共 20 条；
  - frozen 10+10 张，0 张不一致。

**结论：PASS-WITH-NITS**。M-1、S-1～S-6 都已修复或登记。下面的 should 不阻塞合并，补登进 TASKS 即可。

### 逐条

#### M-1 ✅
- `server.ts:1083` 和 `pool-plugin-test.ts:40` 都改为先 `redactText` 再截断，顺序正确：先截断的话，被切成半截的 Key 就匹配不上了。
- `server.ts:1083` 的 `resProbe.error` 兜底也走同一个 `redactText`。
- 新增两例测试，修前都失败：
  - 第 4 例的场景是重启后只靠读取路径登记，`{}` 和 `{all:true}` 两种请求都覆盖到；
  - 第 5 例覆盖插件账号路径。

#### S-1 ✅
**bots.ts**：12 处 `assertStoreWritable`，都放在改内存或写代理密钥之前。我逐个入口核对过：
- create 在 `bots.set` 和代理密钥写入之前；
- update 在第一处字段赋值之前，也在 `setProxyUrl` 之前；
- remove 在 `clearProxyUrl` 之前；
- 其余入口：reorder、setDefaultNetworkMode、grant/revokeWebPermission、syncFromRoles 的两个分支、setBotArkSourceDirectory、getMessages/clearMessages 的 lastActivity。

构造函数里的迁移 `save()` 在损坏时不会走到：此时表是空的，不会发生迁移。

**projects.ts**：create、update、remove 三个入口全覆盖。

**rooms.ts**：不需要再加。理由：
- `ThreadFlags.set` 和 `ThreadMarks.set` 修前就是先断言再改 `this.data`；
- 房间 meta 是每个房间一个文件，不走 `loadJsonStore`，不属于 BC-10 的单文件 store。

**测试**：第 5、6 例修前都失败。
- 覆盖了 create / setDefaultNetworkMode / reorder / remove（bots）和 create / remove（projects）。
- 其余入口在 store 损坏时表为空，会先 404，断言属于防御性的。这些入口没有单独测试，我认为可以接受。
- `syncFromRoles` 在 src 里没有调用方。

#### S-2 ✅
- threads.json 和 marks.json 改走 `writeJsonAtomic`，`writeFileSync` 的 import 随之删除，`writeJsonAtomic` 原本就在 import 里。
- 第 7 例用 inode 加硬链接作判据，比较扎实，修前在 threads.json 处失败。

#### S-3 ✅
- 现在只有 ENOENT 算文件不存在。其他读错误一律进入拒写状态，不改名，并 `console.error`。
- 第 8、9 例用 EISDIR 稳定复现，修前失败。
- 「备份名为 undefined」也有断言。

#### S-4 ✅
- 第 6 例走的是真实启动路径：先 `clearKnownSecrets`，再 `new Crane`，两个端口加上文件扫描。
- 修前在 58400e3 上失败。为兼容修前代码，只在副本里改了两处，仓库里的测试没改。
- 另做了变异检查：注释掉 `vault.ts` 读取路径的登记后，这一例失败，说明它确实守住了这条路径。

#### S-5 ✅（有 should）
- 启动、读出（`resolveScopedSecret`）、写入（登录 / 导入 / 后台刷新）三个时机都调用 `registerPluginSecrets`。
- 第 7 例修前失败，并带对照断言：label 和 email 不登记。

#### S-6 ✅
已登记为 RB1-G3，归 R8-08，验收可执行。

### provider-instance 不做（RB1-G2②）：理由成立
- `ProviderInstance` 记录里没有凭据字段。
- 令牌留在各个 CLI 自己的 profile 里；`provider-instances.ts:872` 写明「不复制、不读取令牌」。
- 为了登记脱敏而新增解析第三方凭据文件的代码，等于扩大凭据接触面，交给 ADR 定是对的。
- 风险从 H 降为 M 合理。

### arch：bots.ts 1096→1108 认可
- 新增 12 行，正好是 12 处断言；`wc -l` 为 1108，和基线一致。
- import 只是挪位置，净增 0。
- 没有压行，没有合并 import；raised 共 20 条。

### 硬规则
- 没有压行，没有合并 import。
- 测试只增不减，既有断言没有改动或删除。
- 凭证不进响应。

### should（不阻塞，补登进 RB1-G2① 的余项）

**SH-1：`CREDENTIAL_FIELD` 用的是白名单，按字段名判定，漏登和误登都有。**

漏登：常见 OAuth payload 里的裸字段名 `access`、`refresh`，以及 `jwt`、`pat`、`csrf`、`sig`，都不含白名单词根。例如 pi-ai 风格的 `{type, access, refresh, expires}` 就会整份不登记。

误登：
- 子串命中：`key` 会命中 `keyId`、`monkey`；`auth` 会命中 `author`、`authUrl`；`sid` 会命中 `side`、`inside`、`consider`。
- 凭据名父节点以下的所有字符串都会被登记，比如 `tokens.scope = "openid profile email"`、ISO 时间形式的 `expires_at`。

误登的后果是日志里过度替换，子进程 env 也会多擦一些值，安全上无害，但会误伤。

建议改为「payload 下所有字符串一律登记，只排除少量非秘密字段」，排除名单如 label / email / username / name / type / token_type / scope / expires* / *url。理由是 payload 按接口定义本身就是凭据。

### nits
- **N-11**：`PluginHost` 构造时会同步读取并解密 plugin-accounts.json。Windows 上这意味着启动时多一次 DPAPI PowerShell 子进程（之后有缓存）；其他系统只是一次 AES 解密。可以接受，记录一下。
- **N-12**：bots 的派生会话索引（`loadDerivedSessions` 用 `catch {}`，保存走 `saveDerivedSessions`）和 BC-10 是同一类缺口：索引坏了就当成空表，下一次保存会把它覆盖。它不在本轮 BC-10 的四个 store 里，建议并入 RB1-G5 / R8-06。
- **N-13**：`ProviderInstance.args?: string[]` 是用户可填的 CLI 参数，理论上可能带 `--api-key …`，目前没有登记。建议在 G2② 的说明里补一句。
