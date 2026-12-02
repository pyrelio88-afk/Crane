# R1g 独立复审（Reviewer）

- 范围：`git diff r1c-pass..b3ca863`（`84e75e3` R1-14、`79be95f` R1-27、`dc8259e` R1-28、`2a024f1`/`b3ca863` 只改文档）。
- 依据：SPEC §二/§三/§五/§六（清单 A–J）；TASKS R1-14、R1-27、R1-28、R1-35；MAP §3.2；PROGRESS「R1g」节；`/workspace/crane/logs/R1g/summary.txt`；`/workspace/crane/logs/R1g/idleEngine-equivalence.ts`；`/workspace/crane/shots/R1g/DIFF.md`。
- 只读。没有运行 npm ci/install，没有启动服务，没有读取账号目录或 ~/.crane。

## VERDICT：PASS-WITH-NITS

没有 blocker，硬规则全部 OK，冻结资产像素零差。有 2 条 should-fix，按 SPEC 必须在本轮修完：S-1 冻结文件删空行压行数，S-2 头像包络的范围要写成可执行的契约。修完后交给新的 Reviewer 快速复审。

## 我自己做的核实

1. **引擎等价（重新跑）。** 在 `/tmp/r1geq` 用 `git show r1c-pass:` 和 `git show b3ca863:` 分别导出 `ui/src/avatar/idleEngine.ts`，存为 old.ts / new.ts（两份不同：`cmp` 在第 112 行开始不同，非空行 533 对 542）。用 `node --experimental-transform-types eq.ts` 跑 Builder 的脚本，输出 `identical DOM writes: 1138542`，和 PROGRESS 的数字一致。
2. **脚本确实有鉴别力（变异测试）。** 把 `BODY_MOTION` 的 14 个常量逐个改动约 1%（exhale、widthRatio、liftRatio、asleepGain、blinkSquish、talkSquash、pivotPct、think/drowsy/asleep/hoverLean/look 倾角、fidget 最小/最大角），每一次脚本都报 `DIFF`。所以它比较的是两份引擎，而且 14 个常量都在脚本覆盖的路径上（包括打瞌睡、说话、悬停、小动作）。
3. **单文件测试。** 分别单独跑了 `r18-avatar-svg-edge`（3/3）、`av1-avatar-containment`（19/19）、`r1-27-theme-single-source`（3/3），全部通过。
4. **包络探针（用 /tmp 的 vitest 配置，没有改仓库）。** 用引擎常量计算 2% 内缩的最差值：
   - 稳态包络（呼吸 × 思考摆动），最差的是 flower@30px = 2.05%。
   - 再叠加说话挤压 ±1.5%：flower@30 = 0.73%，star@30 = 1.66%。
   - 说话和眨眼挤压同时叠加：flower@30 = −0.17%，star@30 = 0.77%，drop@30 = 1.82%，clover@30 = 1.94%，flower@56 = 1.58%。
   
   这些数字和 Builder 在 PROGRESS 延后项里写的一致（flower@56 我算出 1.58%，Builder 写 1.64%，差别在采样方式）。

## 硬规则逐条（A）

| 规则 | 结论 | 证据 |
| --- | --- | --- |
| 数据格式只增可选字段，旧数据可读 | OK | 没有动持久化格式。`lib/types/bot.ts` 由原文件 git mv 而来，只改了第 1 行的 import 路径 |
| 没有 UA 伪装、请求头改写、Magpie | OK | diff 里没有 |
| 账号、代理隔离和权限边界不变 | OK | 没有触及 |
| 没有提交密钥或账号数据 | OK | 45 个文件全是源码和文档 |
| id、数据目录、环境变量、存储键没改名 | OK | 主题仍是 `applyThemeToDocument(theme,{persist:false})`，存储键没动 |
| 没有引入重型依赖 | OK | package.json 没变 |
| 冻结资产像素不变 | OK | 引擎 DOM 写入逐字节相同（上面第 1、2 条）；`test:frozen` 20 张比对 0 张不一致（`logs/R1g/test-frozen.log`）；`shots/R1g` 18/18 逐像素一致，`diff.json` 为 `{}` |

## 清单 A–J

**A 硬规则：OK**（见上表）。

**B 闭环：OK。**
- `useResolvedTheme` 的三个读者（`CraneBotAvatar.tsx:442`、`BotAppearanceModal.tsx:56`、`BotRosterSidebar.tsx:140`）都已改读 store，hook 已删除。`BrandIcons.tsx` 原来转发它的那一行也删了，typecheck 通过，说明没有遗留调用方。
- `modes/bot/types.ts` 已不存在，21 处 import 都改了路径，没有留转发文件。
- `scheduleDelete`/`undoDelete` 只有一个生产调用方（`BotRosterSidebar.tsx:1727`），已改为传入 host。

**C Deletion Test：OK。**
- `DeleteHost`（`lib/deferred-delete.ts:8-11`）是依赖注入的接口，不是转发层。它把 lib 和 store 解开了。
- `watchSystemTheme`（`lib/appearance.ts:31-36`）把空 window、无 matchMedia、退订这三种情况封装在一个函数里，是 App 唯一的入口。
- `BODY_MOTION` 是常量表，不是抽象层。
- 没有新的纯转发层。

**D 依赖方向：OK。**
- `arch-final.log`：依赖方向违规 0，`knownViolations: []`。环：src 10 个（基线原有），ui 0 个。
- `.dependency-cruiser.cjs` 的 diff 只改了第 3 行注释，规则没有放宽。
- `test/arch-gate.test.ts` 的真实代码用例改为断言 `[]`，规则本身仍由同一文件里的夹具用例覆盖（人为制造的反向边、A1 放行、src 环）。
- `lib/types/bot.ts` 只依赖 `lib/bot-appearance.ts`（lib → lib），没有让 lib 依赖 modes。它放在 Bot 领域的数据形状里，被 components、modes/agent、modes/bot 共同使用。这符合 `ui ← features ← modes` 的方向，也和规则 `.dependency-cruiser.cjs:47` 的说明「共享类型下沉到 lib/」一致。整体移动而不是拆分，也是对的：只是类型，没有运行时代码，留在 modes 下会让 components 和 agent 必须反向依赖。

**E 单一来源：OK。**
- `matchMedia("(prefers-color-scheme: dark)")` 在 TS 里只剩 `lib/appearance.ts:21` 一处。CSS 里的 `tokens.css:109 @media (prefers-color-scheme)` 属于样式层，不在 D-17 范围内。
- 订阅只有 App 里的 `watchSystemTheme`（`App.tsx:194`）一处；所有读者读的都是 `store.resolvedTheme`。
- 主题渲染等价性：
  - 首帧：store 的初值是 `resolveEffectiveTheme(initialThemePref)`（`app-store.ts:217`），旧 hook 的初值是 `matchMedia().matches` 加上 store.theme。两者来源相同，结果一样。
  - 测试或 SSR 环境没有 matchMedia 时，两者都得到 `"light"`。
  - 显式切换主题走 `setTheme`，它会同步更新 resolvedTheme。
  - 小差别：旧 hook 挂载时会再同步一次 OS；新代码依赖 App 的订阅。见 N-1。

**F 测试：OK，附 S-2。**
- 数量：core 984 → 984；ui 576 → 580（新增 r1-27 的 3 个、r7 的 1 个）。没有删除测试用例。
- av1：断言和阈值没变。KF 的来源从「从未生效的 CSS keyframes」改为引擎常量，姿态从 10 个增加到 27 个。`applyBodyFrame` 加上了引擎真实的 32% 旋转枢轴，旧实现绕 (50,92) 旋转，与引擎不符。
- r18：
  - 2% 阈值没变，而且改成按形状 × 尺寸逐一断言，比原来更严。
  - 22° 规则从「扫描 CSS 文本」改为两步：先断言 `maxBodyTiltTarget()`，再驱动一个真实的 `AvatarInstance` 读出它写入的 rotate，并断言 >2° 且 ≤22°。这一项变强了。
- 范围判断：旧测试检查的是死 CSS，从来没有约束过引擎。新包络取的是旧 keyframes 所代表的通道（呼吸 × 思考摆动），这在本轮是合理的。把说话和眨眼挤压加进去会让 flower 和 star 在 30px 不满足 2%，这是冻结引擎原有的行为，不能改数值，也不应该把阈值降到能通过。问题在于这个排除目前只写在 PROGRESS 的「需要决定」里。r18 文件头仍然写着「no body may come within 2% … in any body keyframe」「no CSS keyframe turns…」，契约文字和实际范围不一致。见 S-2。
- r1-27 的测试是真的：
  - 第 2 例在 r1c-pass 上会失败（旧 hook 自己订阅 OS，`listeners.size` 不为 0）。
  - 第 1 例断言主题切换后 `data-fill` 确实改变。
  - 第 3 例扫描源码，只允许 `lib/appearance.ts` 出现 `prefers-color-scheme`。
- r7 新增的注入 host 用例覆盖了：到期提交、onCommitted、重复调度被忽略、toast 撤销、恢复提示、二次撤销返回 false。

**G 可访问性：N/A。** 没有改交互。减少动态偏好的路径（`motionMode`、`still`）没动。

**H 视觉：OK。**
- 18/18 一致（home、sidebar-drawer、bot-native、bot-webview、add-bot-avatar-picker × 1440/420 × 亮/暗），截图在 `shots/R1g/base`、`shots/R1g/r1g`。
- 冻结矩阵 20/20 一致（`shots/R1g/frozen`）。

**I 性能：OK，略有改善。**
- 之前每个头像在 system 模式下各挂一个 matchMedia 监听，现在全局只有一个，头像只订阅 store 的一个选择器。
- r176.css 少了 41 行死 keyframes。
- 没有新增 rAF 或滤镜层。包体略减，没有给出 KB 数，影响可以忽略。

**J 可维护性：有 S-1 和几条 nit。**
- 行数：idleEngine 580 → 580，CraneBotAvatar 706 → 706，r176 726 → 685，基线 `raised` 仍是 1 条，本轮没有新增。
- 但 idleEngine 的 580 是靠删空行守住的，见 S-1。

## 问题清单

### blocker

无。

### should-fix

**S-1：冻结引擎里为守 max-lines 删掉了 `step()` 的 9 个分节空行。**
- 位置：`ui/src/avatar/idleEngine.ts:287-385`，原来在「doze / blink scheduler / continuous / saccades / fidgets / reactions / states / hover / breath」各节之前的空行。PROGRESS 也写明了用意：「为守住 max-lines 580，删掉 step() 内 9 个分节前空行（净 0 行）」。
- 像素上中性，§二 也允许这种改动。但这正是 R1c S-1 立下的规则所禁止的做法：「禁止以合并行、合并 import 的方式满足 max-lines，应使用 `--allow-raise --reason` 并经 Reviewer 认可」。一个约 100 行的方法，把分节空行抽掉后明显更难读。这次删的是空行而不是合并声明，危害比 R1c 那次小，但动机相同，为了规则一致定为 should-fix。
- 修法：
  1. 恢复这 9 个空行。
  2. 执行 `node scripts/arch-metrics.mjs --update-baseline --allow-raise --reason="R1-14：冻结文件 idleEngine.ts 新增 BODY_MOTION 导出（5 行注释 + 4 行常量，供包络测试只读引用），恢复 step() 分节空行，580→589；冻结资产本轮不能拆分"`。
  3. 在 PROGRESS 和 DEVIATIONS 登记。
  
  本 Reviewer 认可这次 +9 的上调。
- 对比项：`CraneBotAvatar.tsx:2-4` 把两条 `../lib/bot-appearance.ts` import 合并成一条，抵消了新增的 store import。这是 TASKS R1-35③（N9）早已立项的同模块重复 import 清理，本身正当，可以接受，不算问题。

**S-2：把包络的范围写成可执行的契约，不要只留在 PROGRESS 的「需要决定」里。**
- 位置：`ui/src/__tests__/r18-avatar-svg-edge.test.ts:1-5`（文件头仍写「any body keyframe」「no CSS keyframe」，与现在的范围不符）、`ui/src/__tests__/avatar-svg-geometry.ts:212-224`。
- 修法：
  1. 改写 r18 文件头：2% 内缩只针对稳态包络（呼吸 × 思考摆动）；说话和眨眼挤压是冻结引擎原有的行为，不在 2% 契约内。
  2. 在 r18 加一条特征测试：用 `BODY_MOTION.talkSquash` 和 `blinkSquish` 算出完整包络，断言所有形状 × 30/56/126 的最差内缩 ≥ −0.5%（按当前实测，最差是 flower@30 的 −0.17%，在 30px 下约 0.05px，属亚像素）。同时把当前低于 2% 的那一份名单（flower、star、drop、clover @30，flower @56）写成精确的期望值，名单一变就报警。这样冻结引擎或几何形状的任何改动都会被抓到，又不会伪称 2% 在说话时也成立。
  3. 在 DEVIATIONS 的冻结资产部分加一行，记录这个现状，并说明是否修改归产品或冻结资产的决定，不归 Builder。PROGRESS 里的「需 Orchestrator 决定」保留并指向这一行。

### nit

- **N-1** `App.tsx:191`：挂载时只把 `applyThemeToDocument` 的结果交给桌面壳，没有写回 store。如果 store 初始化到 App 挂载之间 OS 配色变了（毫秒级窗口），在下一次 OS 变化之前，读 store 的头像会滞后。建议在 `theme === "system"` 时挂载后先调用一次 `useAppStore.getState().syncSystemTheme()`。实际影响可以忽略。
- **N-2** `lib/avatar-theme.ts`：现在只剩 7 行的 `parseSealSpec`，文件名名不副实。另外 `DEVIATIONS.md:36`（说 `avatar-theme.ts:24` 有裸色，实际已在 `:4`）和 `:131`（行数 27、导出 3、`useResolvedTheme` 这几列）已经过时。建议更新这两行数据，并把这个文件并入 `lib/bot-appearance.ts` 或改名，登记到 R1-35 或 D-12。
- **N-3** `/workspace/crane/logs/R1g/idleEngine-equivalence.ts:1`：old.ts 和 new.ts 是怎么生成的没有写下来。建议在文件头加上复现命令：`git show r1c-pass:ui/src/avatar/idleEngine.ts > old.ts; git show <head>:… > new.ts; node --experimental-transform-types …`。Verifier 和后续冻结文件的重构都可以照着用。
- **N-4** `tokens.css:80` 的 `--dur-avatar-work` 已经没有引用，留给 R1-08 处理可以接受，因为 tokens 清单正是 R1-08 的职责。建议把这一条写进 TASKS R1-08 的条目文字，不要只留在 PROGRESS，以免漏掉。
- **N-5** `summary.txt` 的门禁是在 `dc8259e` 跑的，后面两个提交只改文档（`git diff --stat dc8259e..b3ca863` 只有 6 个 docs 文件）。结论有效，Verifier 合并前照例在 head 上重跑即可。

## 截图结论

| 屏 | 结论 | 路径 |
| --- | --- | --- |
| home、sidebar-drawer（420）、bot-native、bot-webview、add-bot-avatar-picker × 1440/420 × 亮/暗 | 通过，18/18 逐像素一致 | `/workspace/crane/shots/R1g/base/`、`/workspace/crane/shots/R1g/r1g/`、`shots/R1g/diff.json`=`{}` |
| 冻结资产矩阵（头像配饰、颜色、表情、品牌图标 × 亮/暗 × 1x/2x） | 通过，20/20 0 差 | `/workspace/crane/shots/R1g/frozen/` |

## 发布包需要排除的文件

- `docs/reviews/R1g-review.md`（本文件，未提交）、`docs/architecture/**`
- `/workspace/crane/logs/R1g/**`（包括 `idleEngine-equivalence.ts`，不在仓库内）、`/workspace/crane/shots/R1g/**`
- `ui/src/__tests__/**`（包括测试助手 `avatar-svg-geometry.ts`）

## 修复复审（R1g-fix）

复审范围：`746edcf`（S-1）、`5526c46`（S-2）、`868233e`（文档）、合并提交 `0a473ee`（用 `--remerge-diff` 看）、`6bbc8dc`（PROGRESS）。门禁见 `/workspace/crane/logs/R1g-fix/summary.txt`。本次只读，没有改代码，也没有提交。

**A 范围：OK。**
- 代码只改了 `idleEngine.ts` 加 9 行空行，`arch-baseline.json` 加一条上调记录，`r18` 和测试助手 `avatar-svg-geometry.ts` 各有改动。
- 其余是文档。合并提交里只有 `BotPoolModal.tsx` 一处代码冲突。

**B S-1：已修复。**
- `git diff r1c-pass..6bbc8dc -- ui/src/avatar/idleEngine.ts` 只剩两类改动：`BODY_MOTION` 导出（第 112–120 行，9 行），以及 11 处字面量换成同名常量。没有任何空行变化，说明 9 个分节空行都回到了 r1c-pass 的原位。
- 行数 580 → 589，正好是 580 + 9。
- 等价脚本按文件头的复现命令重跑（old 取 r1c-pass，new 取 6bbc8dc），输出 `identical DOM writes: 1138542`。

**C 基线：OK。**
- `raised` 第 2 条格式和第 1 条一致（date、reason、items），内容为 `max-lines ui/src/avatar/idleEngine.ts: 589 > 580（棘轮）`，理由写清了冻结文件、新增 `BODY_MOTION` 导出和恢复分节空行。
- 与 integration `bc9b266` 的 `arch-baseline.json` 逐项对比，变化如下：

  | 项 | bc9b266 | 6bbc8dc | 性质 |
  | --- | --- | --- | --- |
  | `maxLines` idleEngine.ts | 580 | 589 | 上调，唯一的一处 |
  | `maxLines` r176.css | 726 | 685 | 下调 |
  | `unusedKeyframes` | 10 | 0 | 下调 |
  | `knownViolations` | V2–V7 | 0 | 下调，R1-27/R1-28 正当清除 |
  | knip `exports` | 144 | 143 | 下调，`BrandIcons#parseSealSpec` 移出 |

- 除 idleEngine 外没有其他上调。r1f 那次下调（FlowDownKit 1065、PluginStoreModal 566、QuotaConsoleModal 2080、tokens.css 2452、r177 裸色 82）合并后全部保留。`raised` 共 2 条。

**D S-2 文件头：已修复。**
- r18 文件头把 2% 契约限定在稳态包络（呼吸 × 思考摆动）。
- 明确写出说话和眨眼挤压是冻结引擎原有的行为，不在 2% 契约内，并指向 DEVIATIONS 和 PENDING。
- 22° 规则的说明改为「引擎姿态」。和实现一致。

**E S-2 特征测试：真实，而且能失败。**
- `talkBlinkEnvelope` 在稳态包络的每一帧上叠加说话 {0, +1, −1}·talkSquash 和眨眼 {0, 1}·blinkSquish，且是从引擎导出的 `BODY_MOTION` 读取，没有在测试里写死振幅。
- 低于 2% 的名单写死为 `clover@30, drop@30, flower@30, flower@56, star@30`。另有两条断言：所有组合最差 ≥ −0.5%，全体最差 < 0。最后一条的作用是，即使行为悄悄变好也会报警。
- 变异验证：在 /tmp 拷贝里只改 `idleEngine.ts` 的 `BODY_MOTION.talkSquash`。

  | talkSquash | 结果 |
  | --- | --- |
  | 0.015（原值） | 4/4 通过 |
  | 0.01 | 名单断言失败（`[flower@30, star@30]` ≠ 期望） |
  | 0.03 | 下限断言失败（`flower @30px: -1.515 ≥ -0.5`） |

- 同一份拷贝里用独立探针算出 0.015 时的值：flower@30 −0.17、star@30 0.77、drop@30 1.82、clover@30 1.94、flower@56 1.58，和 DEVIATIONS / PROGRESS 的数字一致。
- 附注：0.03 那次变异，第一次跑时报出的却是 0.01 的名单，原因没查明，疑似 vitest 缓存或时序。清理后重跑得到上表的结果。拷贝已删除，工作树 `git status` 只有本文件未跟踪。

**F 登记：OK。**
- DEVIATIONS §10.1 记录行数 580 → 589 及等价证明；§10.2 记录名单、实测值，并写明改动归产品或冻结资产决定。
- PENDING P-10 给出 A（接受现状，默认）和 B（调整冻结资产）两个选项。
- PROGRESS 原来的「需要决定」已指向 §10.2 和 P-10。

**G 合并：OK。**
- `BotPoolModal.tsx` 冲突的解法是同时保留本分支的 `import type { BotComputeCapabilities } from "../lib/types/bot.ts"` 和 r1f 新增的 `import { Button, IconButton } from "./ui/Button.tsx"`。`components/` 和 `lib/` 下已经没有任何文件引用 `modes/bot/types`。
- r1f 的 26 个文件里，有 20 个在 head 上和 `bc9b266` 完全一致。另外 6 个（DUPLICATES、METRICS、PROGRESS、TASKS、arch-baseline、BotPoolModal）的差异全部是 r1g 自己的改动，r1f 内容没有丢失。
- TASKS R1-08 同时保留了 R1f N-8 和 R1g N-4 两条附注；METRICS 保留了两行数据和脚注 ²/³。

**H nit 处置：属实。**

| 编号 | 处置 | 核对结果 |
| --- | --- | --- |
| N-2 | 已更新 | DEVIATIONS §1.2 改为 `:4`，§6 改为 7 行、2 个调用方、无 hook；改名或并入因为会改冻结文件 `BrandIcons.tsx:4` 的 import，登记为 R1-35⑤，理由成立 |
| N-3 | 已补 | 等价脚本文件头有复现命令，我照着跑通 |
| N-4 | 已补 | `--dur-avatar-work` 已写进 TASKS R1-08 |
| N-1 | 未做 | 说明了不在本轮范围，nit 可以接受 |
| N-5 | 已覆盖 | 门禁在合并后的 `0a473ee` 上重跑；`6bbc8dc` 只改 PROGRESS |

- 新 nit（不阻塞）：METRICS 的 R1f/R1g 行没有标上 ²/³ 角标，这个问题在合并前就存在；R1g 行的 ui 测试数仍是 `dc8259e` 时的快照 579+1。

**I 测试：OK。**
- 门禁六项 rc=0：core 984（980 通过、0 失败、4 跳过），ui 78 个文件 596 例（595 通过 + 1 跳过）。
- 本次单跑：`r18-avatar-svg-edge.test.ts` 4/4 通过，`av1-avatar-containment.test.ts` 19/19 通过。

**J 可维护性：OK。** idleEngine 的 `step()` 分节可读性恢复了，上调走的是 `--allow-raise` 流程，有理由记录，符合 R1c S-1 立下的规则。

**VERDICT：PASS。** S-1 和 S-2 已关闭，nit 处置属实，合并正确，可以进入 Verifier 和合并流程。
