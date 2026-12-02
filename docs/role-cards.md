# 角色卡（Role Cards）

Crane 的每个角色是一个独立 Agent，保存在角色目录（`~/.crane/roles.d/*.json`，内置示例见仓库 `roles/`）。"角色卡"是这些角色的可移植视图：可以新建、编辑、复制、移除、导入、导出为 JSON。

## 1. 调研：同类产品如何建模自定义角色（2026-11）

| 产品 | 概念 | 主要字段 | 模型/工具/权限 | 交换格式 |
| --- | --- | --- | --- | --- |
| SillyTavern | Character Card | `name`、`description`、`personality`、`scenario`、`first_mes`、`alternate_greetings`、`mes_example`、`creator_notes`、`tags`、`character_book`（世界书） | 不含模型、工具或权限，纯叙事 | `chara_card_v2` / `v3` JSON（也嵌在 PNG 中） |
| LobeChat | Agent | `meta { title, avatar(emoji/URL), description, tags, backgroundColor }`；`config { systemRole, model, provider, params, plugins, openingMessage, openingQuestions, fewShots, knowledgeBases }` | 默认模型 + 供应商；`plugins` 为工具列表 | `lobe-chat-agents` schema v1（`identifier` + `meta` + `config`） |
| Cherry Studio | Assistant | `name`、`emoji`（默认 🌟）、`prompt`、`description`、`modelId`（`providerId::modelId`）、`settings`（温度等、`mcpMode`）、关联 MCP 服务器与知识库 | 默认模型含供应商；MCP 模式 disabled/auto/manual | 助手库条目 / 导出 JSON |
| Jan | Assistant | `assistant.json`：`id`、`avatar`（emoji）、`name`、`description`、`model`（`*` = 任意）、`instructions`、`tools`（目前仅 retrieval）、`parameters` | 模型可固定或任意 | 数据目录中的 `assistants/<id>/assistant.json` |

共同点：**名字 + 头像（多为 emoji）+ 简介 + 系统提示 + 默认模型**；进阶的产品再加工具列表与模型参数。差异：只有 SillyTavern 有世界书与多开场白；只有 Crane 有逐风险的权限（read / write / exec / net）、委派与外部 CLI runtime。

来源：SillyTavern 卡片规范（`importCharacterCard` 已实现 v2/v3）；LobeChat `lobehub/lobe-chat-agents` 的 `agent-template-full.json` 与 `schema/lobeAgentSchema_v1.json`；Cherry Studio `src/shared/data/types/assistant.ts` 与助手文档；Jan 文档 "Jan Data Folder → assistants/"。

## 2. Crane 的设计

- **单一事实来源**：角色文件本身。编辑器只读写白名单字段（`EDITABLE_FIELDS`，`src/role.ts`），账号、密钥、工作区、规则、MCP 等内部字段永远不出现在客户端视图里。
- **编辑器字段**：名称、标识、继承、头像（内置立绘 / 印章 / 上传图片 / **字符或 Emoji**）、简介、分组、标签、收藏；人格与系统提示、开场白、备选开场白、示例对话、作者注释、世界书；运行方式、默认模式、**默认模型**、**默认供应商**（号池绑定，保存时经 `POST /api/roles/:id/pool`，密钥仍只在号池中）、委派、工具、权限、记忆。
- **卡片网格**：每张卡显示头像、名称、简介、运行方式与标签；操作为 对话 · 编辑 · 复制 · 导出 · 移除。

### Crane 角色卡 JSON（`crane_role_card` 1.0）

```json
{
  "spec": "crane_role_card",
  "spec_version": "1.0",
  "data": {
    "name": "视频导演", "avatar": "crane:director", "description": "…", "persona": "…",
    "runtime": "agent", "model": "strong", "tools": ["video_plan", "…"],
    "permissions": { "read": "allow", "write": "allow", "exec": "deny", "net": "ask" },
    "greeting": "…", "worldbook": [ … ], "tags": ["video"]
  }
}
```

- 导出：`GET /api/roles/:id/card`。继承的角色会先合并父角色，卡片独立可用；`favorite`、`extends`、账号与本机路径不导出。外部 runtime 只保留 `kind / agent / model / backend`。
- 导入：`POST /api/roles/import { card }` 只生成**预览**，不落盘；用户在编辑器里审阅后再保存。自动识别 Crane、SillyTavern（v2/v3）、LobeChat、Cherry Studio、Jan，以及 Deva Markdown（`{ markdown }`）。
  - 安全：导入的 `write` / `exec` 若为 `allow` 一律降为 `ask`，`defaultMode: act` 降为 `ask`；外部 runtime 的 `command` / `args` 不接受（generic ACP 因此回落为内置 agent）；URL 头像不抓取。
  - 映射：LobeChat `meta.title / avatar / description / tags`、`config.systemRole / model / openingMessage`；Cherry `name / emoji / prompt / model.id`；Jan `name / avatar / instructions / model`（`*` 视为未指定）。插件、MCP、知识库、retrieval 不映射。
- 复制：`POST /api/roles/:id/duplicate { id?, name? }`，默认 id 为 `<id>-copy`（冲突时追加序号），名称为「原名 · 副本」；号池绑定随之复制，手填的账号与密钥不复制。
- 移除：`DELETE /api/roles/:id` 只把角色文件归档到 `.deleted/`，历史对话、记忆、工作区与密钥保留（两步确认）。

## 3. 样式

新组件样式在 `web/rolecards.css`，只使用 `web/theme.css` 的令牌（无颜色字面量、无渐变、无发光）：名称用宋体 display 字体，卡片左上一道赭石细线，次要操作为淡墨按钮。
