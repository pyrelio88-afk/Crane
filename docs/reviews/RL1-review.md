# RL1 独立复审（Reviewer）

- 范围：`git diff bc64344..rl1`（integration → rl1 head `4aadb86`）：`2264380`（#1 凭证锁定降级与按角色隔离、#2 插件相对路径、#3 鉴权≠model_not_found、#6 错误列表去重）和 `4aadb86`（「重置本机凭证库」）。共 18 个文件，+738/−40。
- 依据：SPEC §二、§三、§五、§六 清单 A–J；`docs/decisions/user-decisions.md`；`reports/LIVE-REPORT.md` bug #1/#2/#3/#6（#7 顺带修了）；`scripts/arch-baseline.json` 的 raised 记录；门禁日志 `/workspace/crane/logs/rl1-gates/`（我结束时还没跑完，见文末）。
- **找不到的依据**：rl1 分支（以及 integration、master、r2a）的 `docs/architecture/TASKS.md` 没有 RL1 条目，`PROGRESS.md` 末尾没有 RL1 节，也没有 #4/#5/#8 的登记（`git grep "RL1"` 在 docs 下 0 条；按 `凭证|credential|/v1/models|healthy|DPAPI` 也搜不到）。worktree 是干净的（`git status` 为空），所以不是没提交。见 S-3。
- 只读：全部用 `git show/diff/grep` 和读文件完成。没有 checkout，没有安装依赖，没有启动服务，也没有碰账号数据。唯一写入的就是本文件。

## VERDICT：PASS-WITH-NITS

硬规则没有 VIOLATION，也没有 blocker。#1、#2、#6 修得对，测试也扎实：拿合成的 DPAPI 信封跑 `new Crane`、跑网关 401、跑「写入仍然 fail-closed」，搬家后的 home 能找到插件，`../` 不能逃出 CRANE_HOME。重置凭证库有两步确认，备份不会覆盖，路径是固定名单加时间戳，不能被穿越，审计里也没有明文。

不过有 **6 条 should-fix**。按 SPEC §六，这些要在本轮修完，再交给新的 Reviewer 快速复审。最要紧的是 S-1 和 S-2，它们都在 #3「保存新凭证时清除标记」上：
- S-1：真实恢复路径是旧 handle 丢了，重新登录或导入后会拿到**新 handle**。这条路径上标记清不掉，LIVE 里已经被污染的 `pool-*.json` 仍然要等约 24h。
- S-2：OAuth 自动刷新 token 时也会把合法的 model_not_found 标记清掉。

## 我自己做的核实

1. **#1 启动路径。** `vault.expand` 和 `view` 改走 `readableSecrets()`（`src/vault.ts:345`、`:971`、`:1008`），锁定的 Key 保留为 `credentialLocked` 槽位（`:996`、`:1003`）。`resolveKey` 遇到这种槽位抛 401 + `config`（`src/accounts.ts:267-268`），classify 成 `config`（`accounts.ts:82`），所以账号不会休息，也不会被标记。`loadRoles` 加可选 `onRoleError`，坏角色跳过；一个角色都加载不出来时，仍然像原来一样抛错（`src/role.ts:473-496`）。`ensureToken`、`rotateToken` 遇到锁定分别抛 401、409，带 `code: "credentials_locked"`（`src/gateway/server.ts:160`、`:171`）。`/v1/*` 回 401 `auth_error/credentials_locked`（`:683-696`）。`start()` 遇到锁定不再退出（`:1047`）。写入还是 fail-closed：`writeSecrets` 先 `readSecrets`，测试也断言原信封逐字节不变（`test/rl1-live-recovery.test.ts` 第 1 例）。
2. **启动时还读哪些凭证库。** 我在 `src/` 里查了全部 `readSecrets(` 调用。channels、bots 的代理、bot-accounts、host-worker 都有 try/catch，或者只在运行时才读；chatgpt、hermes、room-mcp、bot-compute 只在运行时读。`new Crane` 不会再因为其它库锁定而失败。
3. **代理隔离。** Bot 的代理在锁定时 `getProxyUrl` 返回空，`proxy-acquire` 回 400，fail closed（`src/server.ts:2401-2404`、`:2771-2773`）。号池（vault）里，锁定状态下 `assignedPx` 会是空的（`vault.ts:967`、`:972`），槽位就不带 `proxyUrl`。但 `AccountConfig.proxyUrl` 在 `src/providers/**`、`src/accounts.ts` 里**根本没有读取方**（`git grep proxyUrl` 只命中 `types.ts`、`vault.ts`、Bot 相关和 `server.ts`）。所以本轮没有改变实际出口，不算违反硬规则，记为 N-9。这条连带暴露了一个范围外的问题，见文末。
4. **#2 相对路径。** `homeRel` 只给 CRANE_HOME 下的路径生成 `installRel`/`entryRel`（`src/plugins/registry.ts:617-621`）。`fromHomeRel` 拒绝绝对路径、盘符和任何一段 `..`，`\` 和 `/` 都按分隔符检查（`:623-626`）。旧字段 `installDir`/`entryPath` 照写，老版本 `sanitizeInstalled` 会忽略新字段，所以只是新增可选字段。fork 前先检查目录（`src/plugins/host-worker.ts:170-174`），得到 503 `plugin_missing` + `config`，`completeAccount` 也把 `config` 标记往外传（`:341-342`）。
5. **#3。** handle 不存在时改成 401 `credential_missing` + `config`（`host-worker.ts:142-146`），被 classify 成 `config`，不再写 `unsupported`。但「保存时清除」只按 `pluginId + handle` 匹配（`src/engine.ts:433-438`），见 S-1、S-2。
6. **#6。** 新增的 `turnErrorText`（`accounts.ts:133-136`）遇到 `exhausted` 时不再追加一遍列表，因为 `all accounts failed (tried …)` 里已经有了（`accounts.ts:787`）。engine 里那一处原地替换（`engine.ts:1595`）。全仓库只有这一处在拼列表。
7. **重置凭证库。** 必须带上 `RESET_CONFIRMATION`，否则 400；没有锁定的库则 409；有角色正在工作也 409（`src/security/credential-reset.ts:32-35`、`:51-52`）。备份目录名是 `locked-backup-<UTC 时间戳>`，同名就加 `-2`、`-3` 往下找，`mkdirSync` 不带 `recursive`（并发时会因 EEXIST 失败，不会覆盖），模式 0700。同一目录树内用 `renameSync` 搬，字节不变（`:38-44`）。文件名只来自固定名单 `CREDENTIAL_STORES`（`:14`），没有用户输入进入路径，不存在穿越。审计 `credentials_reset` 只记 `{backupDir, moved, by}`（`:54`）。路由和其它 `/api/pool` 写操作同一鉴权层级（`src/server.ts:826-827`），权限边界没变。UI 用 `ConfirmActionButton` 做两步确认，两步都是 danger 样式（`ui/src/components/LockedCredentialsReset.tsx:30-39`）。
8. **401 有没有泄露内部细节。** 返回的是固定的中文说明（`secret-store.ts:145` `LOCKED_CREDENTIALS`），没有路径、文件名、算法或异常栈。只是这个状态在校验 token 之前，对任何调用方都看得到，见 N-7。
9. **测试。** 新增 `test/rl1-live-recovery.test.ts`（10 例）、`test/rl1-credential-reset.test.ts`（3 例）、`ui/src/__tests__/rl1-credential-reset.test.tsx`、`rl1-pool-credential.test.tsx`，没有改或删任何旧测试。test:core 985 → **998**（994/0/4，+13，和新增数一致）。测试里的 `new Date("2026-11-30T07:15:00…Z")` 我按原始字节核对过，是合法 ISO 字符串。
10. **密钥扫描。** 在 diff 里搜 `sk-…{20,}`、`nvapi-`、`xai-`、JWT、`C:\Users\<名>`，0 条。测试只用 `sk-test-aaaa…` 这类假 Key 和假信封。

## 硬规则逐条（A）

| 规则 | 结论 | 证据 |
| --- | --- | --- |
| 数据格式只增可选字段，旧数据可读 | OK | `installed.json` 新增可选的 `installRel`/`entryRel`，绝对字段保留（`registry.ts:675-680`）；旧的纯绝对路径数据可读（`rl1-live-recovery` "old absolute-only entries still load"）；`/api/pool` 只多了 `credential`、`lockedCredentialStores` 两个字段；`pool-*.json` 格式没变；crane:/hebao:/botark: 没有触及 |
| 没有 UA 伪装、请求头改写、Magpie | OK | diff 里没有 UA 或请求头逻辑，也没有新增 Magpie 引用 |
| 账号隔离、代理隔离、权限边界不变 | OK（附 N-9） | 锁定的槽位以 `config` 失败，不发请求（`accounts.ts:267-268`）；Bot 代理 fail-closed（`server.ts:2402-2403`、`:2772-2773`）；插件凭证仍按 `pluginId:handle` 隔离（`host-worker.ts:142`）；重置路由和其它 pool 写操作同一鉴权 |
| 没有提交密钥或账号数据 | OK | 见核实 10 |
| 内部 id、数据目录、环境变量、存储键没改名 | OK | `secrets/*.json` 文件名、`GATEWAY_TOKEN_SECRET_KEY`、`~/.crane` 都没变；新目录 `secrets/locked-backup-*` 是新增的 |
| 没有重型依赖，新依赖有 ADR | OK | package.json 没变 |
| 冻结资产像素不变 | OK | diff 没碰 `ui/src/avatar/**`、`assets/brand-icons/**`、`brand-resolver.ts`、`BrandIcons.tsx`、`CraneBotAvatar.tsx`；没有新图标 |
| 图标只经 Icons.tsx 用 reicon-react | OK | 没有新增图标 import |
| 不得为行数上限压行或合并 import | OK（附 N-2） | 新增 import 各占一行；只有 `server.ts:822` 这一行原本就是超长单行，又往里加了内容，见 N-2 |
| 测试只增不减、不削弱 | OK | 只新增测试文件 |

## 清单 B–J

| 项 | 结论 | 说明 |
| --- | --- | --- |
| B 闭环 | OK（附 N-3） | 「容忍锁定地读凭证」现在有三种写法：`tryReadSecrets`（secret-store）、`ProviderVault.readableSecrets`（因为有 draft，单独又写了一份）、`PluginHost.readAllSecrets`（吞掉一切错误，旧写法）。不算只建不迁，但可以收成一个 |
| C Deletion Test | OK | `credential-reset.ts` 把锁定判定、备份命名、搬移、审计、繁忙检查封装在一起，是深模块；`pool-credential.ts` 有两个调用方，写了判定规则；`LockedCredentialsReset` 是独立组件。没有纯转发层 |
| D 依赖方向 | OK | `lint.log`：arch OK，环 src 10（不变）、ui 0，依赖方向违规 0，knip 0/143/191；`credential-reset.ts` 只 import 了 `AuditLog` 类型 |
| E 单一来源 | 有 nit | `LOCKED_CREDENTIALS` 只定义一份；`RESET_CONFIRMATION` 在 core（`credential-reset.ts:16`）和 UI（`LockedCredentialsReset.tsx:6`）各写一份字面量，没有测试互相核对（N-1）；凭证库名单只覆盖 10 个里的 3 个（S-6） |
| F 测试 | OK | +13 core、+2 个 ui 文件；新逻辑都有断言；没有改旧测试。缺两项断言：S-1 的新 handle 路径、S-2 的自动刷新不清标记 |
| G 可访问性 | OK | 触发和确认按钮有可读名称（`ariaLabel="重置本机凭证库"`）；「需重新登录」是可见文字加 `title`，没有只靠颜色表达 |
| H 视觉 | 待定 | 本轮没有截图（`/workspace/crane/shots/` 下没有 RL1 目录）。改动很小（两处胶囊 + 一条警示横幅），但按清单需要 Visual QA 单独出结论。横幅文案偏长，见 N-10 |
| I 性能 | should-fix | Windows 下凭证库锁定时，每次读都会同步起一个 PowerShell，见 S-5。包体：`index.css` 250.97 kB（R1i 修复后是 250.92，+0.05），`index.js` 66.74 kB，`QuotaConsoleModal` chunk 52.75 kB（没有基线可比） |
| J 可维护性 | 有问题 | raised 理由引用的任务号不对（S-4）；`roleLoadErrors` 只写不读（N-4）；测试头注释引用的 `PROGRESS.md RL1` 不存在（S-3） |

## 问题清单

### VIOLATION
无。

### blocker
无。

### should-fix（本轮修完）

**S-1 #3「保存新凭证时清除标记」在真实恢复路径上不生效。**
- 位置：`src/engine.ts:433-438`（按 `acc.handle === handle` 匹配）；`src/plugins/host-worker.ts:74-98`；`src/server.ts:925-940`；`src/vault.ts:842-849`；`src/accounts.ts:218-235`。
- 原因：LIVE 的场景是旧 handle 已经不在 `plugin-accounts.json` 里。重新登录（`server.ts:1461`）或重新导入（`server.ts:925`，带 fp 和 `keepExisting=true`，但旧条目已经没了）都会**生成新的 `ph_…`**。`onAccountSaved` 拿新 handle 去匹配，内存里槽位的 cfg 还是旧 handle，匹配不上。随后 `upsertPluginAccount` 按 fp 命中同一个 vault 账号，只换了 handle，账号 id 不变，所以槽位 id `${a.id}.${acct.id}` 也不变。`loadState` 按槽位 id 把旧的 `unsupported` 原样读回来。结果用户换机后已经被污染的 `pool-*.json`（LIVE 第 4 节明确提到）在重新登录后仍然会把 `auto` 跳过约 24h。
- 测试只覆盖了同 fp、旧条目还在、handle 复用的情况（`rl1-live-recovery` 第 8 例）。
- 建议：参照 `loadState` 里已有的「key 变了就自动解除 disabled」（`accounts.ts:232-233`），给 `unsupported` 也记上凭证身份（插件账号记 `pluginAccount.handle`，或者 fp）。加载时如果身份变了就丢弃标记；或者在 `upsertPluginAccount` 换 handle 时清掉该槽位的标记。再补一个测试：旧 handle 缺失 → 重新保存得到新 handle → `upsertPluginAccount` → 重建池 → `unsupported` 为空。

**S-2 OAuth 自动刷新 token 会清掉合法的 model_not_found 标记。**
- 位置：`src/plugins/host-worker.ts:294`（`invokeStream` 收到 `refreshedCreds` 后调 `updateAccountSecret`）→ `:108` `onAccountSaved` → `engine.ts:433-438` `clearUnsupported`（清空该账号**全部**标记）。
- 后果：每次后台续期 token 都会解除真正「不支持该模型」的标记，号池会反复去试不支持的模型。这和本轮「不把账号错误地拉黑」的目标相反，是新的行为回退。
- 建议：只在用户主动保存或登录时清（`saveAccountSecret` 的新建分支和覆盖分支，以及 HTTP 的 save/signin 路由），`updateAccountSecret` 不触发；或者给回调加一个 `reason` 参数，只有 `"user"` 时才清。补一个测试：带 `refreshedCreds` 的自动续期之后，`unsupported` 保持不变。

**S-3 RL1 的文档记录缺失。**
- 位置：rl1 分支的 `docs/architecture/TASKS.md`、`PROGRESS.md`；`test/rl1-live-recovery.test.ts:1` 和 `test/rl1-credential-reset.test.ts:1` 都写着「见 docs/architecture/PROGRESS.md RL1」，但这一节不存在。
- 后果：任务说明里「#4/#5/#8 已登记 TASKS」在分支上找不到依据。LIVE #7（网关 token）本轮其实修了，也没记下来。
- 建议：TASKS 加 RL1 条目（#1/#2/#3/#6/#7 已完成，附提交号），把 #4（额度/健康失真）、#5（`/v1/models` 与路由不一致）、#8（跨机凭证导出）以及本复审的 N-4/N-6/S-6（如果延后）登记为任务；PROGRESS 补 RL1 节（范围、实现、门禁数量、raised 说明）。

**S-4 raised 理由引用的后续轮次不对。**
- 位置：`scripts/arch-baseline.json:489`、`:502`，两处都写「拆分随 R1-35 / R8 服务端模块边界」。
- 问题：R1-35 是 R1d 遗留的头像和 token 像素中性 nit（`TASKS.md:42`），和这些文件无关。`QuotaConsoleModal` 的拆分是 **R6-04**，不是 R8。服务端各文件对应的任务也应该写清楚：`server.ts` → R8-03，`engine.ts` → R8-04，`vault.ts`、`gateway/server.ts` → R8-12。`accounts.ts`（819）、`role.ts`（908）、`plugins/registry.ts`（909）都在 1000 行以下，R8-12 现在的名单没包括它们，需要补一条任务，或者在 R8-12 里写明。
- 建议：两条 reason 都改成逐文件写对应任务号（行数不用改），TASKS 里同步补上。

**S-5 Windows 下凭证库锁定时，每次读都会同步起一个 PowerShell，阻塞事件循环。**
- 位置：`src/security/secret-store.ts:41-66`（`dpapi` 用 `spawnSync`，timeout 30s；`dpapiCache` 只缓存**成功**的结果，`:131-134`）。本轮新增或变多的读取点：`vault.view` 现在每个 provider 都读一次（`vault.ts:1008`，原来只有绑了代理才读）；`expand` 每个角色 × 每个 provider 读一次（`:967`、`:971`）；`GET /api/pool` 还要调 `credentialStates`（`host-worker.ts:111-114`）和 `lockedCredentialStores`（3 个库，`credential-reset.ts:19-24`）；`/v1/*` 每个请求 `verifyToken` → `tryReadSecrets`（`gateway/server.ts:160`）。
- 后果：#1 要解决的正是「换系统账号 / DPAPI 出错」。在 Windows 上，这种情况下每次解密失败都要起一次 PowerShell（每次约几百毫秒）。20 个 provider 的 `/api/pool` 就是 20 多次同步子进程，启动时角色 × provider 次数更多，界面会卡住。这一点是我读代码推出来的，没有在 Windows 上实测。
- 建议：在 `readSecrets`（或 `tryReadSecrets`）里加负缓存，键为 `(file, size, mtimeMs)` 或原始信封哈希，同一份信封锁定一次后直接返回 locked；或者每次 `views()`、`expand` 批次只读一次再往下传。补一个测试：锁定时连续读 N 次，只解密一次（可以 stub `spawnSync` 或计数）。

**S-6 「重置本机凭证库」只覆盖 10 个凭证库里的 3 个。**
- 位置：`src/security/credential-reset.ts:14`。
- 问题：同一个 home 下还有 `channels.json`、`bot-account-credentials.json`、`bot-account-proxies.json`、`bot-runtime-credentials.json`、`chatgpt.json`、`hermes-bots.json`、`room-mcp.json`（`git grep '"secrets", "'`）。它们在别的机器上同样是 DPAPI 信封，同样无法写入。用户重置后仍然不能重新登录 ChatGPT、不能重填频道 token 或 Bot 账号凭证，而 UI 只会列出那 3 个库。
- 建议：凭证库名单由一个地方导出（例如 `secret-store.ts` 导出 `CREDENTIAL_STORE_FILES`，各模块从这里取文件名），重置和 `lockedCredentialStores` 都用这份全量名单；或者至少把其余库登记进 TASKS，并在横幅里写明「只重置号池/插件/Bot 代理」。补测试：锁定 `chatgpt.json` 时也会被列出和备份。

### nit（可进任务池）

- **N-1** `RESET_CONFIRMATION` 有两份字面量（`src/security/credential-reset.ts:16`、`ui/src/components/LockedCredentialsReset.tsx:6`）。UI 不能 import 带 `node:fs` 的模块，可以加一个测试读取两边源码、断言值相同，或者放进一个无依赖的共享常量文件。
- **N-2** `src/server.ts:822` 的 `views` 原本就是一整行超长代码，这次又在行内加了 `const cred = …` 和 `credential` 字段。不算新的压行，但建议这类逻辑等 R8-03 拆路由时展开，不要继续往这一行里堆。
- **N-3** 三种「容忍锁定地读凭证」写法（`vault.ts:345-351`、`secret-store.ts:151-157`、`host-worker.ts:65-67`）。`readableSecrets` 可以复用 `tryReadSecrets` 的判定，只保留 draft 分支。
- **N-4** `Crane.roleLoadErrors`（`engine.ts:332`、`:694`）只在测试里读，API 和 UI 都没有暴露（LIVE #1 建议③「启动时给出明确提示」）。审计里有 `role_load_failed`，但用户看不到哪个角色被跳过了。建议在 `/api/roles` 或 health 里返回，或者登记 TASKS。
- **N-5** `fromHomeRel`（`registry.ts:623-626`）允许 CRANE_HOME 下任意路径，比如 `secrets/…`，没有限制在 `plugins/` 里。旧的绝对字段本来就能指向任何地方，所以没有新增能力；但既然新字段只用来定位插件，建议要求以 `plugins/` 开头。
- **N-6** 旧的 `installed.json` 只有 Windows 绝对路径（LIVE 用户手里正是这种数据），本轮没有按 `plugins/imported/<basename>` 重新定位（LIVE #2 的兼容建议），只给了清楚的「请重装」提示。需要在原机器用新版本写一次，或者重装。建议登记 TASKS。
- **N-7** 网关在校验调用方 token **之前**就返回 `credentials_locked`（`gateway/server.ts:683-690`），未鉴权的调用方也能知道「本机凭证库被锁」。文案里没有敏感细节，可以接受。另外，重置后网关 token 会重新生成，横幅（`LockedCredentialsReset.tsx:7-8`）没有提示外部客户端要换 token。
- **N-8** 重置时，如果 `refreshPools()`（`credential-reset.ts:55`）抛错，文件已经搬走、审计也写了，接口却返回 500。建议对 refresh 做 try/catch，返回 200 加 `refreshError`。
- **N-9** 锁定或重置以后，vault 里 `proxiesRedacted`、`proxyBindings` 的元数据还在，但原始代理表读不到了：`view` 仍然显示「已配置代理」，`expand` 的槽位却不带 `proxyUrl`（`vault.ts:967`、`:972`、`:1008-1011`）。现在 `proxyUrl` 没有读取方，所以没有实际影响；一旦把代理接进模型请求，这里会变成 fail-open。建议在有 `proxiesRedacted` 但读不到原始代理时，把槽位标为 `config` 失败（「代理需要重新填写」）。
- **N-10** 横幅文案（`LockedCredentialsReset.tsx:7-8`）是一整段解释，和 SPEC §四「不要解释性文案」有冲突。破坏性操作需要说明，这可以理解，但可以缩成一句（「旧凭证会备份到 secrets/locked-backup-…，之后需重新登录」）。
- **N-11** 重置入口只在 Code 算力舱的「API 渠道」页。插件账号显示「需重新登录」的其它地方（插件商店、Bot 模式的算力舱）没有入口，也没有指向这里。

## raised 逐条判定（`scripts/arch-baseline.json` 新增两条，共 8 个文件 9 项）

我把每个文件 bc64344 和 rl1 的行数（`git show … | wc -l`）和 diff 逐行对过：

| 文件 | 行数 | 增加 | 增加的内容 | 合理 | 压行 | 理由里的后续轮次 |
| --- | --- | --- | --- | --- | --- | --- |
| `src/accounts.ts` | 802→819 | +17 | import 1、`turnErrorText` 6、`clearUnsupported` 8、`resolveKey` 锁定分支 2 | 合理 | 无 | 写的是「R1-35 / R8」，**不对**；应补任务（R8-12 名单里没有它），见 S-4 |
| `src/engine.ts` | 3232→3243 | +11 | `roleLoadErrors` 2、`onAccountSaved` 接线 7、reload 隔离 +3，错误拼接 −1 | 合理（`roleLoadErrors` 没有读取方，N-4） | 无 | 应为 **R8-04** |
| `src/gateway/server.ts` | 1069→1080 | +11 | 锁定时 401 分支约 10 行、ensureToken 注释 1 行；`start` 改了一行，没有增加行数 | 合理 | 无（`:1047` 的单行 try/catch 和原来的写法一致） | 应为 **R8-12** |
| `src/plugins/registry.ts` | 893→909 | +16 | `homeRel`/`fromHomeRel` 11、sanitize 1、save 4 | 合理 | 无 | 应补任务（不到 1000 行，R8-12 没覆盖） |
| `src/role.ts` | 895→908 | +13 | JSDoc 4、按角色隔离的循环 | 合理 | 无 | 应补任务 |
| `src/vault.ts` | 1020→1034 | +14 | `readableSecrets` 8、调用点 | 合理 | 无 | 应为 **R8-12** |
| `src/server.ts` | 3233→3237 | +4 | import 1、注释 1、路由 2 | 合理 | 在已有超长单行上又加了内容（N-2），不算新的压行 | 应为 **R8-03** |
| `ui/src/components/QuotaConsoleModal.tsx` | 2080→2083→2085 | +3、+2 | import 2、Key 胶囊 1、provider 胶囊 1、横幅挂载 1 | 合理，逻辑都放在 `pool-credential.ts` 和 `LockedCredentialsReset.tsx` 两个新文件里 | 无 | 写的是 R8，**不对**；应为 **R6-04（拆分 QuotaConsoleModal）** |

结论：9 项增长都是必要逻辑，没有发现为了压行数而合并 import 或挤代码。两条 reason 里的「R1-35 / R8」都要按上表逐文件改写（S-4）。`arch` 显示 raised 一共 7 条（原有 5 条加本轮 2 条），和分支一致。

## 截图结论（Visual QA）
本轮没有提交截图。「需重新登录」胶囊（亮/暗）和锁定横幅（亮/暗、窄宽）需要 Visual QA 单独出结论，本复审不判定。

## 发布包需要排除的文件
- `test/rl1-live-recovery.test.ts`、`test/rl1-credential-reset.test.ts`、`ui/src/__tests__/rl1-*.test.tsx`：测试文件，含假 Key 和假 DPAPI 信封，按惯例不进发布包。
- `docs/reviews/RL1-review.md`（本文件）。
- 运行时目录 `~/.crane/secrets/locked-backup-*/`（重置后才出现，存的是加密的旧凭证）不在仓库里。打包脚本**绝不能**从开发机的 `~/.crane` 收集任何文件。LIVE 的现场 `/tmp/crane-live/**` 和 `/workspace/crane/logs/**` 同样不能进包。
- 本轮没有新增需要排除的仓库内资源。

## 门禁
`/workspace/crane/logs/rl1-gates/summary.txt`（我结束时）：build:ui rc=0，typecheck rc=0，lint（含 arch）rc=0，ui typecheck rc=0，test:core rc=0（**998 = 994 pass / 0 fail / 4 skipped**，比 merge-r1i 的 985 多 13）。**test:ui 还在跑**，那一项由 Verifier 另行核对数量和退出码（基线 625 = 624 + 1 skipped，应 ≥ 625 加上本轮新增的用例）。`test:frozen` 没有看到日志，由 Verifier 核对。

## 范围外发现（给 Orchestrator）
- **号池代理没有用在模型请求上。** `vault.expand` 给槽位分配了 `proxyUrl`（`vault.ts:968`、`:993`、`:1000`；`types.ts:107`「Dedicated 1-to-1 proxy URL」），但 `src/providers/**`、`src/accounts.ts` 和 `src/net/**` 里都没有读取 `proxyUrl` 的地方。如果这是真的，那么 API Key 和插件账号「1:1 代理」在出口上从来没有生效，而 UI 显示的是已分配代理。这会影响代理隔离，建议单独开一条高优先级任务去核实（可以并入 R6-08「账号隔离与代理隔离契约测试」）。这个问题在 RL1 之前就存在，和本轮无关。

## 修复复审

- 范围：`git diff 57dc566..8b2d416`（`6e75267`、`66a8c89`、`4d7f25d`、`ed893f0`、`8b2d416`），共 22 个文件，+681/−67。下文行号都指 `8b2d416`。
- 只读：全部用 `git show/diff/grep` 和读门禁日志完成。没有 checkout，没有安装依赖，没有起服务，也没有碰账号数据。唯一写入的是本节，没有提交。
- 门禁：`/workspace/crane/logs/RL1-fix/summary.txt` 和 `rc-*` 全部 rc=0。core 我按 9 块日志的 `# tests` 逐块相加，得 **1010 = 1006 / 0 fail / 4 skip**（998 → 1010，+12：`rl1-fix-marks` 4 例，`rl1-fix-secrets` 8 例，日志里都有 `ok`）。ui 我按 14 块的 `Tests` 相加，得 **631 = 630 + 1 skip**（625 + rl1 两个 ui 文件 4 例 + `rl1-fix-proxy-lost` 2 例）。frozen 20/20 一致。旧测试只改了两个文件的头注释，没有删减或削弱任何断言。

### VERDICT：PASS-WITH-NITS

S-1 到 S-6，以及 N-1、N-5、N-7 都真正修好了，新测试是真实断言，并且做过反向验证（PROGRESS 有记录）。硬规则没有 VIOLATION。

N-9 只修了一半：fail closed 只加在 `AccountPool.run` 里，网关 `/v1/*` 和两个测试入口仍然会对 `proxyUnavailable` 的槽位发请求；可 UI 和文档却写着「不会直连」。这条记为 **R-1（should-fix）**。它没有改变实际出口：`proxyUrl` 本来就没有接线，见 R6-08a。但它让一条安全承诺在网关这条主路径上不成立。改动很小，修完再做一次快速核对即可。

### 逐条判定

| 项 | 结论 | 证据 |
| --- | --- | --- |
| S-1 换 handle 后标记仍在 | **已修** | `SlotState.unsupportedCred?`（`src/accounts.ts:111`）：model_not_found 时记下凭证身份 `pluginId:handle`（`:476`）；`loadState` 发现身份不同就丢弃（`:237`），`clearUnsupported` 同时清掉身份（`:259`）。LIVE 里没有 `unsupportedCred` 的旧标记，靠 `changePool` 收尾时的 `reboundPluginAccounts(before, after)` 清除，并写回 `pool-*.json`（`src/engine.ts:840-841`，`src/pool-marks.ts:24-34`）。唯一能把插件账号写进号池的入口是导入（`src/server.ts:926`），它走的就是 `changePool`。**旧数据兼容**：字段可选，没有这个字段时条件不成立，旧标记照旧生效（`:237` 先判 `slot.st.unsupportedCred &&`）；非插件槽位写入的是 `undefined`，JSON 会省略这个字段；老版本读到它只会原样保留，没有副作用。测试 `rl1-fix-marks` 前 3 例覆盖了真实路径：旧 handle 丢失 → 重新导入拿到新 handle → 槽位 id 不变 → 内存和落盘都清空 → 重启后仍为空。 |
| S-2 自动续期清标记 | **已修** | `onAccountSaved(pluginId, handle, reason)`（`src/plugins/host-worker.ts:60`）：两处保存传 `"user"`（`:90`、`:100`），`updateAccountSecret` 传 `"refresh"`（`:112`）；engine 遇到非 `"user"` 直接 return（`src/engine.ts:435-436`）。全仓库只有 `invokeStream` 的 `refreshedCreds` 会调 `updateAccountSecret`。测试第 4 例用真实插件 worker 回传 `refreshedCreds`，断言 token 已经写入而标记保留，之后用户重新保存时标记被清掉。 |
| S-3 文档 | **已修** | PROGRESS 新增「RL1 实测凭证 bug」节（范围、提交表、数据格式、验收、范围外核实、延后项）；TASKS 新增 RL1-01…17、R6-08a、R8-14；两个测试的头注释指向的节现在都存在。 |
| S-4 raised 理由 | **已修** | 两条合成一条，逐文件写明任务号：accounts/role/registry → R8-14（新登记，`TASKS.md:172`），engine → R8-04，vault、gateway/server → R8-12，server → R8-03，QuotaConsoleModal → R6-04，任务号与内容都对得上。行数我按 `wc -l` 逐个核对过（bc64344 → 8b2d416）：802→830、895→908、893→912、3232→3246、1020→1038、1069→1091、3233→3237、2080→2086，和 `items` 一致。raised 总数为 **6**（5 条旧的加 1 条 RL1）。**没有压行**：新增的 `if (strictPin) { index++; break; } continue;`（`accounts.ts:705`）照搬同一函数里 `:714`、`:721`、`:726` 的既有写法；import 各占一行。 |
| S-5 DPAPI 负缓存 | **已修** | 只有 PowerShell 正常运行、退出码非 0 时才抛 `DpapiRefused`（`secret-store.ts:80`）。spawn 错误、超时（`result.error`）、被信号终止（`status === null`）都按临时错误处理，不缓存。缓存键是「文件 + 原始信封字节」，60 s 后重试（`:24`、`:123`）。字节一变就失效（`:125` 处 delete 后重解），文件不存在时也删除条目（ENOENT 分支）。**内存**：最多 16 条，单条信封不超过 1 MB，满了按插入顺序淘汰（`:25-29`），成功和失败共用这个上限，不会泄漏。失败条目只存固定的错误文案，不含 stdout/stderr。测试 2 例用计数的假 `spawnSync`：13 次读取只起 1 次 PowerShell；改了字节、删掉文件、过了 61 s 都会各重解一次；ETIMEDOUT 不缓存。 |
| S-6 全部凭证库 | **已修** | `CREDENTIAL_STORE_FILES` 共 10 个（`secret-store.ts:168-171`），`lockedCredentialStores` 和重置都只用它（`credential-reset.ts:17-22`、`:31`）。我另外 grep 了全部 `readSecrets`/`writeSecrets` 的调用方（13 个文件），它们打开的库都在这份名单里。**防穿越**：文件名只来自常量；备份目录名只由时间戳生成，`mkdirSync` 不带 recursive；没有用户输入进入路径。测试一例扫描 `src/` 防止漏登记，另一例断言 9 个锁定库逐字节备份、可读的库和名单外的文件都不动、同一秒内重置两次不覆盖。 |
| N-1 确认常量单一来源 | **已修** | `src/security/reset-confirmation.ts`（无依赖），core 和 UI 都 import 它（`LockedCredentialsReset.tsx:5`），测试断言两边都没有字面量。附带 nit 见 R-3。 |
| N-5 相对路径限 `plugins/` | **已修** | 写入时第一段必须是 `plugins`（`registry.ts:618-622`），读取时要求 `parts[0] === "plugins"` 且至少两段，`..`、绝对路径、盘符仍然拒绝（`:624-629`）。不合格就回落到旧的绝对字段，所以旧数据行为不变。有测试。 |
| N-7 网关 token | **已修** | 新文件 `src/gateway/token.ts`：`presentedToken`、`tokenFingerprint`（sha256 hex）、`presentsToken`（`timingSafeEqual`，两边都是 32 字节）。`gateway.json` 新增可选 `tokenFp`：加载时必须匹配 `/^[0-9a-f]{64}$/` 才收（`gateway/server.ts:149`）；只在 `ensureToken`、`rotateToken` 拿到 token 后写入，值不同时才落盘（`:166`、`:170`、`:173-177`、`:185`）。`status()` 不返回它，`updateConfig` 也不能设置它，文件权限 0600。**不泄露 token**：存的是 24 字节随机 token 的 sha256，不可逆，测试也断言 `gateway.json` 里不含 token 原文。锁定时，只有出示本网关 token 的调用方拿到 `credentials_locked`，其他人拿到的是普通 401（`:697`）。**旧数据**：没有 `tokenFp` 的 home（LIVE 恰好是这种）对任何 `crg_` 开头的 token 都说明锁定（`token.ts:26`）。这比修复前（对所有人说明）更窄，没有回退，见 R-4。 |
| N-9 丢失代理不直连 | **部分修复** → R-1 | 号池这一侧正确：`vault.expand` 在「配置了代理但读不到」时标记 `proxyUnavailable`（`vault.ts:968`、`:974`、`:995`、`:1002`），`AccountPool.run` 遇到就按 config 失败，不发请求（`accounts.ts:702-706`）；视图 `proxyCredential` 和 UI「需重新填写代理」也有测试。但网关不走这条路，见 R-1。 |

### 问题清单

**VIOLATION**：无。**blocker**：无。

**should-fix**

- **R-1 网关 `/v1/*` 和两个测试入口不认 `proxyUnavailable`，与「不会直连」的承诺不符。**
  - 位置：网关自己遍历槽位后直接调 `pluginHost.completeAccount`，或者 `makeProvider(slot.cfg, key).complete`（`src/gateway/server.ts:586`、`:624-630`），过滤条件只有 `disabled`；`Crane.testAccounts`（`src/engine.ts:3213-3228`）；`POST /api/pool/:id/test` 的插件账号分支（`src/server.ts:1024-1031`）。
  - 后果：这三处对读不到代理的槽位照样发请求。`PROXY_UNAVAILABLE` 的文案（「在此之前该账号不会被使用」）、UI 胶囊的 title（「不会直连」，`ui/src/lib/pool-credential.ts`）、PROGRESS 和 TASKS RL1-09 都写的是 fail closed，在网关这条主路径上不成立。现在没有实际回退，因为 `proxyUrl` 从未接到出口（R6-08a）。但 R6-08a 接线时，很容易漏掉这几处。
  - 建议：网关构建 `ordered` 时把 `proxyUnavailable` 的槽位当作 config 失败跳过；如果全部被跳过，返回 401/503 加 `PROXY_UNAVAILABLE`。`testAccounts` 和 `/test` 路由同样返回 config 行。最好在 `accounts.ts` 导出一个 `slotBlockedReason(cfg)` 给三处共用。补一个测试：网关请求只命中丢失代理的渠道时，假上游计数为 0。如果本轮不修，至少要把 UI、文案、PROGRESS 收窄成「Crane 角色不会使用」，并把这三处写进 R6-08a 的验收。

**nit**

- **R-2** `unsupportedCred` 每个槽位只有一个值，记录的是最后一次 model_not_found 时的身份（`accounts.ts:476`）。同一槽位如果先在 handle A 下标记模型 X，换到 handle B 后又标记 Y，X 也会被算在 B 名下。实际上换 handle 时会经过 rebound 清除，所以这只是理论上的情况，可以留着不改。
- **R-3** `LockedCredentialsReset.tsx:5` 是 UI 第一次从 `src/` **值导入**（其余 3 处都是 `import type`）。`reset-confirmation.ts` 现在无依赖，没有问题；但没有测试约束它一直保持无依赖。建议在 N-1 的测试里断言这个文件不含 `import`。
- **R-4** 旧 home 没有 `tokenFp` 时，锁定状态仍会告诉任何 `crg_` 开头的调用方。LIVE 的旧数据正是这种情况，而且锁定时 `ensureToken` 先抛错，不会补写指纹。文案里没有敏感信息，可以接受；PROGRESS「数据格式」一节已经写明。
- **R-5** `rememberTokenFp` 让 `verifyToken` 第一次可能写一次 `gateway.json`（`gateway/server.ts:173-177`）。如果 home 是只读的，这次写入抛错，原来能成功的鉴权会变成 500。建议 try/catch，指纹写不进去也不影响鉴权。
- **R-6** `vault.view` 在算 `proxyCredential` 时又调了一次 `readProxies`（`vault.ts:1014`），可以复用上一行 `pxByFp` 的读取结果。有 S-5 缓存，代价可以忽略。

### 新引入问题检查
- 没有新依赖，`package.json` 没变。冻结资产和图标没有动，frozen 20/20 一致。diff 里搜 `sk-…{20,}`、`nvapi-`、`xai-`、JWT、`C:\Users\`，除了 `sk-test-` 假 Key 外 0 条。
- 数据格式只增加了可选字段：`pool-*.json` 的 `unsupportedCred?`、`gateway.json` 的 `tokenFp?`、`/api/pool` 的 `proxyCredential`。内部 id、文件名、环境变量都没改名。
- 除 R-1 外没有发现行为回退。

### 结论
S-1…S-6、N-1、N-5、N-7 可以关闭；N-9 修复 R-1 后关闭。R-2…R-6 可以进 RL1 的 nit 任务池（建议并进 RL1-11 或 RL1-15，或新开一个号）。R-1 修完后，只需要核对那几处网关和测试入口，以及新增的测试。

## 第二次修复复审

- 范围：`git diff ba76909..bcdcdb0`（单提交 `bcdcdb0`），13 个文件，+375/−43。行号均指 `bcdcdb0`。
- 只读：只用了 `git show/diff/grep` 和门禁日志，没有 checkout、装依赖、起服务，也没碰账号数据。唯一写入的是本节，没有提交。
- 门禁：`/workspace/crane/logs/RL1-fix2/` 里 6 个 `rc-*` 全为 0。core 1015 = 1011 pass / 0 fail / 4 skip（1010 + 5，新增 5 例在 `core-q-r1.log` 里是 ok 108–112）；ui 631 不变；frozen 20/20。arch：src 环 10、ui 环 0、knip 0/143/191、依赖方向违规 0，和上一轮 `RL1-fix/arch.log` 完全一致，**没有新环**，新导出也没有一个是死导出。
- 测试只增不减：`test/` 的 diff 只有新文件 `rl1-fix2-proxy-guard.test.ts`（+193），删除 0 行。

### VERDICT：PASS-WITH-NITS

R-1 修好了。网关 `/v1/*`、`Crane.testAccounts`、`POST /api/pool/:id/test` 插件分支，加上原有的 `AccountPool.run`，四个入口都调用同一个判定 `slotBlockedReason`。被拦下的槽位按 config 处理，0 请求，也不惩罚槽位。R-3、R-5、R-6 也都修好了。硬规则没有 VIOLATION，也没有 blocker 或 should-fix，只剩下面 4 条 nit。

### 逐条判定

| 项 | 结论 | 证据 |
| --- | --- | --- |
| R-1 网关 `/v1/*` | **已修** | `gateway/server.ts:580` 改调 `orderGatewayCandidates`。它先去掉 disabled 的槽位，再用 `slotBlockedReason` 分出 `blocked`；就绪和冷却中的排序原样搬过来（`candidates.ts:27-40`），没有改变行为。被拦的槽位只记一笔账，`status:"config"`、`latencyMs:0`（`server.ts:582-584`），不进 `ordered`，所以不会走到 `completeAccount`/`makeProvider`（`:626`、`:629`），也不会 `penalize`。全部被拦时返回 `noUsableCandidateError` → 503，message 用 `PROXY_UNAVAILABLE`。候选来自 `vault.expand`，`pxLost` 时 accounts 和 keys 都会带上 `proxyUnavailable`（`vault.ts:972-1001`）。网关里另一条「没登记 Vault 账号的插件」直通路径（`:507` 起）没有号池代理配置，不在范围内。 |
| R-1 `testAccounts` | **已修** | `engine.ts:3221`：Magpie 停用的判定优先，其次是 `slotBlockedReason`，两者共用一个 config 行分支，`latencyMs:0`，并 `continue`。 |
| R-1 `/api/pool/:id/test` 插件分支 | **已修** | 整段原样搬到 `pool-plugin-test.ts`（模型、超时、截断 200 都没变），只在前面加了一处判定。判定读的是 `vault.view` 账号行上的 `proxyUnavailable`。这个字段在 `view` 里的条件是 `pxState ∈ {locked, missing}`，和 `expand` 的 `pxLost`（读不到任何代理 URL）等价：locked 时 `readableSecrets` 返回 `{}`，所以 `readProxies` 为空。插件账号不会带 `credentialLocked`，因此两个来源给出的结论相同。 |
| 共用一处检查 | **成立** | `PROXY_UNAVAILABLE` 在 `src/` 里现在只被 `pool-guard.ts` import；原来 accounts 里的内联判定已经删掉。「锁定的 Key 优先报『需重新登录』」这条优先级也只写在 `pool-guard.ts:20` 这一处。 |
| 503 不泄露内部细节 | **成立** | 响应体是顶层 handler 的 `{error:{message}}`（`server.ts:1063`），message 是固定文案「专属代理地址无法在本机读取…不会被使用」，不含代理 URL、主机、槽位 id 或文件路径。槽位 id 只进本地账本。 |
| 新可选字段 `proxyUnavailable` 兼容 | **成立** | 只出现在 `/api/pool` 及导入、PATCH 返回的视图里（`vault.view` 的 5 个调用方都只用于 JSON 响应，不落盘）。代理可读时这个字段不存在（测试断言是 `undefined`），UI 没改，老客户端忽略它即可。没有改名，持久化格式没变。 |
| R-3 | **已修** | 守护测试会拦下静态 import、动态 import、require 和 `export … from`，正则覆盖了 `export * from`。 |
| R-5 | **已修** | `token.ts` 的 `rememberTokenFingerprint`：先改内存，`save()` 抛错就吞掉，鉴权照常继续。测试用「`gateway.json` 是目录」模拟写失败（root 下也能复现）：正确 token 拿到 200，错误 token 拿到 401，恢复后下一次 `updateConfig` 会把指纹写盘。 |
| R-6 | **已修** | `vault.view` 只读一次代理表。`pxByFp` 不再要求先有 `proxyBindings`，但 `assignedProxy` 仍以 `proxyBindings[a.id]` 为前提，所以输出不变。 |
| R-2 | **已登记** | TASKS RL1-20，验收标准写明了，可以接受。 |

### Deletion Test

- `src/pool-guard.ts`（23 行，一个函数）：**通过**。删掉它，条件和「锁定优先」就得在 4 处各写一遍，而 R-1 恰恰要求收成一处。它很浅，但它是唯一的判定点，不是转发层。
- `src/gateway/candidates.ts`：**通过**。它承载了从 `gateway/server.ts` 搬出来的真逻辑（过滤、分拣、排序、选 503 文案），是纯函数，泛型保留了调用方的类型。拆出来确实有守住行数的考虑，但职责单一，内聚。
- `src/pool-plugin-test.ts`：**勉强通过**。它是一个完整的「插件账号连通测试」用例（判定 + 请求 + 结果形状），依赖用 `Pick<>` 收窄后可以单独测。主要动机是行数（`server.ts` 3237→3224），不过这不是纯转发：判定和请求在同一处，路由里只剩一次调用。
- 依赖方向：三者都只依赖 `secret-store`/`types`/`vault`（类型）/`plugins/host-worker`（类型），被 `accounts`/`engine`/`server`/`gateway/server` 依赖。arch 日志里环数没变、违规为 0。

### raised 核对

用 `wc -l` 对比 ba76909 → bcdcdb0：accounts 830→832，engine 3246→3249，server 3237→3224，gateway/server 1091→1091，vault 1038→1038，和 `arch-baseline.json` 的 items 及 reason 一致。

- accounts +2：import 拆成两行，判定从「两行条件」改成「`const blocked` + `if`」。
- engine +3：import、注释、`refused` 变量各一行。

`if (strictPin) { index++; break; } continue;` 是上一轮已经核对过的同函数既有写法，这次没有新的压行，也没有合并 import。raised 共 7 条，理由都写了对应的任务号（R8-14、R8-04），**合理**。

### 测试质量

R-1 三例都先做正向对照：代理可读时，同一路径确实打到计数假上游或插件宿主（`hits`/`calls` 为 1）。然后真实重置凭证库，让代理丢失，再断言假上游和插件宿主都是 0 次。网关这一例覆盖了 `local/m`、`plugin:…/m`、`auto` 三种模型写法，并断言 503 和 message；accounts test 这一例还断言槽位没被惩罚。PROGRESS 记录了反向验证（只回退 `src/` 时，R-1 三例和 R-5 都会失败）。断言是真实的。

### 问题清单

**VIOLATION**：无。**blocker**：无。**should-fix**：无。

**nit**

- **F-1 `code: "proxy_unavailable"` 在 HTTP 上看不到。** `noUsableCandidateError` 往 Error 上挂了 `code`（`candidates.ts:44`），但网关顶层 handler 只序列化 `message` 和 `outcome`（`gateway/server.ts:1063`）。客户端收到的是不带 code 的 503，而 PROGRESS「第二次修复」和 TASKS RL1-18 写的是「503 + `code: "proxy_unavailable"`」，测试也没有断言 code。两种改法任选：在 handler 里按白名单输出 `code`（只放这种固定枚举值，不会泄露东西），补一条断言；或者把 `code` 和文档里的这句删掉。
- **F-2 `slotBlockedReason(slot: object | undefined)` 类型太宽。** 任何对象都能传进来，字段名写错或传错对象都会静默返回 `undefined`，也就是放行，fail open。建议参数写成 `Partial<{ proxyUnavailable: boolean; credentialLocked: boolean }>`，或者给 `AccountConfig` 和视图账号行加上这两个可选字段，让 TS 去约束调用方。
- **F-3 同一谓词在 `vault.ts` 里推导了两次**：`expand` 里的 `pxLost` 和 `view` 里的 `pxState !== "present"`，现在两者等价，R-1 第 3 例也同时断言了两边。以后改其中一处，容易漏掉另一处。可以抽成一个私有方法 `proxyLost(p, secrets)`，两边共用。
- **F-4 R-1 范围之外还有直连路径，建议写进 R6-08a 的验收。** `POST /api/pool/:id/test` 的 Key/keyless 分支（Key 探测和 `completionFallback` 里的 `makeProvider(...).complete`，`server.ts:1043-1063`）仍然会对「代理丢失」的渠道直接发探测请求。上一轮 R-1 只点了插件分支，这一处是我上轮漏掉的，不算本次修复的回退。这是用户主动点的连通测试，而且 `proxyUrl` 本来就没接线（R6-08a），所以现在出口没有任何变化；但它和「该账号不会被使用」这句文案不完全一致。建议 R6-08a 接线时把这个分支，以及模型列表、额度探测这类按 Key 直接打上游的路径，一起纳入 `pool-guard` 的检查，或者至少在 RL1-18 的备注里写明「连通测试的 Key 分支不在范围内」。

### 新引入问题检查

- 没有新依赖，`package.json` 没变。冻结资产和图标没动。diff 里的凭证只有假代理 `http://user:pw@127.0.0.1:3128` 和假 handle `ph_000000000000bbbb`，没有真实 Key、token 或本机路径。
- 数据格式只新增了视图里的可选字段 `proxyUnavailable`。`gateway.json` 的 `tokenFp` 写入时机没变，只是失败时不再抛错。
- 没发现行为回退：网关候选排序是等价搬移，插件连通测试是原样搬移，`vault.view` 输出不变。

### 结论

R-1、R-3、R-5、R-6 关闭，N-9 随 R-1 一起关闭。F-1…F-4 可以并进 RL1-20 或 RL1-15，F-4 建议写进 R6-08a 的验收。可以进 Verifier → 合并 integration。
