---
status: accepted
date: 2026-11-29
deciders: Builder（R1a）；待 R1a Reviewer 复核
---

# 0001 依赖方向规则用 dependency-cruiser

## 背景与问题

spec §五.4/§五.7 与 TASKS R1-02 要求把依赖方向变成机器约束：

- ui/src：`lib/`、`store/` 不得 import `components/`、`modes/`、`stream/`（MAP §3.2 的机器规则还包括 `lib ↛ store`、`components ↛ modes`、`stream ↛ components`）；`modes/agent ↔ modes/bot` 禁止互引。
- src：`gateway`、`net`、`platform`、`providers`、`channels` 之间不得出现循环。
- 现存违规 V1–V7 只许减少；A1（`stream/StreamingMessage.tsx → components/Icons.tsx`）显式放行。

难点：V4–V7 都是 `import type`；src 的规则是“环”，不是单条边。

## 决策驱动

- 能同时表达“分层边”和“经任意中间模块的环”。
- `import type` 必须算边（V4–V7）。
- 有 known-violations 基线机制，或易于接到 `scripts/arch-baseline.json` 的棘轮上。
- ui 目前不在 root eslint 的 lint 目标里（`npm run lint` 只扫 `src scripts test bin desktop`）。

## 考虑的方案

1. **dependency-cruiser 18.9.0**（选中）
   - 代码量：`.dependency-cruiser.cjs` 81 行 + `scripts/arch/deep.mjs` 中调用 ≈ 30 行。
   - 概念数：forbidden 规则（from/to/path/pathNot/circular/via）1 套。
   - 依赖数：1 个直接依赖，增量 19 个独有包、≈ 2.4 MB（与 madge 共享 13 个包 ≈ 1.4 MB）。
   - 迁移成本：无；`tsPreCompilationDeps: true` 让 `import type` 计为边；`circular + via` 直接表达“跨组环”。
2. **eslint-plugin-boundaries（+ eslint-plugin-import 的 `no-cycle`）**
   - 代码量：eslint 配置 ≈ 60 行，但要先把 ui/src（TSX）接入 root eslint：需要 TS/TSX parser 配置、ui 的 globals，等于给 ui 新增一整套 lint 目标。
   - 概念数：boundaries 的 element types + import 插件 + resolver 三套。
   - 依赖数：2 个插件 + `eslint-import-resolver-typescript`，≥ 3 个直接依赖。
   - 迁移成本：ui 首次接入 eslint 可能冒出与本任务无关的告警；`no-cycle` 不能表达“只限这五组之间的环”；known-violations 只能靠 eslint-disable 注释写进业务代码（本轮禁止改 ui/src）。
3. **自写脚本（用已有 typescript 编译器 API 解析 import 建图）**
   - 代码量：≈ 200 行（解析、解析路径、`import type`、动态 import、环检测）。
   - 概念数：1 套，但全部自维护。
   - 依赖数：0。
   - 迁移成本：低，但解析细节（`.ts` 扩展、`import()` 类型、`export … from`）都要自己补测试；spec §五.7 点名了 dependency-cruiser / boundaries。

总复杂度：方案 1 最低（零业务代码改动、一份配置覆盖 ui 与 src 两类规则、违规基线可放在仓库外的 JSON 里）。

## 决策

选方案 1。规则写在仓库根 `.dependency-cruiser.cjs`：

| 规则 | from → to | 现状 |
| --- | --- | --- |
| `ui-lib-no-upward` | `lib/` → `components|modes|stream|store/` | V1、V2、V3 |
| `ui-store-no-upward` | `store/` → `components|modes|stream/` | 0 |
| `ui-components-no-modes` | `components/` → `modes/` | V4、V5 |
| `ui-features-no-modes`、`ui-primitives-no-upward` | 为 R1 的 `features/`、`components/ui/` 预置（目录尚不存在，空规则） | 0 |
| `ui-agent-not-bot` / `ui-bot-not-agent` | `modes/agent` ↔ `modes/bot` | V6、V7 / 0 |
| `ui-stream-no-components`（两条同名规则） | (a) `stream/`（`StreamingMessage.tsx` 除外）→ `components/`；(b) `stream/StreamingMessage.tsx` → `components/`，`pathNot: components/Icons.tsx`。A1 只放行 `StreamingMessage.tsx → Icons.tsx` 这一条边（R1a 复审 N4 收窄）；R1 把 Icons 归入 `components/ui/` 后两条合回一条、例外删除 | 0 |
| `src-no-cycle-<组>` ×5 | 组内模块参与的、经过另一组模块的环 | 0 |

- 排除测试（`__tests__/`、`*.test.*`）与 `ui/src/generated/`。
- known-violations 不用 depcruise 自带的 `--ignore-known` 文件，而是登记在 `scripts/arch-baseline.json` 的 `dependencies.knownViolations`（带 V1–V7 编号），与其他棘轮同一来源；`npm run arch` 报告任何未登记的违规（rc=1），已登记的消失时提示可下调。

### 后果

- 好处：R1-12/R1-27/R1-28 清零时，基线只需 `npm run arch:update`；新增反向边立即 rc=1 并打印 `规则: from → to`。
- 代价：多一份配置文件与一个 devDependency。
- 替换并删除的旧实现：无（此前没有依赖方向检查）。
- 包体增量：0 KB（devDependency，不进 `ui/dist`，`desktop/electron/package.json` 的 `files`/`extraResources` 与 `desktop/build.mjs` 的 `COPY` 均不含根 `node_modules`）；开发机 `node_modules` ≈ +2.4 MB（独有）。
- 后续：R8-02 在此配置上补 src 分层规则（MAP §2.1）。

## 验证

- 真实代码：恰好 7 条，与 MAP §3.2 V1–V7 一一对应（`test/arch-gate.test.ts` “真实代码：依赖规则恰好报出 … V1–V7”）。
- 人为反向边：`ui/src/lib/layout.ts` 加 `import "../components/Icons.tsx"` → rc=1；`modes/bot/BotAccountsSection.tsx` 加 `import "../agent/UnifiedComposer.tsx"` → rc=1；`src/net/local-proxy-bridge.ts ↔ src/gateway/masking.ts` 互引 → `src-no-cycle-net`/`src-no-cycle-gateway` rc=1；均已撤销（日志 `/workspace/crane/logs/R1a/demos/`）。夹具测试覆盖同样的情形及 A1 放行。
