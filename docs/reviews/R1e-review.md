# R1e 复审（R1-33 冻结截图门禁偶发差异修复）

- Reviewer：独立、全新上下文、只读。范围 `git diff b82482d..56d02fb`（6 个文件，+117/−6）。
- 输入：ADR-0003 新增的“偶发差异的根因与修复”、`/workspace/crane/logs/R1e/`（summary.txt、frozen/summary.txt、frozen/mutation.log、frozen/attempt1/）、SPEC §二/§三/§六，以及 `node_modules/playwright-core/lib/{server/clock.js,generated/clockSource.js}`（1.49.1）源码。
- 复跑：本 Reviewer 跑了 1 次 `npm run test:frozen -- --out=/tmp/r1e-review-frozen`（loadavg ≈5），**rc=0，20/20 OK**，Chromium 131.0.6778.33，没有出现“第 N 次才得到一致截图”的提示。
- `git status` 干净；`git diff b82482d..56d02fb -- ui/src scripts/frozen/baseline.linux-arm64.json package.json package-lock.json` 为空。

## VERDICT：PASS-WITH-NITS

根因论证与 Playwright 1.49.1 源码、修复代码和日志三方一致。修复是确定性的：没有容差，没有重采基线，基线 JSON 与 ui/src 零改动，并有 0/1000 断言兜底。有 1 条 should-fix（只改文档），另有几条 nit。

---

## 根因核对（重点 1）

逐条对照了 `clockSource.js`（generated，1.49.1）：

| ADR 论断 | 源码证据 | 结论 |
|---|---|---|
| rAF 落在 16 ms 网格 | `getTimeToNextFrame(){ return 16 - this._now.ticks % 16 }`，rAF 用这个值作 delay | 一致 |
| install+pauseAt 在新文档重放时把 δ 加到 ticks | `_replayLogOnce`：`if (!isPaused && lastLogTime !== -1) this._advanceNow(ticks + (time - lastLogTime))`。install 条目之后还没暂停，所以到 pauseAt 条目时加上 Node 侧 `Date.now()` 的差 δ；`server/clock.js` 里每个 API 都用 `addInitScript(log(type, Date.now(), …))` 记日志 | 一致 |
| 只 pauseAt 时 ticks0=0 | 首条日志 `lastLogTime=-1` 不推进；pauseAt 让 `isPaused=true`；末尾 `if (!isPaused …)` 不补真实时间 | 一致 |
| 第二条路径：首次调用前“跟随真实时间” | `inject()` 末尾 `controller.resume()`，这时日志还空 → `_innerResume` 启动真实时间计时器，`callAt = ticks+100` → 约 100 ms 后 `_runTo(ticks+sinceLastSync)`。重放里的 pauseAt 只 `_innerSetTime`，不回退 ticks | 一致，与 attempt1 的 `实际 101`（`frozen/attempt1/run-1.log:9`）吻合 |
| 修复后相位落在旧基线那一支 | ticks0=0：首帧 16、末帧 992，引擎 t = 1/60 + 0.976。δ mod 16 < 8（如 δ=5）时首帧 16+…、末帧 floor16(1005)=992，帧数相同；δ mod 16 ≥ 8 时末帧 1008，多一帧 | 一致；基线不需重采，有道理 |

另外两项也已确认：
- 引擎（`ui/src/avatar/idleEngine.ts:513,535`）在减弱动效的睡眠路径用 `Date.now()` 差值。假时钟不是 fixed time，`Date.now` 跟着 ticks 走，所以是确定的。
- IO 在 `attachAvatar`（`idleEngine.ts:566-573`）挂载时同步 `observe`，早于 `__harnessMounted`。所以“新建观察者等首次回调，即可保证引擎的初始回调也已送达”这个前提成立：引擎的观察者先创建、先 observe，Blink 同一文档在同一次更新里按创建顺序计算并送达。

“掩盖”检查：没有容差、没有改 Chromium 参数、没有改 DPR、没有重采基线。`captureStable` 也不是挑图：它要求连续两次字节一致，不收敛就 rc=2，见下文。

## capture.mjs 逻辑（重点 2）

- `capture.mjs:128-129`：先 `pauseAt`，后 `ctx.addInitScript(() => performance.now())`。`page.clock` 是 context 级（`_installIfNeeded` / `log` 都走 `browserContext.addInitScript`），和 `ctx.addInitScript` 同一个列表、按加入顺序执行。所以顺序是：时钟源 → pauseAt 日志 → 同步 `performance.now()` 触发重放，早于任何任务，真实时间计时器没有机会触发。正确。
- `:147-151`：推进前断言 `ticks0 === 0`，推进后断言 `ticks1 === 1000`（`_runTo` 会 `Math.ceil(to)` 并 `_advanceNow(to)`，正常时严格等于 1000）。抛错后由 `run.mjs:50-52` 统一走 `fail()`，即 `process.exit(2)`，确为 rc=2。
- **“两次截图停在同一错误相位也会一致”**：`captureStable` 本身确实挡不住这种情况。但错误相位只可能来自时钟起点不对或推进量不对，这两者都被 0/1000 断言在截图前拦下（attempt1 正是这样被拦的）。剩下的变量是 IO 迟到，由 `:146` 的等待覆盖。所以不会误放行。
- 无限等待：`captureStable` 最多 5 次；mount 轮询最多 300×100 ms；`locator.screenshot` 有默认 30 s 超时。**唯一没有上限的是 `:146` 的 IO 等待**（`page.evaluate` 不超时），见 N2。按规范，`observe()` 后一定会有一次初始通知，headless 页面也一直在渲染，所以实际风险低。

## Playwright 内部行为的脆弱性（重点 3）

- 版本已锁精确值：`package.json:38` `"playwright": "1.49.1"`，lock 里 playwright / playwright-core 都是 1.49.1。ADR-0003 第 35 行写明“精确版本”。
- 修复依赖 `_replayLogOnce` 和 `inject()→resume()` 这两处私有语义。代码层面已用 0/1000 断言把语义变化转成 rc=2，不会悄悄漂移。**但 ADR 没有明确写“升级 Playwright（及其 Chromium）时须复核 R1-33 的修复、重跑稳定性循环”**，只有第 71 行一句“防止 Playwright 升级后语义变化悄悄带回相位漂移”。见 S1。

## 测试（重点 4）

`test/frozen-stable.test.ts` 4 例都有真实断言：
1. 前两次相同即接受：断言返回字节、`attempts=2`，并断言 `shoot` 只调了 2 次（没有多拍）。
2. 先变后收敛：断言返回的是收敛后的那张，不是第一张，`attempts=4`。
3. 长度不同、字节不同都不算一致：两种情况都覆盖到了。
4. 不收敛时抛错，并断言恰好拍了 3 次；`max<2` 时抛错。

test:core 从 977 增加到 981（`logs/R1e/summary.txt`）。没有覆盖默认 `max=5` 的情况（N4）。`capture.mjs` 的断言靠 attempt1 的真实拦截证明有效（`frozen/attempt1/run-1.log:9`），这是集成层面的证据，不是单元测试，可以接受。

## 复杂度（重点 5）

`scripts/frozen/stable.ts` 共 17 行，是纯函数，能单测，也说明了封装的是什么（重拍直到收敛，不收敛就失败），通过 Deletion Test。必要性：根因消除后它是防御性的（这次复跑和 10 次循环里都没有触发 >2 次）。代价是每张图多拍一次（20 次截图，耗时可忽略），换来的是“截图时页面仍在变”会变成显式的 rc=2，而不是偶发 DIFF。保留合理。`capture.mjs` 为 170 行，净增约 25 行，大部分是说明根因的注释。

---

## 审查清单 A–J

**A. 硬规则**
- 数据格式只增可选字段：N/A（没有改数据格式）。
- 无 UA 伪装 / 请求头改写 / Magpie：OK（diff 不涉及）。
- 账号、代理隔离与权限边界：N/A。
- 没有提交密钥或账号数据：OK。截图和日志都写在仓库外（`/workspace/crane/shots`、`logs`），diff 里没有二进制。
- 内部 id、数据目录、环境变量、存储键没有改名：OK。
- 没有引入重型依赖：OK。没有新依赖（`package.json` / lock 零改动）；`stable.ts` 只用标准库。
- 冻结资产像素不变：**OK**。`ui/src/**` 与 `baseline.linux-arm64.json` 零 diff；10 次循环全部 20/20（`logs/R1e/frozen/summary.txt`），本次复跑 20/20；反例 cx+1 后 8 张 DIFF、rc=1，恢复后 20/20（`frozen/mutation.log`）。

**B. 闭环**：OK。旧的 `install + pauseAt + runFor(1000)` 已整体替换（`capture.mjs:128-151`），没有残留旧路径；截图写盘改为 `captureStable` + `writeFileSync`（`:157-159`），没有并存的旧调用。

**C. Deletion Test**：OK。新增一层 `captureStable`（`scripts/frozen/stable.ts:8-17`），文件头注释写明封装了什么，不是纯转发。

**D. 依赖方向**：OK。`scripts/frozen/capture.mjs → scripts/frozen/stable.ts`，同目录、单向，不涉及 src/ui；arch 门禁 rc=0（lint / typecheck 汇总见 `logs/R1e/summary.txt`）。

**E. 单一来源**：OK，但有小瑕疵：推进量收进 `ADVANCE_MS`（`capture.mjs:21`），pauseAt 与 runFor 共用；关于墙钟时刻的说明有误，见 N1。

**F. 测试**：OK。数量增加（977→981 pass），没有改动或删除既有测试，新逻辑有带断言的单测；`test:ui` 562/561 不变。

**G. 可访问性**：N/A（只改开发门禁 harness）。

**H. 视觉**：N/A（没有 UI 改动）。冻结资产截图结论：20/20 与基线一致（`/tmp/r1e-review-frozen/`，以及 Builder 的 `/workspace/crane/shots/R1e/loop-{1..10}`）。

**I. 性能**：N/A（对产品没有影响）。门禁耗时：每张图多一次截图，可忽略；10 次循环耗时 103–269 s，主要受并发负载影响。

**J. 可维护性**：OK。注释说明了根因；没有调试代码或 TODO。命名清楚。

---

## 问题清单

### blocker
无。

### should-fix
- **S1** `docs/adr/0003-playwright-frozen-screenshot-test.md:71`（或在“修复”一节末尾加一行）：要明确写出“本修复依赖 playwright-core 1.49.1 `generated/clockSource.js` 的 `_replayLogOnce` 与 `inject()` 末尾 `resume()` 两处内部行为；升级 Playwright 时必须复核这两处，并重跑 ≥10 次 `test:frozen`（含负载）。0/1000 断言只把语义变化转成 rc=2，不替代复核。”只需改文档。

### nit
- **N1** `scripts/frozen/capture.mjs:20` 与 ADR `:71`“墙钟截图时刻仍是 T0+1000”：按 `_replayLogOnce` 的逻辑，重放里的 pauseAt 是 `_innerSetTime(T0+1000)`（ticks=0），之后 `runFor(1000)` 时 `_advanceNow` 会同时推进墙钟，所以截图时刻的墙钟其实是 **T0+2000**。旧写法也一样（install→T0，pauseAt→T0+1000，runFor→+1000），所以“与旧基线相同”的结论成立，只是数值写错了。另外第 20 行注释里的“T1”没有定义。建议改成“页面在墙钟 T0+1000 / performance.now()=0 时暂停，推进 1000 ms 后截图（墙钟 T0+2000，与 R0 相同）”。此条为代码阅读推断，没有运行验证。
- **N2** `scripts/frozen/capture.mjs:146`：IO 等待没有超时，`page.evaluate` 可能无限挂起。建议在 Node 侧用 `Promise.race` 加一个 10 s 超时，超时就 throw（走 rc=2）。注意不要在页面内用 `setTimeout`，那个已被假时钟接管。
- **N3** `scripts/frozen/capture.mjs:146`：IO 等待依赖“同一文档的观察者按创建顺序在同一次更新里送达”这一 Blink 行为。这个前提合理，但没有断言。可以考虑在 ADR 里注明这也属于升级复核项（可并入 S1）。
- **N4** `test/frozen-stable.test.ts:31-35`：没有覆盖默认 `max=5`，即不传 max 时恰好拍 5 次后抛错。补一行即可。
- **N5** `docs/architecture/PROGRESS.md`（R1e 节）写“第 8–10 次……loadavg 10.6–13.5”。`loop.sh` 的 loadavg 是在启动加压的瞬间读的，不是运行期间的值，表述可以弱化成“启动时 loadavg”。

## 发布包需要排除的文件
无新增。`scripts/frozen/stable.ts`、`test/frozen-stable.test.ts` 都在已有的开发目录，不在 Electron `files` / `extraResources` / `desktop/build.mjs` COPY 中（ADR-0003 第 35 行的口径不变）。

---

## 修复复审（R1e-fix）

- Reviewer：全新上下文，只读。范围 `git diff 56d02fb..4e3e361`（4 个文件，+39/−6：ADR-0003、PROGRESS、`scripts/frozen/capture.mjs`、`test/frozen-stable.test.ts`）。日志：`/workspace/crane/logs/R1e-fix/`（summary.txt、frozen/f1.log、f2.log、n1.log）。
- 复跑：`node --experimental-strip-types --no-warnings --test test/frozen-stable.test.ts`（与 `test:core` 同一方式）→ **5/5 pass**，0.2 s。本轮没有复跑 `test:frozen`，这项依据 f1/f2 日志。
- 另做了一个 Node 最小模拟，复现与 `capture.mjs` 相同的 `Promise.race` + `finally clearTimeout` 结构，结果见下文 IO 超时一节。
- `git diff 56d02fb..4e3e361 -- ui/src scripts/frozen/baseline.linux-arm64.json package.json package-lock.json` 为空；`b82482d..4e3e361` 范围内这两处也为空。工作区只有本文件未跟踪。

### 逐项核对
| 项 | 结论 | 依据 |
|---|---|---|
| S1 | **已修复** | ADR「修复」节新增“升级复核（必做）”。三项依赖都写到了：`clockSource.js` 的 `_replayLogOnce`（未暂停时加 Node 侧 `Date.now()` 差；pauseAt 之后不补真实时间）、`inject()` 末尾的 `controller.resume()`、Blink 同文档 IO 按创建顺序送达。覆盖范围写明“Playwright 及捆绑 Chromium”。验收写明“负载下 ≥10 次 `test:frozen`，全部 20/20”。也写明“0/1000 断言与 IO 超时不替代复核”。条目完整。 |
| N1 | **已修复** | `capture.mjs:20-21` 与 ADR 第 1 条统一为：暂停在墙钟 T0+1000、`performance.now()`=0，推进后墙钟 T0+2000、`performance.now()`=1000，“T1”已删。n1.log 四个上下文都打印 `Date.now()-T0=2000 perf=1000`，与注释一致。临时打印已删除（`grep TMPN1 scripts/` 无结果）。 |
| N2 | **已修复，实现正确** | 见下文“IO 超时”一节。 |
| N3 | **已修复** | 已并入 S1。超时报错文案也指向“ADR-0003 升级复核项”。 |
| N4 | **已修复，测试真实** | 新增用例不传 max，`shoot` 每次返回不同字节（`Uint8Array.of(n++)`）。断言抛出 `/连续 5 次截图两两不同/`（与 `stable.ts` 文案一致），并断言 `n === 5`，即恰好拍 5 次，不多不少。改掉默认值或循环边界都会失败。 |
| N5 | **已修复** | PROGRESS 已改为“加压启动时读数 loadavg 10.6–13.5，非运行期间值”。 |

### IO 超时（N2）实现核对
- **成功路径**：`ioTimer` 在 Promise 执行器里同步赋值，早于 `await`。`finally { clearTimeout(ioTimer) }` 在成功、失败两条路径都会执行，定时器不会残留。模拟中成功路径 0.1 s 退出（超时设为 5 s），说明定时器确实被清除，进程不会被挂住。
- **超时路径**：抛错，经 `capture` 的 `finally`（`browser?.close()`、`server.close()`、清理构建目录）传到 `run.mjs:51` 的 `catch`，再到 `fail()`、`process.exit(2)`，结果 **rc=2**。
- **落败的 `page.evaluate` 之后被 close 拒绝**：`Promise.race` 已给它挂上处理函数，所以不会触发 unhandledRejection。若触发，Node 默认会以 rc=1 退出，这会混淆 DIFF 与工具失败。模拟中让落败 Promise 之后再 reject，没有触发 unhandledRejection。
- 页面内没有使用 `setTimeout`（已被假时钟接管），上限放在 Node 侧，用的是真实时间，这样做是对的。10 s 远大于正常耗时，不会误报。

### 日志
- summary.txt：六项门禁 rc=0；test:core 982（978 pass / 4 skipped，+1，与新增 1 例吻合）；test:ui 562（561 pass / 1 skipped，75 文件，不变）。
- f1.log、f2.log：各 20/20 OK、rc=0，没有“第 N 次才一致”的提示，Chromium 131.0.6778.33。`f2-killed-by-tool-timeout.log` 停在截图等待阶段，原因是外部工具超时杀掉进程，不是 harness 失败；已按记录重跑（f2.log）。
- n1.log 末尾没有 `rc=` 行（f1/f2 有），但 20/20 OK 且 0 张不一致，不影响结论。

### 审查清单 A–J（只看增量）
- **A. 硬规则**：OK。没有新依赖，`package*.json` 零 diff；没有密钥；冻结资产 `ui/src`、基线 JSON 零改动，修复后 2 次 20/20。
- **B. 闭环**：OK。IO 等待原地替换，没有并存的旧写法。
- **C. Deletion Test**：OK。没有新增抽象层，`IO_TIMEOUT_MS` 是有名常量。
- **D. 依赖方向**：OK。没有新增 import。
- **E. 单一来源**：OK。墙钟时刻的说明在注释、ADR、PROGRESS 三处一致（T0+2000），并且有实测佐证。
- **F. 测试**：OK。+1 例真实断言，既有测试没有改动；test:core 981→982。
- **G. 可访问性**：N/A。
- **H. 视觉**：N/A。冻结截图 20/20×2 与基线一致。
- **I. 性能**：N/A。成功路径只多一个定时器，用完即清。
- **J. 可维护性**：OK。注释说明了为什么在 Node 侧计时，超时报错信息可定位；调试打印已清除，没有 TODO。

### 新问题
无 blocker，无 should-fix。
- nit（可不修）：N1 的 T0+2000 只能靠一次性的临时打印证实（n1.log），代码里没有常驻断言。现有 `ticks1 === 1000` 断言已能兜住推进量，所以不必新增。

## VERDICT（R1e-fix）：PASS
S1 与 N1–N5 全部按复审意见落实。IO 超时实现正确：定时器清除、不挂进程、超时 rc=2、没有 unhandledRejection。新测试真实，`test/frozen-stable.test.ts` 单跑 5/5 通过。`ui/src` 与基线 JSON 零改动，没有引入新问题。
