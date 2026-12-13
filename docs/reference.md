# Crane 技术参考

> 本文是 0.10.1 之前 README 的完整技术内容（角色契约、号池路由、安全架构、HTTP API、目录结构），首页 README 精简后移到这里，并按当前代码校正。

## 一览：为何为「鹤」

Crane 不再区分 Code / Bot 模式：视图跟着侧栏选中的东西走，选项目会话看代码和终端，选 Bot 看对话和详情；`Ctrl+U` 打开算力舱与额度。

- **Crane 自带网关**。Code 通过 Crane 的 `/v1` 接口和共享渠道处理模型请求、路由与用量记录。需要固定本地端口的客户端可以在 Code 算力舱启用独立监听。
- **迁移本机数据**。从 BotArk 导入 Bot、房间、文本历史与账号记录，从 T3 Code 导入隔离 CLI 实例。BotArk 目录须勾选后授权，平台账号在 Crane 的独立分区内登录。
- **Bot 形象**。内置 19 种造型、12 种适配深浅色的颜色、6 种表情和 10 种配饰。对话形象支持眨眼、视线跟随与点击反馈，也可上传自定义头像。
- **双模式可选角色卡注入**：无论在项目会话还是 Bot 对话中，每轮对话均可自由选择 **`不注入角色卡 (纯净直连)`**（剥离 System Persona 与世界书，纯净调用底层模型）或 **`动态注入任意指定角色卡`**。

在 Crane 中，角色不是一段薄薄的 System Prompt，而是一份自足、隔离、可审计的工程契约：

| 维度 | 架构语义与确定性保证 |
|---|---|
| **独立心性 · Persona & Lore** | 专属 `persona`、开场白、对话范例与大小写无关的字面量关键词世界书（`worldbook`），支持单链防环继承（`extends`，深度 ≤ 5）与 SillyTavern v2/v3 角色卡净化导入。 |
| **独立记忆 · Memory & Log** | 互不可见的长期记忆 `MEMORY.md` 与单调递增的崩溃安全事件日志 `<sid>.jsonl`；模型所见历史完全由落盘事件纯函数推导（*model-visible means logged*）。 |
| **独立羽翼 · Tools & Runtime** | 可选内置 `chat`、`agent`（收集上下文 → 行动 → 验证闭环），或通过 `stream-json` / `app-server` / `ACP` 驱动本机 Claude Code、Codex、Gemini、Qoder 等官方 CLI；支持角色专属 `scriptTools` 与零依赖双代际 MCP。 |
| **独立粮仓 · Account Pool** | 角色可挂载专属账号或绑定共享号池；支持 **10 种路由策略**、跨午夜错峰费率 `rateWindows`、BotHub 式 **1:1 固定代理隔离**与通配 `modelMap`。 |
| **独立疆界 · Workspace & Snapshots** | 文件读写严格锁死在角色自有 `workspace` 内，逐级 `lstat` 拒绝符号链接与 Windows Junction 逃逸；每次回合与写操作前自动向隐藏影子 Git 仓库拍下检查点，随时查看 Diff 或无损回滚。 |
| **独立戒律 · Gate & Audit** | `read / write / exec / net` 四类风险默认策略 + `action × glob` 规则链（**任何匹配的 `deny` 永远胜出**）；支持 Plan / Ask / Act 三态与「一次 / 本会话 / 始终」远程审批，全部写入哈希链防篡改审计日志。 |

```text
  Windows / macOS / Linux 原生桌面端        Android 原生客户端 (Keystore + TLS Pinning)        终端 CLI
  (Tauri 独立壳 / C# 便携启动器)             (Wi-Fi 局域网 / Tailscale CGNAT / 自有 HTTPS)    (crane chat)
                 │                                          │                                    │
                 └──────────────────────────────────────────┼────────────────────────────────────┘
                                                            │ Bearer 设备令牌 · REST + 可续传 SSE (?since=)
                                                    ┌───────▼───────┐
                                                    │  Crane Core   │  零运行时 npm 依赖 · Node.js ≥ 22.6
                                                    └───────┬───────┘
                   ┌────────────────────────────────────────┼────────────────────────────────────────┐
                   ▼                                        ▼                                        ▼
     ┌───────────────────────────┐            ┌───────────────────────────┐            ┌───────────────────────────┐
     │ Agent (角色运行时实例)      │            │ ProviderVault & Pool      │            │ VideoStudio & Provenance  │
     │ · Persona / Worldbook     │            │ · AES-GCM / DPAPI 密钥库   │            │ · InkoAI 12 工具视频管线   │
     │ · SessionLog (JSONL 溯源)  │            │ · 10 种 PickMode 路由      │            │ · EBU R128 + faststart    │
     │ · Gate / Rules / Audit    │            │ · 1:1 代理池 / modelMap    │            │ · Zotero + 五元组科研归档  │
     │ · Shadow Git Snapshots    │            │ · UsageLedger & 预算熔断   │            │ · .crane-quarantine 隔离区 │
     └───────────────────────────┘            └───────────────────────────┘            └───────────────────────────┘
```

---

## 六羽分工：内置角色

首次启动时，Crane 会在 `~/.crane/roles.d/` 落盘内置角色模板（仅增量补充，绝不覆盖你的本地修改）：

- **码匠（`coder`）** —— 严谨的软件工程 Agent。读写代码、运行测试、管理影子检查点、按白名单向其他角色委派独立子任务（`task`），支持对话中途插话纠偏（`steer`）与任意节点分叉实验（`fork`）。
- **画师（`designer`）** —— 兼具审美克制与前端实现力的设计师。遵循 60-30-10 配色秩序与 WCAG 对比度准则，可在 `ego lite` 独立浏览器 Space 中打开参考站，并在亮/暗主题与桌面/移动视口下截图自检。
- **学者（`writer`）** —— 讲求出处的研究员。通过回环接口检索本机 Zotero 文献库（`127.0.0.1:23119`）与工作区 `.bib` / `.csl.json`（`zotero_search`），对关键论断建立 SHA-256 逐字引文台账（`evidence_add` / `evidence_check`），并导出含消息、代码哈希、日志、去敏环境与证据复核的五元组可复现包（`provenance_export`）。
- **守卫（`guard`）** —— 克制诚实的本机安全员。只读扫描工作区疑似凭据与 `package-lock` 清单（`workspace_scan`，无漏洞库时显式标注 `CVE=not_checked`，绝不虚报安全）；经 `exec` 单独批准后采集只读 Windows 安全体检（`system_health`）；经 `write` 批准后将研发残余移入 `.crane-quarantine/<batchId>` 可恢复隔离区并校验 SHA-256 原位还原（`workspace_quarantine`）。不做任何攻击或越权操作。
- **视频导演（`video-director`）** —— 全流程 AI 视频工作台入口。AIGC 角色立绘卡当前刻意留空（`card-placeholder`），由引擎注入参照 DomoAI InkoAI 的 12 工具管线：一句话解析平台画幅与分镜锚点（`video_plan` / `video_autopilot`）→ 费用预估确认 → Wan 文生图/图生视频与配音生成 → 多轨非线性剪辑、SRT/WebVTT 字幕与人声压低配乐闪避混音（`video_edit`）→ EBU R128 `-16 LUFS` 响度标准化与 MP4 `+faststart` 优化（`video_optimize`）→ 人工审看通过后导出五件套成片包（`video_export`）。
- **小鹤（`companion`）** —— 温和俏皮的日常聊天伙伴（`chat` 运行时，挂共享号池 `use: "*"`）。用 `remember` 记住用户说过的重要事情，并通过 `recall_memory` 在之后的对话里自然用上；回答简短，像朋友发消息。

---

## 栖木而起：快速开始

### 1. 环境与本地运行

仅需 **Node.js ≥ 22.6**（直接利用 Node 原生 TypeScript 类型剥离运行，根目录 `package.json` **零运行时第三方依赖**）：

```bash
git clone https://github.com/pyrelio88-afk/Crane.git
cd Crane
npm start
```

### 2. 原生桌面端构建与安装

Crane 交付真正的原生桌面与移动客户端，而非套壳网页：

- **Tauri v2 跨平台桌面端**（唯一的正式桌面版；系统 WebView，内嵌本地 Core 生命周期管理、系统托盘与单次安全自举，支持 Windows NSIS / macOS DMG / Linux AppImage & deb；需要 Rust，未支持的功能见 `desktop/tauri/README.md`）：
  ```bash
  npm ci && npm --prefix ui ci && npm run build:ui
  node scripts/prepare-tauri.mjs
  npm --prefix desktop/tauri ci && npm --prefix desktop/tauri run icons
  npm --prefix desktop/tauri run build   # 产物位于 desktop/tauri/src-tauri/target/release/bundle/
  ```
- **Windows 零依赖便携版**（使用系统自带 `.NET Framework` `csc.exe` 编译原生托盘启动器并打包运行时）：
  ```bash
  node desktop/build.mjs # 产物位于 dist/Crane/Crane.exe
  ```

### 3. 万里应声：手机连接与免中继配对

`android/` 目录提供原生 Java Android 客户端工程（Android 10+ / API 29+，凭据经 Android Keystore AES-GCM 硬件级加密存储）。支持三种完全自主的连接拓扑：

1. **家庭 Wi-Fi / Tailscale / WireGuard 私网直连（推荐开启 `--tls`）**：
   ```bash
   node bin/crane.js serve --lan --tls
   ```
   本机自动签发 TLS 证书并计算叶子证书 SHA-256 指纹；打开「设置 › 设备与局域网接入」生成 **2 分钟有效的一次性配对二维码**（支持在多块网卡与 `100.64.0.0/10` Tailscale 地址间一键切换），手机扫码即完成 `crane://pair?...&cert256=` 指纹钉扎配对。
2. **自有服务器 / 域名反向代理（API-only 模式）**：
   ```bash
   node bin/crane.js serve --api-only --public-url https://crane.example.com
   ```
   仅监听 `127.0.0.1` 并关闭全部静态网页资源，由同机 Caddy / Nginx 终止外部 HTTPS 并覆盖转发 `X-Forwarded-For` 以执行来源级配对限流（单 IP 10 分钟限错 5 次，全局 20 次）。
3. **纯内网受控调试**：`node bin/crane.js serve --lan`（明文 HTTP，仅限完全信任的隔离家庭网络）。

### 4. 终端直连常用命令

```bash
node bin/crane.js chat coder                       # 终端流式对话（支持 /mode, /todo, /compact）
node bin/crane.js chat coder --mode plan           # 以只读规划模式启动，批准计划后再落盘修改
node bin/crane.js rewind coder                     # 浏览隐藏 Git 检查点；加 <id> --diff / --yes 查看差异或回滚
node bin/crane.js memory coder tidy                # 调用快模型归并去重长期记忆（旧文件自动归档不删）
node bin/crane.js roles                            # 查看已加载角色、继承关系与工具摘要
node bin/crane.js accounts                         # 检查号池健康度、冷却倒计时与代理绑定
node bin/crane.js accounts test coder              # 对角色号池逐槽发送 1-token 真实连通性探测
node bin/crane.js accounts batch-keys <id> <file>  # 多分隔符批量导入 API Key（自动去重与保留权重）
node bin/crane.js usage --since 7d                 # 按角色 / 账号 / 模型统计 Token 与成本
node bin/crane.js devices                          # 查看已配对手机与桌面端；devices revoke <id> 即时吊销并断流
```

---

## 活水号池：多源路由与凭据隔离

Crane 将密钥管理与模型调度拆分为两层：**加密保险库（`ProviderVault`）** 负责保管凭据与探测模型，**角色账号池（`AccountPool`）** 负责按实时健康度、价格窗口与会话亲和度选路。任何 API Key、OAuth 令牌或代理密码均加密存于 `~/.crane/secrets/`，永不进入角色 JSON、前端视图、会话日志或模型上下文。

### 内置供应商与本地网关预设

| 类别 | `preset` 标识 | 协议与特性说明 |
|---|---|---|
| **主流大模型官方 API** | `deepseek` / `deepseek-anthropic`、`kimi-cn` / `kimi-intl`、`glm-cn` / `zai`、`qwen-cn` / `qwen-intl`、`gemini`、`openai`、`anthropic` | 自动填充官方端点、认证头与默认环境变量名；支持角色级模型别名映射（绝不静默降级）。 |
| **会员 / Token Plan 官方 Key** | `kimi-code-cn` / `intl`（含 Anthropic 协议）、`minimax-m-plan*`、`mimo-token-plan-*`（CN / SGP / AMS） | 严格遵循各家公开文档要求（如真实上报 `User-Agent: Crane/<当前版本>`，即 `package.json` 的 version），不仿冒私有客户端 ID。 |
| **聚合路由与本地推理** | `openrouter`、`siliconflow-cn` / `intl`、`ollama`（`:11434`）、`lmstudio`（`:1234`） | 本地无密钥服务自动启用 `keyOptional: true`。 |
| **自建多号池与本地网关** | `hark2api`（`:18611`）、`muse-local`（`:18612`）、`new-api`（`:3000`，兼容 One API / BotHub） | 支持 `crane://import-provider` 链接导入、通配模型映射与独立代理槽。 |
| **原生 ChatGPT 登录** | 号池面板「用 ChatGPT 登录」 | 依 OpenAI 公开开源规范实现动态客户端注册、PKCE S256、JWKS RS256 验签与令牌轮换，直连 `/v1/responses`（`store: false`）。 |

### 十种路由模式与高阶特性

- **10 种 `PickMode`**：
  - `rotate`（按权重随机摊平）、`order`（严格按序故障转移）、`weight`（`okCount ÷ weight` 确定性平滑比例分配）；
  - `cheap`（结合价格表与跨午夜 `rateWindows` 时段折扣，闲时低价槽优先）、`expiring`（临期 Key 或最快重置窗口优先）；
  - `usage`（成功回合最少优先）、`fast`（实测首字延迟 TTFT 最快优先）、`drain`（粘住上次成功账号直至冷却）；
  - `smart`（有余量且最早重置优先）、`pace`（`剩余额度 ÷ 距重置小时数` 最高优先）。
- **细粒度故障状态机**：`400/422` 直接报错不切号；`404` 标记该槽位不支持当前模型；`401/403` 自动停用（或达到 `autoDisableAfter` 连续失败阈值熔断）；`402` 余额不足休息 30 分钟；`429` 严格读取 `Retry-After` 退避；**一旦向客户端吐出首个正文 Token，本回合绝不中途换号拼接**。
- **1:1 代理池隔离与 CC Switch 导出**：为厂商配置代理池后，每把 Key 固定分配唯一代理槽位（释放后才回收），前端仅展示脱敏地址；可通过 `GET /api/pool/:id/cli-snippet` 生成面向 Claude / Codex / Gemini CLI 的 `~/.crane/profiles/` 隔离环境脚本，不污染全局配置。

---

## 立契成形：定义与继承角色

每个角色对应 `~/.crane/roles.d/<id>.json`。派生角色可通过 `"extends"` 继承父角色并只覆写关心的字段，同时自动拥有独立工作区与记忆：

```json
{
  "id": "paper-reviewer",
  "name": "论文审稿员",
  "extends": "writer",
  "avatar": "crane:scholar",
  "description": "继承自学者，专注同行评议、引文核验与可复现归档审查",
  "persona": "你是一位严谨克制的同行审稿人。核对每处一手文献与实验脚本哈希，未核实处直言未知。",
  "runtime": "agent",
  "defaultMode": "plan",
  "model": "strong",
  "fastModel": "fast",
  "runtimeOptions": {
    "maxSteps": 35,
    "temperature": 0.2,
    "retryEmptyOnce": true,
    "timeouts": { "firstByteMs": 90000, "idleMs": 180000, "totalMs": 600000 }
  },
  "accounts": [{ "id": "shared", "use": "*" }],
  "tools": [
    "read_file", "write_file", "edit_file", "list_dir", "grep",
    "web_fetch", "zotero_search", "evidence_add", "evidence_list", "evidence_check",
    "provenance_export", "browser", "remember"
  ],
  "scriptTools": [
    {
      "name": "word_count_md",
      "description": "统计工作区 Markdown 字数",
      "command": "node -e \"console.log(process.env.CRANE_TOOL_ARGS)\"",
      "risk": "exec"
    }
  ],
  "delegates": ["coder"],
  "permissions": { "read": "allow", "write": "ask", "exec": "ask", "net": "allow" },
  "rules": [
    { "action": "write", "pattern": "reviews/**", "effect": "allow" },
    { "action": "write", "pattern": ".git/**", "effect": "deny" }
  ],
  "network": { "mode": "open", "allowPrivate": ["127.0.0.1:23119"] },
  "context": { "compactAt": 0.8, "toolOutputMaxChars": 16000 },
  "budget": { "daily": 15, "monthly": 200 },
  "snapshots": { "enabled": true }
}
```

### 驱动本机外部官方 Agent（T3 Code 式 Runtime）

除内置引擎外，角色可将 `runtime` 指向本机已安装并自行登录的官方 CLI，并通过 `profileDir` 隔离不同角色的账号配置（权限请求同样汇聚为 Crane 手机/桌面审批卡）：

```json
"runtime": { "kind": "external", "agent": "claude-code", "profileDir": "~/.crane/profiles/work-claude" }
```

已内置适配：`claude-code`（stream-json）、`codex`（app-server JSON-RPC），以及标准 ACP 通道的 `gemini`、`copilot`、`droid`、`grok`、`opencode`、`qoder`、`kimi`、`goose`、`cursor-agent` 与自定义 ACP 命令。

---

## 机枢深处：运行时与安全架构

1. **事件溯源、分叉与插话（`src/session.ts`, `src/engine.ts`）**
   会话日志每次写入均立即 flush，损坏的末尾半行在启动时自动备份并截断修复。运行中发出的新消息可作为 `steer` 在下一步模型推理前无缝注入当前回合，或排入 `queue` 在回合结束后自动续跑；`forkSession` 可在任意历史事件点切出平行分支而不污染原对话。
2. **最小窗口自适应压缩（`src/context.ts`）**
   每步发请求前对比本回合**所有可用账号中最小的上下文窗口**，达到 `compactAt`（默认 80%）时生成可恢复的 `compaction` 事件，并从磁盘重新装配人格、`AGENTS.md`/`CLAUDE.md`、待办、计划与最近修改的 5 个文件；超长工具输出仅将头尾送入模型，全文落盘供 `read_output` 按字符偏移翻阅。
3. **与 `ego lite` 浏览器共生（`src/ego.ts`, `src/tools/browser.ts`）**
   每段对话拥有固定命名的独立 `ego lite` Space，角色以完整脚本驱动多步浏览与截图；一旦遇到登录、二次验证或验证码，立即调用 `task.handOff()` 挂起并在侧栏亮起「等你接手」，由用户在浏览器内亲自完成后一键续跑，密码与验证码永不经过模型。
4. **纵深防御边界（`src/security/`）**
   - **子进程环境净化**：`bash`、脚本工具、MCP 与外部 CLI 仅接收白名单基础环境变量，名称疑似凭据的变量与所有角色已知密钥按值双重剥离。
   - **逐跳防 SSRF**：`safeFetch` 在每次连接及每一跳重定向时解析 DNS 并拦截回环、RFC1918 私网、CGNAT 与链路本地地址（除非在角色 `network.allowPrivate` 中显式豁免如本机 Zotero 端口）。
   - **防链接逃逸与防篡改审计**：`safePath` 逐级 `lstat` 校验工作区祖先链；MCP 工具描述按 SHA-256 锁定（`mcp-pins`），描述异动即阻断重审；关键操作全部记入 SHA-256 哈希链审计日志（`GET /api/audit/verify`）。

---

## 接口经纬：CLI 与 HTTP API

### 项目删除与恢复

- `GET /api/projects/:id/contents` 返回 `projectId`、`count`、`rooms`、`sessions`、`botSessions` 和不透明的 `revision`。确认删除时，Web 将本次预览的值作为 `If-Match: "<revision>"`（含双引号）发送给 `DELETE /api/projects/:id`。清单变更（包括同数量换会话）返回 409、`code: project_contents_changed`，不移动任何内容。重新读取后由用户再次确认。没有这个请求头的旧客户端仍按删除时的清单执行，**没有**防过期确认保护。
- 同一服务内，按项目排队创建会话及绑定工作区；期间删除项目返回 409、`code: project_mutation_in_progress`。会话运行中或待审批仍会阻止删除。删除只移至回收区，保留工作区和绑定。`POST /api/projects/:id/restore` 的 `restored` 为实际恢复数量；如有 `missing`，表示部分内容未恢复。成功返回后恢复清单已用完。
- 直接绑定或从工单创建会话时，显式项目 ID 指向回收区的项目即返回 404，即使附带仓库路径。仍可只传 `repoPath`，也可与未登记的临时标签一起用。省略 ID 时沿用 `default` 标签；显式的 `default` 按项目 ID 检查。新工作区无法安全回滚时，不强删用户改动；本机 `state/pending-worktrees/` 保留操作记录供人工核对，不会在下次启动自动清理用户文件。

**项目回收区**：`GET /api/project-trash` 返回 `{projects, unreadable}`，包括项目名称、ID、删除时间、恢复状态、会话标题及本次回收记录的 `revision`。新客户端恢复时把该值（或刚才删除响应中的 `trashRevision`）以双引号包住放入 `If-Match`。这不是删除前的清单修订号。记录已变化时返回 409 `project_trash_changed`，重新读取后再确认。未提供修订号的旧客户端仍可恢复新版记录，但不能识别过期的恢复请求。

- 含旧版群聊或 Code 会话的清单缺少删除批次。旧客户端未经核对直接恢复，会收到 409 `project_restore_review_required`，原记录不动。新版用户核对后可以恢复项目及来源可核实的会话；不能验证的会话不会迁回。完整恢复与部分恢复均不能重复提交。
- `partial` 记录只供核对遗漏项，不重复还原整个项目。早期归档没有逐条结果时只标为无法核实。不要凭同名文件猜测归属。
- 遗漏的 Code 会话找回原存档后，刷新回收区。只有 `partial` 行上 `state: "bound"`、`canRestoreBound: true` 的 Code 项可另行确认**恢复到原项目**。核对当前项目名 `targetName` 与项目 ID 后，向 `POST /api/projects/:id/restore-bound` 发送该行带双引号的 `If-Match` 和 `{index}`（从 0 起的行内下标）。成功返回 `{ok:true, roleId, sessionId, projectId}`。这只迁回指定会话及其输出，不重建绑定、不改动工作区文件。当前项目须由同一删除批次恢复，原有绑定和完整会话存档均须核对一致；早期记录缺少依据，或项目已重新创建时，不能据此恢复。不要为恢复而解绑。
- 仅当遗漏项明确返回 `canRestoreDetached: true` 时，用户可另行确认将这条 Code 会话恢复为独立会话，不重建项目绑定或工作区。向 `POST /api/projects/:id/restore-detached` 发送该行带双引号的 `If-Match` 与 `{index}`（从 0 起的行内会话下标）。成功返回 `{ok:true, roleId, sessionId}`。失败时重新核对，不自动重试。
- 部分恢复后，如遗漏的群聊存档无法核对，请先在原电脑检查备份。找回原存档后刷新回收区，**不会**自动归回项目。仅当该行是 `partial` 且遗漏项是 `kind: "room"`、`state: "separate"`、`canRestoreRoom: true` 时，用户可另行确认恢复为独立群聊。向 `POST /api/projects/:id/restore-room` 发送该行带双引号的 `If-Match` 和 `{index}`（从 0 起的行内下标）。提交时重新核对删除批次和原记录；成功返回 `{ok:true, roomId}`，原清单保留，群聊不归入任何项目。失败时刷新核对，不自动重试。

### 接口一览

除 `GET /api/ping` 与 `POST /api/pair` 外，所有 HTTP 接口均要求 `Authorization: Bearer <设备令牌>`（SSE 端点另支持 60 秒单次 `?ticket=`）并校验同源防跨站请求：

| 领域 | 方法与路径 | 说明 |
|---|---|---|
| **配对与设备** | `POST /api/pair` · `POST /api/devices/pair` · `GET\|DELETE /api/devices[/:id]` · `GET /api/connection` | 一次性配对码兑换、生成配对码、设备查看/吊销、多网卡地址与 TLS 指纹查询 |
| **全局同步** | `GET /api/events` · `GET /api/threads` · `POST /api/threads/flags` · `GET /api/search?q=` | 全局多端实时 SSE 总线、跨角色/群组统一会话流、置顶与归档标记、全文检索 |
| **群组与讨论** | `GET\|POST /api/rooms` · `POST /api/rooms/:id/messages\|/cancel` · `GET /api/rooms/:id/events` · `GET\|POST /api/rooms/:id/discussion` · `POST .../discussion/pause\|resume\|stop` | 多角色群组、角色互相回答（每条带「甲 → 乙」）、讨论 / 辩论模式（轮数、同意 / 结论停止、token 上限、重复与来回打转检测），详见 [docs/roles-talk.md](roles-talk.md) |
| **角色与自检** | `GET\|POST /api/roles` · `GET\|PATCH /api/roles/:id/config` · `DELETE /api/roles/:id` · `POST /api/roles/import` · `POST /api/roles/:id/eval` | 角色管理、安全脱敏编辑、保留数据的角色归档、角色卡预览导入、离线人格与边界压测 |
| **会话与流** | `GET\|POST /api/roles/:id/sessions` · `GET /api/roles/:id/sessions/:sid[/events\|/state\|/routing]` · `POST .../messages\|/cancel\|/mode\|/compact\|/fork` · `GET\|POST\|DELETE .../queue[/:qid]` | 会话创建、SSE 断线续传、状态与路由决策时间线、发消息、取消、切模式、压缩、分叉、插话与排队 |
| **审批与快照** | `GET /api/approvals` · `POST /api/approvals/:id` · `GET /api/roles/:id/checkpoints` · `GET .../diff` · `POST .../restore` | 工具/计划远程四级审批、影子 Git 检查点列表、Diff 预览与带保险检查点的无损回滚 |
| **号池与用量** | `GET\|POST /api/pool` · `PATCH\|DELETE /api/pool/:id` · `POST /api/pool/import-uri` · `POST /api/pool/:id/keys[/batch]` · `GET /api/pool/:id/cli-snippet` · `GET /api/usage` | 厂商与多 Key 管理、URI 导入、批量导 Key、CC Switch 脚本生成、用量成本统计 |
| **视频工作室** | `GET\|POST /api/roles/:id/video/projects` · `GET /api/roles/:id/video/projects/:pid` · `POST .../edit\|/optimize\|/review` · `GET .../assets/:aid` | InkoAI 一句话企划、非线性自动剪辑、响度与流式优化、人工审看门禁及 RFC 9110 Range 媒体流 |
| **群聊与运维** | `GET\|POST /api/rooms` · `POST /api/rooms/:id/messages\|/cancel` · `GET /api/ego` · `GET /api/audit[/verify]` · `GET\|PATCH /api/settings` | 鹤群协作、ego lite Space 状态与接手恢复、审计哈希链校验、带 CAS 版本号的跨设备设置同步 |

### 目录结构速览

```text
src/
  engine.ts · role.ts · session.ts · context.ts   # 核心引擎、角色契约与继承、事件溯源日志、窗口压缩
  accounts.ts · routing.ts · vault.ts · usage.ts  # 号池故障状态机、10 模式路由与时段费率、加密库、成本账本
  video.ts · video-media.ts · ego.ts · rooms.ts   # AI 视频工作室、FFmpeg/纯 TS 媒体引擎、ego 浏览器、群聊
  mcp.ts · skills.ts · snapshots.ts · server.ts   # 零依赖 MCP、SKILL.md 渐进加载、影子 Git、HTTP/SSE 服务
  botark-migrator.ts · bots.ts · quota-aggregator.ts # 零依赖 BotArk LevelDB 迁移、双模式 Bot 名册与统一多源额度池
  providers/ · runtimes/ · tools/ · security/     # 模型协议适配、内置/外部 Runtime、工具集（含 Zotero/Guard）、安全基线
ui/                                               # React 19 + Vite + Tailwind v4 双模式工作台（84 品牌矢量图标与灵动 Bot 造型）
desktop/                                          # Tauri v2 跨平台桌面壳 (desktop/tauri/) 与 Windows C# 启动器
android/                                          # Android 10+ 原生客户端（Keystore 加密 + 证书指纹钉扎）
roles/ · docs/ · test/                            # 内置角色卡、架构边界文档与 2000+ 本地假服务器回归测试（core + UI）
```

---

## 验证与许可

全部测试均基于仓库内自建的本地模拟服务器（覆盖 OpenAI / Anthropic / Responses 流式协议、双代际 MCP、OAuth PKCE 及纯 TS 媒体合成），不消耗任何真实 API 额度：

```bash
npm test
```

以 **MIT** 许可证开源（见 [LICENSE](../LICENSE)）；随界面分发的 OpenDyslexic 易读字体遵循 SIL Open Font License 1.1（见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)）。
