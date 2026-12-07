# 面向智能体文本盘点（第 1 步，独立复核）

基线树 `532371f`（预先登记的消融基线），当前树 `d6b8da6`（本地分支 `agent-text-audit`，未推送）。逐条数据见同目录 `inventory.json`。
陈述在基线树上切分与归类（两棵树里这些文档只有 `AGENTS.md` 不同）。

## 1. 范围

算作面向智能体的文本：`AGENTS.md`、`NEXT_AGENT_PROMPT*.md`、`DESIGN.md`、`docs/architecture/*`、`docs/adr/*`、`docs/reviews/*`。
仓库里**没有** `CLAUDE.md`、`.cursorrules`、`.cursor/`、`skills/`、`.github/copilot-instructions.md`、`docs/agents/`（逐一核对 `git ls-files`）。

不算的：
- 面向人的用户文档（下表）：写给使用者/部署者的产品说明、变更记录、许可证与第三方声明，不给编码智能体下指令。
- `roles/*.json`、`src/skills.ts`：Crane 产品运行时给它自己的角色用的提示词与技能，是产品数据，不是写给开发本仓库的智能体的。
- `docs/agent-text-audit/PREREGISTRATION.md`：本审计的实验登记，不是开发指令（且按登记不得修改）。

| 面向人的文档 | 字节（532371f） | 字节（当前） |
| --- | ---: | ---: |
| `CHANGELOG.md` | 15951 | 15951 |
| `LICENSE` | 1070 | 1070 |
| `README.md` | 9326 | 9326 |
| `THIRD_PARTY_NOTICES.md` | 18513 | 18513 |
| `assets/brand-icons/SOURCES.md` | 1599 | 1599 |
| `desktop/README.md` | 7321 | 7321 |
| `docs/acp.md` | 7071 | 7071 |
| `docs/channels.md` | 3046 | 3046 |
| `docs/feature-gaps.md` | 1193 | 1193 |
| `docs/motion.md` | 3460 | 3460 |
| `docs/native-clients-and-self-hosting.md` | 14135 | 14135 |
| `docs/reference.md` | 24370 | 24370 |
| `docs/researcher-and-ai-video-workflows.md` | 28828 | 28828 |
| `docs/role-cards.md` | 5136 | 5136 |
| `docs/roles-talk.md` | 5841 | 5841 |
| `docs/roles-workflows.md` | 3529 | 3529 |
| `docs/token-saving.md` | 2061 | 2061 |
| `docs/video-studio.md` | 3638 | 3638 |

## 2. 方法

1. 切分：每个列表项、表格数据行、段落行、代码块（整块一条）算一条陈述；标题、表头、分隔线、≤24 字的列表引导语（如「已确认：」）不算。
2. 归类：规则驱动——按文件与小节给先验（复审记录、PROGRESS、ROUNDS 默认过时历史；MAP 默认重复代码；ADR 的背景/方案节默认历史），再用关键词改判（已完成/✅/PASS 等→历史；`file:line`、token 值→重复代码；命中规则→检查映射表→可机制强制），映射表同时给出覆盖它的检查路径。脚本：`/workspace/work/crane/agent-text-audit/inventory.py`（仓库外）。
3. 人工复核：分层抽样 66 条（每个目录、`docs/architecture` 下每个文件都有），逐条读原文独立判类；不同意的条目在 `inventory.json` 里按人工结论改判并保留自动结论（`hand_checked`）。

## 3. 汇总

| 类别 | 条数 | 占比 | 字节 | 字节占比 |
| --- | ---: | ---: | ---: | ---: |
| 重复代码/类型 | 267 | 6.4% | 44094 | 4.7% |
| 可机制强制 | 116 | 2.8% | 31144 | 3.4% |
| 不可约判断 | 401 | 9.6% | 92891 | 10.0% |
| 过时历史 | 3412 | 81.3% | 761262 | 81.9% |
| 合计 | 4196 | | 929391 | |

- 可删（重复代码 + 可机制强制 + 过时历史）：**3795/4196 = 90.4%（按条）**，**90.0%（按陈述字节）**。
- 不可约判断：**401 条**；最多的是 `TASKS.md`（121）、`NEXT_AGENT_PROMPT.md`（78，主要是产品规格与验收要求）、`PENDING.md`（40）、`DESIGN.md`（27）、`DUPLICATES.md`（25）；其中待办与未决产品决策建议迁 issue，而非留在智能体指令里。
- 可机制强制 116 条中，已有检查覆盖 111 条，仍待转 5 条（§6）。
- 与前一智能体的说法对比：它称「75% 可删、约 500 条判断性内容」。本次独立复核按条约 90%、按字节约 90% 可删，判断性内容 401 条——方向一致，可删比例更高（主要因为把 `docs/reviews/*` 与 `PROGRESS.md` 的 3 千余条全部计为历史）。

## 4. 逐文件

A 条件里的文档在第 3 步消融判定前**不删除**；「处置」写的是按本盘点的建议，最终以 PREREGISTRATION §5 的判定为准。

| 文件 | 字节 532371f | 字节 当前 | 重复代码 | 可机制强制 | 不可约判断 | 过时历史 | 处置 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `AGENTS.md` | 1175 | 1081 | 0 | 5 | 5 | 0 | 已精简：可机检句子转测试后删去，只留判断（1175→1081 B，预算 2048） |
| `DESIGN.md` | 9116 | 9116 | 20 | 11 | 27 | 0 | 保留判断部分（27 条），其余可删（待第 3 步判定） |
| `NEXT_AGENT_PROMPT.md` | 15817 | 15817 | 25 | 25 | 78 | 47 | 保留判断部分（78 条），其余可删（待第 3 步判定） |
| `NEXT_AGENT_PROMPT_0.10.1-linux-round.md` | 7519 | 7519 | 0 | 0 | 24 | 12 | 保留判断部分（24 条），其余可删（待第 3 步判定） |
| `docs/adr/0000-record-architecture-decisions.md` | 1678 | 1678 | 12 | 0 | 0 | 0 | 整份可删（待第 3 步判定） |
| `docs/adr/0001-dependency-direction-dependency-cruiser.md` | 5504 | 5504 | 0 | 6 | 10 | 26 | 大部分可删；保留 10 条判断/待办（待第 3 步判定） |
| `docs/adr/0002-madge-and-knip.md` | 3738 | 3738 | 0 | 7 | 2 | 13 | 大部分可删；保留 2 条判断/待办（待第 3 步判定） |
| `docs/adr/0003-playwright-frozen-screenshot-test.md` | 11736 | 11736 | 0 | 4 | 7 | 34 | 大部分可删；保留 7 条判断/待办（待第 3 步判定） |
| `docs/adr/0004-arch-gate-in-lint.md` | 3273 | 3273 | 0 | 9 | 3 | 4 | 大部分可删；保留 3 条判断/待办（待第 3 步判定） |
| `docs/adr/0005-button-iconbutton-primitives.md` | 8594 | 8594 | 1 | 2 | 10 | 12 | 保留判断部分（10 条），其余可删（待第 3 步判定） |
| `docs/adr/0006-status-badge-skeleton-emptystate-primitives.md` | 11690 | 11690 | 0 | 13 | 13 | 10 | 保留判断部分（13 条），其余可删（待第 3 步判定） |
| `docs/adr/0007-unified-sidebar-pure-builder.md` | 8961 | 8961 | 0 | 5 | 7 | 15 | 保留判断部分（7 条），其余可删（待第 3 步判定） |
| `docs/adr/0008-server-boundary-leaf-types-layers.md` | 8395 | 8395 | 0 | 6 | 3 | 14 | 大部分可删；保留 3 条判断/待办（待第 3 步判定） |
| `docs/adr/0009-overlay-primitives-hand-written.md` | 9573 | 9573 | 1 | 1 | 15 | 17 | 保留判断部分（15 条），其余可删（待第 3 步判定） |
| `docs/adr/0010-bot-turn-terminal-state-and-context.md` | 6187 | 6187 | 1 | 0 | 11 | 11 | 保留判断部分（11 条），其余可删（待第 3 步判定） |
| `docs/adr/README.md` | 2063 | 2063 | 17 | 0 | 0 | 0 | 整份可删（待第 3 步判定） |
| `docs/architecture/DEVIATIONS.md` | 22072 | 22072 | 4 | 0 | 0 | 112 | 整份可删（待第 3 步判定） |
| `docs/architecture/DUPLICATES.md` | 33122 | 33122 | 25 | 0 | 25 | 11 | 保留判断部分（25 条），其余可删（待第 3 步判定） |
| `docs/architecture/MAP.md` | 46382 | 46382 | 160 | 11 | 0 | 22 | 整份可删（待第 3 步判定） |
| `docs/architecture/METRICS.md` | 9825 | 9825 | 1 | 5 | 0 | 36 | 整份可删（待第 3 步判定） |
| `docs/architecture/PENDING.md` | 15010 | 15010 | 0 | 0 | 40 | 13 | 保留判断部分（40 条），其余可删（待第 3 步判定） |
| `docs/architecture/PROGRESS.md` | 182393 | 182393 | 0 | 0 | 0 | 597 | 整份可删（待第 3 步判定） |
| `docs/architecture/ROUNDS.md` | 8791 | 8791 | 0 | 0 | 0 | 17 | 整份可删（待第 3 步判定） |
| `docs/architecture/TASKS.md` | 93754 | 93754 | 0 | 6 | 121 | 82 | 保留判断部分（121 条），其余可删（待第 3 步判定） |
| `docs/reviews/R0-review.md` | 35025 | 35025 | 0 | 0 | 0 | 197 | 整份可删（待第 3 步判定） |
| `docs/reviews/R1a-review.md` | 24214 | 24214 | 0 | 0 | 0 | 198 | 整份可删（待第 3 步判定） |
| `docs/reviews/R1b-review.md` | 22759 | 22759 | 0 | 0 | 0 | 83 | 整份可删（待第 3 步判定） |
| `docs/reviews/R1b-vqa.md` | 4949 | 4949 | 0 | 0 | 0 | 20 | 整份可删（待第 3 步判定） |
| `docs/reviews/R1c-review.md` | 31653 | 31653 | 0 | 0 | 0 | 201 | 整份可删（待第 3 步判定） |
| `docs/reviews/R1c-vqa.md` | 8216 | 8216 | 0 | 0 | 0 | 54 | 整份可删（待第 3 步判定） |
| `docs/reviews/R1d-review.md` | 31350 | 31350 | 0 | 0 | 0 | 116 | 整份可删（待第 3 步判定） |
| `docs/reviews/R1d-vqa.md` | 7919 | 7919 | 0 | 0 | 0 | 41 | 整份可删（待第 3 步判定） |
| `docs/reviews/R1e-review.md` | 16879 | 16879 | 0 | 0 | 0 | 82 | 整份可删（待第 3 步判定） |
| `docs/reviews/R1f-review.md` | 29201 | 29201 | 0 | 0 | 0 | 116 | 整份可删（待第 3 步判定） |
| `docs/reviews/R1g-review.md` | 19637 | 19637 | 0 | 0 | 0 | 136 | 整份可删（待第 3 步判定） |
| `docs/reviews/R1h-review.md` | 16671 | 16671 | 0 | 0 | 0 | 63 | 整份可删（待第 3 步判定） |
| `docs/reviews/R1i-review.md` | 23125 | 23125 | 0 | 0 | 0 | 128 | 整份可删（待第 3 步判定） |
| `docs/reviews/R2a-review.md` | 32067 | 32067 | 0 | 0 | 0 | 157 | 整份可删（待第 3 步判定） |
| `docs/reviews/R2b-1-review.md` | 28269 | 28269 | 0 | 0 | 0 | 107 | 整份可删（待第 3 步判定） |
| `docs/reviews/R8a-review.md` | 20345 | 20345 | 0 | 0 | 0 | 146 | 整份可删（待第 3 步判定） |
| `docs/reviews/RB1-review.md` | 28272 | 28272 | 0 | 0 | 0 | 201 | 整份可删（待第 3 步判定） |
| `docs/reviews/RB2-review.md` | 23388 | 23388 | 0 | 0 | 0 | 104 | 整份可删（待第 3 步判定） |
| `docs/reviews/RL1-review.md` | 45581 | 45581 | 0 | 0 | 0 | 157 | 整份可删（待第 3 步判定） |
| **合计（43 份）** | 975888 | 975794 | 267 | 116 | 401 | 3412 | |

## 5. 人工复核与争议率

- 样本 66 条（分层：AGENTS 3、NEXT_AGENT_PROMPT 7、linux-round 4、DESIGN 5、MAP 5、TASKS 6、PROGRESS 4、PENDING 3、DEVIATIONS 3、DUPLICATES 4、METRICS 3、ROUNDS 2、ADR 9、reviews 8；随机种子 20261207）。
- **类别争议率 19/66 = 28.8%**（我判的类别与自动归类不同）。
- 95% Wilson 区间：类别争议 19.3%–40.6%，处置争议 9.6%–27.4%（样本 66 条，区间宽，结论只到这个精度）。
- **处置争议率 11/66 = 16.7%**（类别不同且影响保留/删除/转测试）；其余 8 条只是四类之间换类、处置不变。
- 方向：处置争议里 5 条该留却被判删、5 条该删/已覆盖却被判留、其余为「待转」——误差两边都有，汇总比例大体无偏，但**单条标签不可直接据以删除**，删除前需逐条过目。
- 分层：`docs/reviews/*`、`PROGRESS.md`、`ROUNDS.md`、`DEVIATIONS.md`、`MAP.md` 样本 0 争议；争议集中在混合状态的文件（`TASKS.md`、`PENDING.md`、`DUPLICATES.md`、ADR「决定」节、`NEXT_AGENT_PROMPT.md`）：按行判断看不到节标题里的「已决定」，也拆不开「一行里一半已完成」。
- 前一智能体称「抽查 24 条有 2 条争议」（8.3%）；本次样本更大、覆盖每个目录，争议率明显更高。

| 样本 | 位置 | 自动归类 | 人工结论 | 理由 |
| --- | --- | --- | --- | --- |
| S01 | `AGENTS.md:6` | 可机制强制（已被机制覆盖→删除） | **不可约判断**（简洁保留（拆分））·处置争议 | 混合句：六项退出码由 CI 强制、allow-raise 需理由由 arch 强制，但「不调高超时、不弱化断言」无法机检；应拆开，判断部分保留（已在新 AGENTS.md 保留为「失败要修根因」） |
| S04 | `NEXT_AGENT_PROMPT.md:84` | 重复代码/类型（删除） | **过时历史**（删除）·仅换类 | 这是 0.10.1 时的问题假设，Linux 轮 §2.1 已修；归「过时历史」比「重复代码」准确，处置相同 |
| S06 | `NEXT_AGENT_PROMPT.md:155` | 不可约判断（简洁保留） | **可机制强制**（已被机制覆盖→删除）·处置争议 | 「四段均可折叠」是可测的 UI 行为，侧栏测试已覆盖折叠；不是判断 |
| S08 | `NEXT_AGENT_PROMPT.md:142` | 不可约判断（简洁保留） | **过时历史**（删除）·处置争议 | 0.10.1 头像重做的一次性截图矩阵项，11-29 已改为毛绒贴图方案，已被取代 |
| S12 | `NEXT_AGENT_PROMPT_0.10.1-linux-round.md:31` | 可机制强制（已被机制覆盖→删除） | **不可约判断**（简洁保留（迁 issue））·处置争议 | 这是未修缺陷（Bot 级代理不做一号一 IP 比对），A9-3 只覆盖 Bot 账号池；关键词「一号一 IP」误配到已覆盖检查 |
| S17 | `DESIGN.md:72` | 可机制强制（已被机制覆盖→删除） | **重复代码/类型**（删除）·仅换类 | 复述 CSS 选择器；「prefers-reduced-motion」关键词误配到可机检类，处置相同 |
| S19 | `DESIGN.md:3` | 可机制强制（已被机制覆盖→删除） | **重复代码/类型**（删除）·仅换类 | 文档自述「唯一来源」，而真正来源是 tokens.css；oklab 关键词误配，处置相同 |
| S25 | `docs/architecture/TASKS.md:93` | 过时历史（删除） | **不可约判断**（简洁保留（迁 issue，删去已完成的 P0/P1））·处置争议 | 同一行里 P0/P1 已完成、P2–P4 仍未做；按行带 ✅ 判成历史会丢掉未完成部分 |
| S27 | `docs/architecture/TASKS.md:101` | 过时历史（删除） | **可机制强制**（待转测试（注释行宽 lint））·处置争议 | Popover.tsx:13 仍是 160 字符，未完成；且是可机检的格式规则，不是历史 |
| S36 | `docs/architecture/PENDING.md:81` | 不可约判断（简洁保留（留给用户决定）） | **过时历史**（删除）·处置争议 | 属 P-11，标题写明「已决定」；按行判断看不到节标题 |
| S37 | `docs/architecture/PENDING.md:59` | 不可约判断（简洁保留（留给用户决定）） | **过时历史**（删除）·处置争议 | P-08 Canvas 头像已在 R1d 删除，问题已不存在 |
| S41 | `docs/architecture/DUPLICATES.md:64` | 重复代码/类型（删除） | **过时历史**（删除）·仅换类 | 收敛优先级列表项，D-01 已在 R2b-1 完成；不是「计数口径」，处置相同 |
| S43 | `docs/architecture/DUPLICATES.md:66` | 重复代码/类型（删除） | **不可约判断**（简洁保留（迁 issue））·处置争议 | D-19/D-20 状态多写入点仍未收敛（归 R6），是待办，不是计数口径 |
| S44 | `docs/architecture/DUPLICATES.md:29` | 过时历史（删除） | **不可约判断**（简洁保留（迁 issue，删去已删文件））·处置争议 | 删除线只覆盖两个已删文件，状态词汇统一本身未完成 |
| S47 | `docs/architecture/METRICS.md:63` | 过时历史（删除） | **重复代码/类型**（删除）·仅换类 | 解释 knip 口径（工具行为说明），不是某轮数值；处置相同 |
| S50 | `docs/adr/0010-bot-turn-terminal-state-and-context.md:33` | 不可约判断（简洁保留） | **重复代码/类型**（删除）·处置争议 | 列举新模块导出，复述 src/bot-turn.ts；ADR「决定」节按无文件:行号判成判断是错的 |
| S52 | `docs/adr/0001-dependency-direction-dependency-cruiser.md:69` | 可机制强制（已被机制覆盖→删除） | **过时历史**（删除）·仅换类 | 「后续 R8-02 补分层规则」已在 R8a 完成；规则本身由 depcruise 强制，处置相同 |
| S53 | `docs/adr/0001-dependency-direction-dependency-cruiser.md:14` | 过时历史（删除） | **可机制强制**（已被机制覆盖→删除）·仅换类 | 背景里的规则其实已由 madge 环棘轮强制；处置相同 |
| S55 | `docs/adr/0006-status-badge-skeleton-emptystate-primitives.md:53` | 可机制强制（已被机制覆盖→删除） | **过时历史**（删除）·仅换类 | 迁移流水表的一行；Badge 关键词误配到可机检类，处置相同 |

## 6. 可机制强制但本轮未转的规则

| 规则（代表条目） | 条数 | 建议的检查 |
| --- | ---: | --- |
| Google 登录只走一次系统默认浏览器 OAuth 跳转，不创建 Crane 自有认证窗口。（`AGENTS.md:12`） | 2 | (未转) 需断言 desktop/ 不为 OAuth 创建 BrowserWindow |
| Geist；代码使用 Geist Mono；若字体加载失败，备选 Open Runde。（`NEXT_AGENT_PROMPT.md:172`） | 1 | (未转) 可断言 tokens.css 字体栈 |
| 全应用最多三档圆角。（`NEXT_AGENT_PROMPT.md:173`） | 1 | (未转) 需在 tokens.css 层断言圆角档数 |
| \| R2b-8 \| R2b-1 快审 Q-4：`ui/src/components/ui/Popover.tsx:13`（`docs/architecture/TASKS.md:101`） | 1 | (未转) 行宽规则 |

## 7. 高价值规则与覆盖它的检查

第 2 步新增的检查都做过「放入违规 → 失败 → 恢复 → 通过」验证（下表「违规验证」列是实际放入的内容）。

| 规则（原文出处） | 检查 | 状态 | 违规验证 |
| --- | --- | --- | --- |
| 代理 fail-closed，不回退直连（AGENTS、NEXT_AGENT_PROMPT_0.10.1 §2.8） | `test/agent-rules-static.test.ts`「proxy fail-closed」：调用 `proxiedFetch` 的函数里，catch / `.catch()` / `.then(_, h)` 不得再调 `fetch`/`safeFetch`；行为侧已有 `test/a9-isolation-audit.test.ts` A9-1b、`test/rl1-fix2-proxy-guard.test.ts` | 新增 | 在 `src/providers/sse.ts` 的 catch 里加 `fetch(url, …)` → 失败 |
| 不伪装 User-Agent（AGENTS、NEXT §边界） | `test/agent-rules-static.test.ts`「User-Agent」：src/desktop/bin 的 user-agent 头只能是 `CRANE_USER_AGENT`（或以它开头的模板）；无浏览器 UA 字面量、`setUserAgent`、`.userAgent=`；既有 `test/r8-13-user-agent.test.ts` | 新增 | `src/forge.ts:179` 改成 `Mozilla/5.0 … Chrome/120` → 失败 |
| Key/账号不进日志（AGENTS、NEXT §边界） | `test/agent-rules-static.test.ts`「logging」：`console.*`、`process.stdout/stderr.write` 的参数里不得出现 apiKey/password/accessToken/proxyUrl/cookie 等名字 | 新增 | 在 `src/vault.ts` 加 `console.log("k", apiKey)` → 失败 |
| Key 不进提交/测试快照 | `test/agent-text-rules.test.ts`「Zhipu-format API key」：全部已跟踪文件（含测试）不得出现 `<32hex>.<16>` 格式 Key，唯一例外是 `test/rb1-bc22-pool-key-redact.test.ts` 的合成值；既有通用密钥扫描（非测试文件） | 新增 | 往 `test/agent-docs-check.test.ts` 追加一个伪造 Key → 失败 |
| 测试不读写真实 `CRANE_USER_HOME` | `scripts/test-core.mjs`、`ui/vitest.config.ts` 总是给测试新建临时 `CRANE_USER_HOME`/`CRANE_HOME`；`test/test-home-isolation.test.ts`（调用方指向真实 home 时跑真实 runner 探针）、`test/vitest/home-isolation.test.ts` | 新增 | 删掉 runner 里的两行覆盖 → 失败；删掉 vitest `env` → 失败 |
| 数据格式只新增可选字段 | `test/persisted-format.test.ts` + `test/fixtures/persisted-format.json`（21 个落盘类型、271 个字段）：字段删除/改名、可选性翻转、新增必填字段都失败；字段类型不比较 | 新增 | 给 `BotRecord` 加必填 `ownerId` → 失败；把 `presetId` 改名 → 失败 |
| 依赖方向 | `.dependency-cruiser.cjs`（`npm run arch`）、`test/r8-02-layers.test.ts`、`test/arch-gate.test.ts` | 已有 | — |
| 智能体文档引用路径存在 | `scripts/check-agent-docs.mjs`（修正范围）、`test/agent-docs-check.test.ts` | 修正 | 在 `AGENTS.md` 加不存在的 `src/no-such-file.ts` → lint 失败；关掉 Markdown 链接检查 → 测试失败 |
| Magpie 只做一次性导入、仓库不含日志/截图/压缩包、禁用文案 | `test/agent-text-rules.test.ts`（acb0939 已有） | 已有 | — |
| 六项门禁 | `.github/workflows/test.yml` | 已有 | — |

### 路径检查范围的修正（`scripts/check-agent-docs.mjs`）

原版把任意 `` `a/b` `` 当仓库路径，并把裸文件名按仓库根解析：`vault.ts`、`lib/attention.ts`、`@xterm/addon-fit`、`guanmo-ai/ui-moments`、`0/N` 都会误报（对 `NEXT_AGENT_PROMPT*`、`DESIGN.md`、`docs/architecture` 试跑时数百条误报）；同时 Markdown 链接目标、目录（`ui/src/x/`）、文档相对路径（`../x`）从不检查。修正后：围栏代码块视为示例不检查；以仓库顶层条目开头的路径必须精确存在；裸文件名/部分路径必须是某个仓库文件的尾部；URL、npm 包、owner/repo、MIME、绝对/家目录路径、占位符跳过；`CLAUDE.md`、`.cursorrules`、`.github/copilot-instructions.md` 存在时纳入。检查的文档集合仍是「自动进入提示词的指令文件」（`AGENTS.md`、`docs/agents/*.md` 及上述可选文件），**没有**扩到 `NEXT_AGENT_PROMPT*` 等 A 条件文档——用修正后的规则试跑，它们剩下的 5 处都是「某文件已删除」这类历史陈述（如 `src/subscriptions.ts`、`BotMotionAvatar.tsx`、`CHANGES_LINUX_ROUND.txt`），留给第 3 步一并处理。

