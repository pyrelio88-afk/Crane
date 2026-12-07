# Claude Code 的 ACP 后端（claude-agent-acp）

> 状态：已作为 Claude Code 角色的**可选**后端接入；默认与回退仍是 stream-json。评估日期 2026-11-18。

## 1. 评估结论：低风险，可选接入

| 项 | 结论 |
| --- | --- |
| 包名 | `@agentclientprotocol/claude-agent-acp`（npm `latest` = **0.108.0**，2026-11-17 发布）。旧名 `@zed-industries/claude-code-acp` 已废弃并冻结在 0.16.2，`@zed-industries/claude-agent-acp` 也已废弃（冻结在 0.23.1），**不要再用这两个旧名**。 |
| 许可证 | Apache-2.0，与 Crane（MIT）兼容；Crane 不打包、不 vendoring 它，用户自行安装。 |
| 运行时依赖 | `@agentclientprotocol/sdk` 2.7.0、`@anthropic-ai/claude-agent-sdk` 0.3.326、`zod`、`diff`；`engines.node >= 22`，与 Crane 的 Node ≥ 22.6 一致。也有不依赖 Node 的独立可执行文件（GitHub Release）。 |
| 协议 | 默认 `auto`：客户端在 `initialize` 里请求 v1 就得到 v1，请求 ≥2 才得到**草案** v2。Crane 现有 ACP 客户端发 `protocolVersion: 1`，因此走稳定的 v1 面，不受草案变动影响。 |
| 登录与凭据 | 适配器用 Claude Code 自己的登录（`claude auth login`），读取同一个 `CLAUDE_CONFIG_DIR`。Crane 不读、不存、不转发任何令牌，与现有 stream-json 路径的原则相同。 |
| 审批 | 工具权限请求通过 ACP `session/request_permission` 进入 Crane 的审批卡（手机远程审批照常可用），只会选 `allow_once` / `reject_once`，从不替用户选 "always"。 |
| 代码改动面 | 复用 `src/runtimes/external.ts` 中已在 Gemini / Copilot / Grok 等上验证过的 ACP 传输层；新增的只是"Claude 角色选哪条传输"的分支与回退逻辑。 |

为什么不直接替换 stream-json：v2 仍是草案；适配器版本迭代非常快（11 月内从 0.95 到 0.108）；用户机器上不一定装了它。所以采用"默认 stream-json，按角色开启 ACP，失败自动回退"的方式。

## 2. 如何开启

角色编辑器 →「能力」→ 运行方式选 **Claude Code** →「Claude 后端」选 **ACP 适配器（claude-agent-acp）**，保存即可。等价的角色 JSON：

```json
"runtime": { "kind": "external", "agent": "claude-code", "backend": "acp" }
```

先安装适配器（二选一）：

```sh
npm install -g @agentclientprotocol/claude-agent-acp      # 提供 claude-agent-acp 命令
```

或者不全局安装、固定版本，用 `acpCommand` / `acpArgs`（只能手写在角色 JSON 里，编辑器会原样保留）：

```json
"runtime": {
  "kind": "external", "agent": "claude-code", "backend": "acp",
  "acpCommand": "npx", "acpArgs": ["-y", "@agentclientprotocol/claude-agent-acp@0.108.0"]
}
```

字段说明（`src/types.ts` `ExternalRuntimeConfig`，校验在 `src/runtimes/catalog.ts`）：

| 字段 | 含义 |
| --- | --- |
| `backend` | `"stream-json"`（默认，可省略）或 `"acp"`。只允许用于 `agent: "claude-code"`。 |
| `acpCommand` / `acpArgs` | 适配器的可执行文件与参数，不经过 shell。默认 `claude-agent-acp`、无参数。 |
| `command` | 仍然是 claude CLI 本身；开启 ACP 时作为 `CLAUDE_CODE_EXECUTABLE` 交给适配器，让它用你指定的 claude。未设置时适配器用自带的 Claude Code。 |
| `model` | 以 `ANTHROPIC_MODEL` 环境变量交给适配器（stream-json 路径仍用 `--model`）。 |
| `profileDir` | 照旧映射为 `CLAUDE_CONFIG_DIR`，两条路径共用同一个账号目录。 |

角色卡导出/导入只携带 `kind / agent / model / backend`；`command`、`args`、`acpCommand`、`acpArgs`、`profileDir` 是本机路径或可执行命令，不随卡片流转（防止导入他人卡片时被塞入任意程序）。

## 3. 运行时行为（`src/runtimes/external.ts`）

1. `backend: "acp"` 时先在角色的子进程 PATH 中查找 `acpCommand`（默认 `claude-agent-acp`）。
   - 找不到：在会话里发一条状态提示（含安装命令），本轮直接走 stream-json。
2. 找到：用现有 ACP 客户端驱动它：`initialize(protocolVersion 1)` → `session/new`（或 `session/load` 续接）→ `session/prompt`；`session/cancel` 取消；文件系统与终端能力不向它开放（`fs`/`terminal` = false），MCP 服务器列表为空。
3. 若适配器在**本轮尚未产生任何输出**（无文本、无思考、无工具调用）时就失败（启动崩溃、协议不匹配、退出），发状态提示并把同一轮**只重试一次**走 stream-json。取消（Abort）和中途失败不会重试，避免同一操作执行两次。
4. 会话续接 id 按后端分开记录（`claude-agent-acp` 与 `claude-code` 各存各的），切换后端不会拿错 id。
5. 子进程环境与 stream-json 相同：环境变量白名单、所有角色密钥按值剔除，只额外加入 `CLAUDE_CONFIG_DIR`、可选的 `CLAUDE_CODE_EXECUTABLE`、`ANTHROPIC_MODEL`。
   - 适配器文档提示：经 `CLAUDE_CODE_EXECUTABLE` 指定的 CLI 会在命令行上收到会话的 MCP 服务器配置（同机其他用户可见）。Crane 传的 MCP 列表为空，因此不涉及。

## 4. 子代理与续接（ACP v2）——尚未启用，后续计划

适配器在 v2 上提供 `session/resume`（带 `replay_complete` 的回放）、`session/fork`、`session/list`、`session/close`，以及子代理作为**独立子会话**（需客户端声明 `clientCapabilities.subagents`）。Crane 目前固定协商 v1：

- 续接：v1 的 `session/load` 已经覆盖"同一 Crane 会话下一轮接着上一次的 Claude 会话"，回放内容不会重复显示（已有测试）。
- 子代理：v1 下子代理的活动以父会话里的工具调用出现，照常进入审批卡；不会作为独立会话出现在 Crane 线程列表。

计划（单独 PR，需等 v2 草案稳定）：

1. 在 `acpTurn` 中可选请求 `protocolVersion: 2`，并按 `initialize` 返回值分支；保留 v1 作为默认。用 `CLAUDE_AGENT_ACP_PROTOCOL=v1` 便于回滚。
2. v2 续接改用 `session/resume`，处理 `replay_complete` 前的回放事件（不显示、不入库）。
3. 子代理：声明 `clientCapabilities.subagents`，把子会话映射为 Crane 的委派子会话（复用现有 delegation 的会话与审批模型），父会话里只显示链接。
4. 测试：为 `test/fixtures/agents/fake-acp.mjs` 增加 v2 模式（resume 回放、子会话通知），再加对应用例。

## 5. 测试

- `test/claude-acp.test.ts`：字段校验；默认走 stream-json；ACP 后端的权限审批、模型与 claude 路径传递、`session/load` 续接；适配器缺失时回退；适配器启动即失败时回退一次；编辑器开关的往返。
- 现有 `test/external.test.ts`（stream-json / Codex / 通用 ACP）保持通过。

参考：npm registry `@agentclientprotocol/claude-agent-acp`（0.108.0）；仓库 README（v0.108.0 标签）https://github.com/agentclientprotocol/claude-agent-acp ；旧包废弃说明 https://www.npmjs.com/package/@zed-industries/claude-code-acp 。
