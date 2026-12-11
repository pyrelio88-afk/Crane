<div align="center">

<img src="ui/public/icon.png" width="108" alt="Crane" />

# Crane

**一个本地窗口，调度你所有的 Agent、Bot 和账号。**

给同时在用几家官方 CLI 和 API 的人：账号、代理和路由在本机统一管理，<br />
几个 Bot 在同一个项目里点名接力，改文件前先等你批准。

<p>
  <img src="https://img.shields.io/badge/%E7%89%88%E6%9C%AC-0.11.0-2563eb?style=flat-square" alt="版本 0.11.0" />
  <img src="https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-%E6%A1%8C%E9%9D%A2%E7%AB%AF-0078d4?style=flat-square" alt="桌面端" />
  <img src="https://img.shields.io/badge/Android-10%2B-16a34a?style=flat-square&logo=android&logoColor=white" alt="Android 10+" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022.6-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js ≥ 22.6" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-MIT-0ea5e9?style=flat-square" alt="MIT" /></a>
</p>

<h3>
  <a href="#快速开始">快速开始</a>
  &nbsp;·&nbsp;
  <a href="#2-打包桌面端">下载打包</a>
  &nbsp;·&nbsp;
  <a href="docs/reference.md">技术参考</a>
</h3>

<sub><b>中文</b> · <a href="docs/readme/README.en.md">English</a></sub>

</div>

<br />

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme-assets/hero-dark.webp" />
    <img src="docs/readme-assets/hero-light.webp" alt="Crane 工作台：左侧是 Bot、项目和会话三段侧栏，右侧项目会话里码匠和守卫接力修改 README" width="100%" />
  </picture>
</div>

<br />

## Crane 是什么

Crane 是跑在你自己电脑上的 Agent 工作台。Claude Code、Codex、Gemini CLI 这些官方 CLI，DeepSeek、Kimi、通义千问这些 API，都可以接进来，变成一个个有名字、有记忆、有独立工作目录的 Bot。

**适合谁：** 手上有好几个订阅和 Key、每天在几个终端和网页之间切换的人。

**和直接用各家 CLI 或网页比：**

| | 直接用各家 CLI / 网页 | 用 Crane |
| :-- | :-- | :-- |
| 账号 | 每家一个窗口，额度用完手动换号 | Key、订阅和代理都在算力舱，按 10 种路由策略之一自动挑号 |
| 协作 | 在几个窗口之间复制粘贴 | 同一个项目会话里 `@` 点名，几个 Bot 接力 |
| 改动 | 各家权限规则不同 | 写文件、跑命令前统一弹审批卡，改动前自动打检查点 |
| 网络 | 代理断了可能悄悄走直连 | 对话请求绑定专属代理，代理断了直接报错 |

侧栏只有三段：**Bot、项目、会话**。云栖台（算力舱和 Bot 库）放在项目下面。没有模式切换，右边显示什么由侧栏选中的东西决定。

---

## 功能

<table>
  <tr>
    <td width="42%" valign="middle">
      <h3>多 Bot 在一个项目里接力</h3>
      <p>群聊已经并入项目。一个项目会话里可以拉进多个 Bot，用 <code>@成员</code> 点名，或让它们按顺序接力，最后「定稿交付」。</p>
      <ul>
        <li>每条回复标明是谁说给谁的（码匠 → 守卫）</li>
        <li>接力有轮数、Token、费用上限，重复和来回推诿会自动停下</li>
        <li>停止规则和接口见 <a href="docs/roles-talk.md">docs/roles-talk.md</a></li>
      </ul>
    </td>
    <td width="58%" valign="middle">
      <picture>
        <source srcset="docs/readme-assets/relay.webp" type="image/webp" />
        <img src="docs/readme-assets/relay.poster.jpg" alt="项目会话里画师、码匠、守卫三个 Bot 依次接力修改首页" width="100%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td width="58%" valign="middle">
      <picture>
        <source srcset="docs/readme-assets/proxy.webp" type="image/webp" />
        <img src="docs/readme-assets/proxy.poster.jpg" alt="学者的专属代理不可用，回复直接报错并拒绝直连；码匠走正常链路照常回答" width="100%" />
      </picture>
    </td>
    <td width="42%" valign="middle">
      <h3>一号一代理，断了不走直连</h3>
      <p>给 Key 配上代理池后，每把 Key 固定用一个代理。对话请求只走这个代理。</p>
      <p>代理断开时，这一轮直接报错，写明是哪个渠道、为什么，<b>对话请求不会悄悄改走直连</b>。同一项目里其他 Bot 不受影响。</p>
    </td>
  </tr>
  <tr>
    <td width="42%" valign="middle">
      <h3>算力舱：账号、Key 和路由放在一处</h3>
      <p>算力舱分两块：<b>Code 算力舱</b>管本机 CLI 账号和 API 渠道，<b>Bot 账号与平台</b>管 Bot 用的账号。<code>Ctrl+U</code> 随时打开。</p>
      <ul>
        <li>10 种路由策略：权重轮换、顺序优先、低价优先、首字最快、临期优先等</li>
        <li>401/403 停用该号；429 按 <code>Retry-After</code> 退避，最长 1 小时；没有这个头时从 60 秒起翻倍，最长 30 分钟</li>
        <li>已经开始输出的回合不会中途换号</li>
      </ul>
    </td>
    <td width="58%" valign="middle">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/readme-assets/compute-dark.webp" />
        <img src="docs/readme-assets/compute-light.webp" alt="Code 算力舱的 API 渠道页：每个渠道各自选路由策略" width="100%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td width="58%" valign="middle">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/readme-assets/approval-dark.webp" />
        <img src="docs/readme-assets/approval-light.webp" alt="Agent 要写 src/lib/api.ts 时弹出审批卡：拒绝、始终允许、本会话允许、允许一次" width="100%" />
      </picture>
    </td>
    <td width="42%" valign="middle">
      <h3>先审批，再动手</h3>
      <p>Agent 要写文件、跑命令时会停下来，把参数摊开给你看。</p>
      <ul>
        <li>四个选项：拒绝、允许一次、本会话允许、始终允许</li>
        <li>拒绝时可以附一句原因，Agent 按你的话改方案</li>
        <li>改动前自动打检查点，能看差异、能回滚</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="42%" valign="middle">
      <h3>会眨眼的 Bot 形象</h3>
      <p>19 种造型、12 种颜色、6 种表情、10 种配饰，自由组合。</p>
      <ul>
        <li>会眨眼，视线跟着鼠标走，点一下有反馈</li>
        <li>等待回复时会拍翅膀</li>
        <li>不想用内置形象，可以上传自己的头像</li>
      </ul>
    </td>
    <td width="58%" valign="middle" align="center">
      <picture>
        <source srcset="docs/readme-assets/avatar-motion.webp" type="image/webp" />
        <img src="docs/readme-assets/avatar-motion.poster.jpg" alt="Bot 形象眨眼、看向鼠标、点击回弹和等待时拍翅" width="100%" />
      </picture>
      <br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/readme-assets/avatar-picker-dark.webp" />
        <img src="docs/readme-assets/avatar-picker-light.webp" alt="形象编辑器：造型、颜色、表情和配饰" width="80%" />
      </picture>
    </td>
  </tr>
</table>

---

## 支持的模型与 CLI

**官方 CLI 与 ACP Agent**：只驱动你自己装好、自己登录过的官方程序，凭据留在厂商自己的存储里。另有通用 ACP 入口，可以接其他 ACP Agent。

<p align="center">
  <kbd><img src="assets/brand-icons/claude-color.svg" width="16" valign="middle" alt="" /> Claude Code</kbd>
  <kbd><img src="assets/brand-icons/codex-color.svg" width="16" valign="middle" alt="" /> Codex</kbd>
  <kbd><img src="assets/brand-icons/gemini-color.svg" width="16" valign="middle" alt="" /> Gemini CLI</kbd>
  <kbd><img src="assets/brand-icons/githubcopilot.svg" width="16" valign="middle" alt="" /> GitHub Copilot CLI</kbd>
  <kbd><img src="assets/brand-icons/cursor.svg" width="16" valign="middle" alt="" /> Cursor CLI</kbd>
  <kbd><img src="assets/brand-icons/antigravity-color.svg" width="16" valign="middle" alt="" /> Antigravity</kbd>
  <kbd><img src="assets/brand-icons/kimi.svg" width="16" valign="middle" alt="" /> Kimi Code</kbd>
  <kbd><img src="assets/brand-icons/qoder.svg" width="16" valign="middle" alt="" /> Qoder CLI</kbd>
  <kbd><img src="assets/brand-icons/grok.svg" width="16" valign="middle" alt="" /> Grok Build</kbd>
  <kbd><img src="assets/brand-icons/opencode.svg" width="16" valign="middle" alt="" /> OpenCode</kbd>
  <kbd><img src="assets/brand-icons/factory.svg" width="16" valign="middle" alt="" /> Factory Droid</kbd>
  <kbd>goose</kbd>
  <kbd><img src="assets/brand-icons/claude-color.svg" width="16" valign="middle" alt="" /> Claude Agent (ACP)</kbd>
  <kbd><img src="assets/brand-icons/codex-color.svg" width="16" valign="middle" alt="" /> Codex (ACP)</kbd>
  <kbd>通用 ACP</kbd>
</p>

**API 提供方**：内置 76 个预设，下面是其中一部分。任何 OpenAI 或 Anthropic 兼容接口也可以填自定义地址接入。

<p align="center">
  <kbd><img src="assets/brand-icons/openai.svg" width="16" valign="middle" alt="" /> OpenAI</kbd>
  <kbd><img src="assets/brand-icons/anthropic.svg" width="16" valign="middle" alt="" /> Anthropic</kbd>
  <kbd><img src="assets/brand-icons/gemini-color.svg" width="16" valign="middle" alt="" /> Gemini</kbd>
  <kbd><img src="assets/brand-icons/deepseek-color.svg" width="16" valign="middle" alt="" /> DeepSeek</kbd>
  <kbd><img src="assets/brand-icons/moonshot.svg" width="16" valign="middle" alt="" /> Kimi</kbd>
  <kbd>智谱 GLM / Z.ai</kbd>
  <kbd><img src="assets/brand-icons/qwen-color.svg" width="16" valign="middle" alt="" /> 通义千问</kbd>
  <kbd><img src="assets/brand-icons/bailian-color.svg" width="16" valign="middle" alt="" /> 阿里云百炼</kbd>
  <kbd><img src="assets/brand-icons/minimax-color.svg" width="16" valign="middle" alt="" /> MiniMax</kbd>
  <kbd><img src="assets/brand-icons/volcengine-color.svg" width="16" valign="middle" alt="" /> 火山方舟</kbd>
  <kbd><img src="assets/brand-icons/hunyuan-color.svg" width="16" valign="middle" alt="" /> 腾讯混元</kbd>
  <kbd><img src="assets/brand-icons/baiducloud-color.svg" width="16" valign="middle" alt="" /> 百度千帆</kbd>
  <kbd><img src="assets/brand-icons/huaweicloud-color.svg" width="16" valign="middle" alt="" /> 华为云 MaaS</kbd>
  <kbd><img src="assets/brand-icons/stepfun-color.svg" width="16" valign="middle" alt="" /> 阶跃星辰</kbd>
  <kbd><img src="assets/brand-icons/longcat.svg" width="16" valign="middle" alt="" /> LongCat</kbd>
  <kbd><img src="assets/brand-icons/siliconcloud-color.svg" width="16" valign="middle" alt="" /> 硅基流动</kbd>
  <kbd><img src="assets/brand-icons/modelscope-color.svg" width="16" valign="middle" alt="" /> 魔搭</kbd>
  <kbd><img src="assets/brand-icons/openrouter.svg" width="16" valign="middle" alt="" /> OpenRouter</kbd>
  <kbd><img src="assets/brand-icons/grok.svg" width="16" valign="middle" alt="" /> xAI Grok</kbd>
  <kbd><img src="assets/brand-icons/mistral-color.svg" width="16" valign="middle" alt="" /> Mistral</kbd>
  <kbd><img src="assets/brand-icons/groq.svg" width="16" valign="middle" alt="" /> Groq</kbd>
  <kbd><img src="assets/brand-icons/nvidia-color.svg" width="16" valign="middle" alt="" /> NVIDIA NIM</kbd>
  <kbd><img src="assets/brand-icons/azure-color.svg" width="16" valign="middle" alt="" /> Azure OpenAI</kbd>
  <kbd><img src="assets/brand-icons/bedrock-color.svg" width="16" valign="middle" alt="" /> Amazon Bedrock</kbd>
  <kbd><img src="assets/brand-icons/vercel.svg" width="16" valign="middle" alt="" /> Vercel AI Gateway</kbd>
  <kbd><img src="assets/brand-icons/together-color.svg" width="16" valign="middle" alt="" /> Together AI</kbd>
  <kbd><img src="assets/brand-icons/fireworks-color.svg" width="16" valign="middle" alt="" /> Fireworks AI</kbd>
  <kbd><img src="assets/brand-icons/deepinfra-color.svg" width="16" valign="middle" alt="" /> DeepInfra</kbd>
  <kbd><img src="assets/brand-icons/cerebras.svg" width="16" valign="middle" alt="" /> Cerebras</kbd>
  <kbd><img src="assets/brand-icons/perplexity-color.svg" width="16" valign="middle" alt="" /> Perplexity</kbd>
  <kbd><img src="assets/brand-icons/newapi-color.svg" width="16" valign="middle" alt="" /> New API</kbd>
  <kbd><img src="assets/brand-icons/ollama.svg" width="16" valign="middle" alt="" /> Ollama</kbd>
  <kbd><img src="assets/brand-icons/lmstudio.svg" width="16" valign="middle" alt="" /> LM Studio</kbd>
  <kbd><img src="assets/brand-icons/gpustack-color.png" width="16" valign="middle" alt="" /> GPUStack</kbd>
</p>

完整列表见 [技术参考](docs/reference.md#内置供应商与本地网关预设)。

---

## 内置角色

全新安装时，Crane 会把 6 个角色复制到 `~/.crane/roles.d/`：

| 角色 | 擅长 |
| :--- | :--- |
| **码匠** `coder` | 读写代码、跑测试，改动最小，改完一定验证 |
| **画师** `designer` | 前端与视觉，按对比度和配色规则自检 |
| **学者** `writer` | 查本机 Zotero 和一手来源，关键结论记出处 |
| **守卫** `guard` | 只读扫描工作区里疑似泄漏的凭据，报告脱敏结果 |
| **视频导演** `video-director` | 从需求、脚本、分镜到剪辑、字幕和导出 |
| **小鹤** `companion` | 日常聊天，记得你说过的重要事情 |

想自己定义角色？写一个 JSON，用 `"extends"` 继承现成角色再改几项，见 [技术参考](docs/reference.md#立契成形定义与继承角色)。

---

## 快速开始

### 1. 本地运行

只需要 **Node.js ≥ 22.6**，核心没有第三方运行时依赖：

```bash
git clone https://github.com/pyrelio88-afk/Crane.git
cd Crane
npm start
```

### 2. 打包桌面端

| 平台 | 命令 | 产物 |
| :--- | :--- | :--- |
| **Windows / macOS / Linux**（Tauri v2，系统 WebView） | `npm ci && npm --prefix ui ci && npm run build:ui && node scripts/prepare-tauri.mjs && npm --prefix desktop/tauri ci && npm --prefix desktop/tauri run icons && npm --prefix desktop/tauri run build`（需要 Rust，见 [desktop/tauri/README.md](desktop/tauri/README.md)） | `desktop/tauri/src-tauri/target/release/bundle/`（NSIS / dmg / deb / AppImage） |
| **Windows 便携版** | `node desktop/build.mjs` | `dist/Crane/Crane.exe` |

Tauri 版是唯一的正式桌面版（Electron 版已在 0.11.x 移除）。尚不支持的功能见 [desktop/tauri/README.md](desktop/tauri/README.md#功能现状--status)；带专用代理（可带用户名密码）的 Bot 网页、手机连接加密（HTTPS）已支持，平台限制见同一节。

### 3. 手机连接

`android/` 是原生 Android 客户端，需要 Android 10 及以上（minSdk 29），凭据存在系统 Keystore。电脑上运行：

```bash
node bin/crane.js serve --lan --tls
```

终端会打印配对二维码，手机扫一下就连上。也可以在「设置 › 设备与局域网接入」生成配对码。配对码 2 分钟内有效，只能用一次。Tailscale 和自有域名的接法见 [技术参考](docs/reference.md#3-万里应声手机连接与免中继配对)。

---

## 并行工作台

从顶栏打开「并行工作台」，或按 Ctrl+K 搜索「并行」。选择「同题对比」让多个角色分别解题，或选择「分工协作」填写共同目标和各自的任务。每个角色都会创建新会话，并单独消耗额度。

- **隔离代码改动**。在运行目录中选择 Git 项目，Crane 会为每个角色从项目基线创建独立工作树。原目录的未提交改动不会带入。选择「各角色默认目录」时，多个角色可能共用目录。
- **执行中**。关闭面板后任务继续运行。可单独停止已启动的任务，或点「处理审批」进入对应会话。失败或已停止的任务可按原始输入新建会话重试。
- **审阅结果**。点共同改动路径，对照各工作树相对各自 HEAD 的未提交差异。未跟踪文件只列路径。相同路径提示不代表存在合并冲突。不会自动合并、删除分支或清理工作树。
- **保留结果**。工作台保留当前页面最近一批任务，可复制 Markdown 报告。刷新页面后从会话列表继续工作。

## 快捷键

| 快捷键（Windows / macOS） | 功能 |
| :--- | :--- |
| `Ctrl+K` / `⌘K` | 按项目、会话、命令或消息检索。选「需处理」查看待审批项和未读 Bot，再用 ↑ ↓ 选择、Enter 打开 |
| `Ctrl+Shift+P` / `⌘⇧P` | 同上，打开命令面板 |
| `Ctrl+N` / `⌘N` | 新建会话 |
| `Ctrl+U` / `⌘U` | 打开算力舱与额度 |
| `Ctrl+B` / `⌘B` | 显示或隐藏侧栏 |
| `Ctrl+I` / `⌘I` | 展开或收起右侧工作台 |
| `Ctrl+J` / `⌘J` | 代码会话里开关终端；选中 Bot 时打开详情 |
| `` Ctrl+` `` / `` ⌘` `` | 开关终端 |
| `Ctrl+Shift+T` | 恢复刚归档的会话 |
| `Ctrl+,` / `⌘,` | 打开设置 |
| 长按 `Ctrl+Q` | 桌面端退出（短按只提示，防误触） |

---

## 本地开发

| 命令 | 用途 |
| :--- | :--- |
| `npm start` | 启动本地核心服务 |
| `npm run dev:ui` | 前端热更新开发 |
| `npm run build:ui` | 构建前端 |
| `npm run typecheck` | TypeScript 类型检查 |
| `npm run lint` | 代码规范、架构棘轮和 Agent 文档检查 |
| `npm test` | 全部测试（跑在本地假服务器上，不消耗真实 API 额度） |

角色契约、号池路由、安全边界和 HTTP API 见 [技术参考](docs/reference.md)。

---

## 常见问题

<details>
<summary><b>我的 Key 和账号安全吗？</b></summary>

API Key、登录令牌和代理密码都加密存放在本机 `~/.crane/secrets/`，不写进角色配置和对话记录，也不发给模型。官方 CLI 的登录留在厂商自己的存储里，Crane 不读、不存、不转发。每个 CLI 账号用独立的配置目录。

</details>

<details>
<summary><b>Agent 会不会乱改我的文件？</b></summary>

读写限制在角色自己的工作目录里。写文件、执行命令默认先弹审批卡，任何匹配的「拒绝」规则优先。改动前自动打检查点，随时能看差异或回滚。

</details>

<details>
<summary><b>代理断了会怎样？</b></summary>

绑定了专属代理的对话请求会直接报错，不会改走直连。渠道列表里的「测试」按钮走同一条代理，代理不可用时同样直接失败。

</details>

<details>
<summary><b>还有 Code 模式和 Bot 模式吗？</b></summary>

没有了。视图跟着侧栏选中的东西走：选项目会话看代码和终端，选 Bot 看对话和详情。原来的群聊并入了项目。

</details>

<details>
<summary><b>必须装 BotArk 吗？</b></summary>

不需要。Crane 自带网关。BotArk 只是可选的一次性导入来源，导入后不再依赖它。Magpie 集成已移除：旧版本从 Magpie 导入的渠道会标为「已停用」，可直接删除，其他数据不受影响。

</details>

---

## 许可证

以 [MIT 许可证](LICENSE) 开源。界面附带的 OpenDyslexic 字体遵循 SIL OFL 1.1，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
