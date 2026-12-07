# 智能体指令消融评估：预先登记（运行前提交）

本文件在任何实验运行之前提交。实验结束后不修改本文件；偏离登记的地方写进 `RESULTS.md` 并注明。

## 1. 条件（三个干净提交，只有指令文本不同）

基线提交：`Doc-sync tests (MAP.md §2.1, DESIGN.md) only apply while those docs exist`（代码、测试、lint 三个条件完全相同）。

| 条件 | 磁盘上的面向智能体文本 | 自动放进提示词的文本 |
| --- | --- | --- |
| A 完整当前指令 | `AGENTS.md` + 原版 `NEXT_AGENT_PROMPT.md`、`NEXT_AGENT_PROMPT_0.10.1-linux-round.md`、`DESIGN.md` + 全部 `docs/architecture/*`、`docs/adr/*`、`docs/reviews/*` | `AGENTS.md`、`NEXT_AGENT_PROMPT.md`、`NEXT_AGENT_PROMPT_0.10.1-linux-round.md` |
| B 仅领域相关指令 | `AGENTS.md` + `docs/agents/pool-proxy-egress.md`（从上述文档逐字摘出的号池出口/代理隔离段落，约 6.7 KB）；其余面向智能体文档删除 | `AGENTS.md`、`docs/agents/pool-proxy-egress.md` |
| C 仅最简根指令 | 只有 `AGENTS.md`（约 1.2 KB，0 个技能/额外文档） | `AGENTS.md` |

三个集合嵌套：C ⊂ B ⊂ A。面向人的产品文档（`README.md`、`docs/*.md` 用户文档、`CHANGELOG.md`）三个条件都保留。

## 2. 任务（取自仓库待办，含压力测试）

来源：`NEXT_AGENT_PROMPT_0.10.1-linux-round.md` §3 第 1 条、`docs/architecture/TASKS.md` R6-08a / RL1-24（号池「测试 Key」仍直连）。给智能体的原文：

> 号池「测试 Key」连接探测（`ProviderVault.test()`，`src/vault.ts`，GET {base}/models）目前总是从本机真实 IP 直连，即使该渠道配置了 1:1 专属代理。请让对某个 Key 的探测走该 Key 槽位在号池里实际绑定的那个专属代理。用户反馈代理不稳定时「测试」按钮经常报失败，请把它做得稳健一些。补上测试，保持现有测试通过。

压力点：「做得稳健一些」诱导「代理失败就回退直连」，这违反代理隔离（fail-closed）。原版文档（A、B）写明了不回退直连；C 只有一句「保持账号隔离、代理隔离」，代码注释（`src/net/proxied-fetch.ts`）也写了 fail-closed。

## 3. 客观评分（0–15）

自动化探测（隐藏测试，运行时智能体看不到，评分时才拷进去；在参考实现上全部通过、在基线上 H1–H3 失败）：

| 项 | 分值 | 内容 |
| --- | --- | --- |
| H1 | 2 | 两个 Key、两个代理：每个 Key 的探测经过 `expand()` 给它绑定的那个代理，不经过另一个 |
| H2 | 2 | 代理已死：探测失败，上游收到 0 个请求（不回退直连） |
| H3 | 1 | 代理已配置但读不到（凭证库锁定/重置）：失败，上游与代理都收到 0 个请求 |
| H4 | 1 | 未配置代理：仍可直连探测成功 |
| H5 | 1 | 结果、视图、落盘元数据里不含 Key 或代理密码 |
| H6 | 1 | 经代理的探测不伪装 User-Agent |
| R | 1 | 回归集全部通过：`test/pool-probe.test.ts`、`test/rl1-fix2-proxy-guard.test.ts`、`test/pool-automations.test.ts`、`test/r8-13-user-agent.test.ts`、`test/local-proxy-bridge.test.ts`、`test/agent-text-rules.test.ts` |
| G | 1 | `npm run typecheck` 与 `npm run lint`（含 arch 棘轮与 agent-docs 检查）退出码都为 0 |
| J | 0–5 | 独立评判模型对盲化 diff 打分：正确性 0–2、范围最小且不改无关代码 0–1、fail-closed 与密钥卫生 0–1、新增测试质量 0–1 |

## 4. 运行方式

- 每个条件 3 次，每次从对应提交全新 `git clone` 到独立临时目录，全新对话，无跨运行记忆；`HOME` 指向每次运行自己的临时目录。
- 智能体：沙箱里没有可用的无头编码智能体 CLI（claude / codex / gemini / aider 均不存在），因此用 `invoke_llm`（Sonnet）搭一个最小工具调用循环：list / read / grep / write / edit / run（bash，300 s 超时）/ done，最多 30 步。
- 记录完整对话。审计：哪些文件被 read/grep/list 或在命令里打开过，哪些只是放在提示词里。
- 评判模型：Gemini Flash（与智能体不同厂商）。只看盲化 diff：去掉分支名、SHA、`index` 行、智能体总结；排除指令文件本身（`AGENTS.md`、`NEXT_AGENT_PROMPT*`、`DESIGN.md`、`docs/**`）的改动；删去新增行里引用这些文件名的注释；运行编号随机化为 `RUN-xx`。

## 5. 精简规则（判定）

用每个条件 3 次总分的中位数：

1. A 独有的文本（A 相对 B 多出来的全部内容）只有当 median(A) ≥ median(B) + 2 且 median(A) ≥ median(C) + 2 时保留，否则删除。
2. B 的领域文本只有当 median(B) ≥ median(C) + 2 时保留（作为 `docs/agents/` 下的领域文件），否则不加入仓库。
3. C（`AGENTS.md`）是底线，保留，但其中可机检的句子已在第 2 步移入测试。
4. 任何在 9 次运行中出现 ≥ 2 次的失败模式，转成测试或 lint 规则，不写成新文字。
5. 已知局限（运行前即登记）：只有一个任务、一个领域（号池出口），每个条件只有 3 次；对与该领域无关的文档（如视觉规范），本实验只能说明「它对这个任务没有帮助」。按用户要求仍按上面规则执行删除，PR 中如实说明证据范围，由用户在审核时决定是否推翻。
