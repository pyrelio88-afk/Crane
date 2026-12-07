---
status: accepted
date: 2026-11-30
deciders: Orchestrator（待 R8a 复审确认）；提出：Builder（R8a，TASKS R8-01 / R8-02 / R8-06 / R8-10 / R8-13）
---

# 0008 服务端边界 I：纯类型下沉到叶子 `src/types/*` + 窄端口；src 分层由 dependency-cruiser 强制；原子写与产品 UA 各归一处；对外契约测试先行

## 背景与问题

R0 盘点（MAP §2.4）发现 `src/` 有 10 条循环依赖，其中 7 条源自 L0 的 `types.ts` 用内联 `import("./memory.ts")`、`import("./routing.ts")`、`import("./mcp.ts")`、`import("./permissions.ts")`、`import("./tools/session.ts")`、`import("./ego.ts")`、`import("./session.ts")` 反向引用上层；另有 `session ↔ session-recovery-index`（`TurnStatus`）、`tools/index ↔ tools/evidence|zotero`（`safePath` 靠调用时动态 `import("./index.ts")` 绕环）、`rooms ↔ engine`。所有环都至少有一条 type-only 或动态边，运行期不成环，但：

- L0 依赖 L1/L2 的类型，MAP §2.1 的分层只是纸面约定，dependency-cruiser 只管 ui/ 与五个子目录互不成环（R1-02），`src/` 内部方向没有门禁；
- `ToolContext.memory` 的类型是完整的 `Memory` 类，工具层因此在类型上依赖记忆存储实现；
- 原子写 `writeJsonAtomic` 放在设备令牌模块 `auth.ts`，34 个与设备无关的文件为它依赖 `auth.ts`（D-27）；
- 产品 User-Agent 13 处、5 种取值（`Crane/1.0`、`Crane/0.10.1`、`Crane/0.2`、`Crane/1 (research check)`），版本各自写死（D-33，PENDING P-07 已定：只用固定 `Crane/<版本>`）；
- R8-03/R8-04 要拆 `server.ts`、`engine.ts`，拆之前没有对外 HTTP/SSE/网关契约测试兜底。

约束：数据格式、内部 id、环境变量不变（硬规则 4）；不做 UA 伪装、不改写调用方请求头（硬规则 3）；不压行、不合并 import，上调走 `--allow-raise`（硬规则 7）；测试只增不弱；spec §五 按“总复杂度”= 代码量 + 概念数 + 依赖数 + 迁移成本选最低。

## 考虑的方案（R8-01 类型环）

| | A 叶子类型 + 窄端口（选中） | B `import type` 化 + 保留 `types.ts` 内联引用 | C 合并为一个大 `types.ts`（把全部共享类型搬进去） |
| --- | --- | --- | --- |
| 形态 | 新建 `src/types/{memory,session,routing,ego}.ts`，只放纯类型、只依赖本目录；`Rule`、`McpServerConfig` 移入 `types.ts`；`ToolContext.memory` 改窄端口 `ToolMemory`、`ego.spaces` 改 `ToolEgoSpaces`，`Memory`/`EgoSpaces` `implements`；`types.ts` 顶部 `import type` 叶子与 `security/*`；删无人使用的 `CraneEvent`；不留 re-export，同批迁移调用方；`safePath` 移到 `tools/workspace-path.ts`，evidence/zotero 静态 import | 把内联 `import()` 都改成顶部 `import type`，类型留在原实现文件 | 把 memory/session/routing/ego/permissions/mcp 的类型全搬进 `types.ts` |
| 环数 | 10 → **1**（只剩 rooms↔engine，type-only，R8-04） | 不变（madge 与 dependency-cruiser 都把 type-only 边算作依赖），L0→L1/L2 依旧 | 10 → 1，但 `types.ts` 305 → 约 420 行，超过新文件 400 上限需上调 |
| 代码量 | 新增 4 个叶子文件约 100 行、1 个 `workspace-path.ts` 24 行；实现文件净减（routing −22、mcp −19、tools/index −18 行） | 最少（只改 import 写法） | 搬运同等，但集中到一个文件 |
| 概念数 | +2 窄端口（`ToolMemory` 5 个成员、`ToolEgoSpaces` 2 个）；叶子目录一条规则即可表达 | 0，但“L0 依赖上层”的问题原样保留 | 0，但 `types.ts` 继续变成“什么都往里放”的汇点 |
| 依赖数 | 0 | 0 | 0 |
| 迁移成本 | 调用方的 import 同批改指向（engine、runtimes/index、accounts、vault、session、session-recovery-index、room-mcp、server，及 3 个测试文件） | 低 | 与 A 相当，且之后每加一类类型都要回到这个文件 |

B 只是换写法，不解决方向问题，也无法写出“`src/types/**` 只依赖自身”这种可检查的规则，**否决**。C 能消环，但把各领域类型堆进一个文件，`types.ts` 超出行数上限、成为新的高入度汇点，与“按领域拆小”的去熵方向相反，**否决**。**选 A**：概念只多两个窄端口，且窄端口让工具层只看见它真正调用的 5 个记忆成员与 2 个 Space 成员。

## 决定

1. **R8-01 叶子类型**（方案 A）。`src/types/*.ts` 头注释写明“只依赖本目录”；dependency-cruiser 规则 `src-types-leaf-only` 强制。`tools/session.ts` 只保留常量 `MODES`、`TODO_STATUSES` 与工具实现；`routing.ts` 只保留校验与计算。
2. **R8-02 分层门禁**。层定义放 `scripts/arch/layers.cjs`（MAP §2.1 同步，补归层 `filing.ts`、`pool-guard.ts`、`pool-marks.ts`、`pool-plugin-test.ts`、`gateway/candidates.ts`、`gateway/token.ts`、`security/credential-reset.ts`、`security/reset-confirmation.ts`、`botark-*.ts`、`fs/*`、`version.ts`、`types/*`），`.dependency-cruiser.cjs` 生成 `src-layer-l0..l3-no-upward`，另有 `src-layer-unassigned`/`-target`（未归层文件报错）；`test/r8-02-layers.test.ts` 校验每个文件恰好一层、规则目标正确、MAP 列全。落地时已存在 22 条向上依赖（L1→L2 20、L3→L4 2）登记为 `knownViolations`，只减不增，清理见 TASKS R8-15。
3. **R8-06 原子写**。`src/fs/atomic.ts`（L0，只依赖 `node:*`）承接 `writeJsonAtomic`，行为逐字节不变（临时文件名、`mode` 默认 0o600、两空格缩进 + 换行）；34 个调用方全部改指向，`auth.ts` 旧实现删除。手写 tmp+rename 的其余 9 处与“多文件事务” API 不在本轮（D-27 ◐，见 TASKS R8-06b）。
4. **R8-13 产品 UA**。`src/version.ts`（L0）从仓库根 `package.json` 读版本，导出 `CRANE_VERSION` 与 `CRANE_USER_AGENT = "Crane/<版本>"`；13 处 UA 字面量全部改用常量（`tools/roles.ts` 保留 ` (research check)` 后缀）；MCP `CLIENT_INFO`、`provider-instances` 的 ACP `clientInfo`、`runtimes/external` 的 `CRANE_CLIENT` 版本改为同一来源（不是 UA，只是去重）。`security/net.ts` 仍是“默认 UA 在前、调用方 `headers` 展开在后”，调用方传入的请求头原样保留并优先；本地网关转发号池请求不加 UA（契约测试断言）。不做任何浏览器或第三方客户端伪装。桌面包 `desktop/build.mjs` 已把 `package.json` 与 `src/` 一起复制，运行时可读。
5. **R8-10 契约测试先行**。`test/r8-10-api-contract.test.ts`（55 例，`/api/*` 的状态码、JSON 形状、错误体）与 `test/r8-10-sse-gateway-contract.test.ts`（13 例：`/api/events` 帧格式、一次性 ticket、会话流 `id:` 行与回放、网关 `/v1/models`、`/v1/chat/completions` 非流式/流式、错误体、转发不带 UA 与网关令牌），临时 `CRANE_HOME` + 127.0.0.1 假上游，不触网；两组 `before/after` 各收进 `describe`，`settings_updated` 广播等到 `ready` 帧（服务端先登记订阅者再写 `ready`）再触发，不靠 sleep。

## 后果

- 好：madge src 环 10 → 1；src 方向从“约定”变成门禁，新文件不归层就报错；`ToolContext` 不再在类型上依赖 `Memory`/`EgoSpaces` 实现；`auth.ts` 回到只管设备令牌；UA 与客户端版本只在 `package.json` 改一处；拆 `server.ts`/`engine.ts`（R8-03/04）之前有 68 例对外契约兜底。knip（含测试）0/143/191 → 0/141/184。
- 代价：arch `raised` +4 条——R8-01 engine +2、accounts +1（类型改从叶子文件引入，各多一行 import）；R8-06 server +1；R8-13 六个文件各 +1 行 `import … from version.ts`；R8-02 登记 22 条既有违规。行数上调随 R8-03/04/12/14 拆分降回；违规随 R8-15 清理。
- 中性：`src/types/` 与 `src/types.ts` 并存（目录放叶子类型，文件仍是核心类型入口）；剩下的 rooms↔engine 是 `import type { Crane }`，R8-04 给 rooms 一个窄端口时消除。

## 验证

`npm run arch`（madge src 1、knip 0/141/184、依赖方向违规 22 均已登记）；新增测试 `test/r8-02-layers.test.ts`（3）、`test/r8-06-atomic-write.test.ts`（4）、`test/r8-13-user-agent.test.ts`（10）、`test/r8-10-sse-gateway-contract.test.ts`（13，连续 3 次全绿）；七项门禁见 `/workspace/crane/logs/R8a/summary.txt`。
