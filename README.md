<div align="center">

<img src="ui/public/icon.png" width="108" alt="Crane" />

# Crane

**把 Agent、Bot、API 和订阅，收进同一个本地工作台。**

每个角色有自己的模型、记忆、凭据、权限和工作目录，互不串味。<br />
写代码用 **Code 模式**，日常对话和多 Bot 群聊用 **Bot 模式**，算力和账号由 Crane 在本机统一调度。

<p>
  <img src="https://img.shields.io/badge/%E7%89%88%E6%9C%AC-0.10.1-2563eb?style=flat-square" alt="版本 0.10.1" />
  <img src="https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-%E6%A1%8C%E9%9D%A2%E7%AB%AF-0078d4?style=flat-square" alt="桌面端" />
  <img src="https://img.shields.io/badge/Android-10%2B-16a34a?style=flat-square&logo=android&logoColor=white" alt="Android 10+" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022.6-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js ≥ 22.6" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/%E8%AE%B8%E5%8F%AF%E8%AF%81-MIT-0ea5e9?style=flat-square" alt="MIT" /></a>
</p>

<h4>
  <a href="#-快速开始">⚡ 快速开始</a>
  &nbsp;·&nbsp;
  <a href="#-常用快捷键">⌨️ 快捷键</a>
  &nbsp;·&nbsp;
  <a href="#-常见问题">❓ 常见问题</a>
  &nbsp;·&nbsp;
  <a href="docs/reference.md">📚 技术参考</a>
</h4>

</div>

<br />

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme-assets/hero-dark.webp" />
    <img src="docs/readme-assets/hero-light.webp" alt="Crane 工作台：左侧 Bot、项目、群聊与会话，右侧对话区" width="100%" />
  </picture>
</div>

---

## ✨ 一个窗口，管好所有助手

<table>
  <tr>
    <td width="44%" valign="middle">
      <h3>1. 侧栏只有四段，一眼看全</h3>
      <p>左侧按 <b>Bot → 项目 → 群聊 → 会话</b> 排好，同一条目不会出现两次。项目里的会话嵌在项目下面，没有内容的段落自动隐藏。</p>
      <ul>
        <li>点区头就能折叠，下次打开还记得</li>
        <li>「未读」「运行中」「已归档」都在筛选按钮里</li>
        <li>左上角「+」是唯一的新建入口</li>
        <li><code>Ctrl+B</code> 把整个侧栏收成一条细栏</li>
      </ul>
    </td>
    <td width="56%" valign="middle" align="center">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="docs/readme-assets/sidebar-dark.webp" />
        <img src="docs/readme-assets/sidebar-light.webp" alt="精简后的侧栏" width="62%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td width="56%" valign="middle">
      <img src="docs/readme-assets/room-light.webp" alt="多 Bot 群聊：缺配置时点名提示并给出去配置按钮" width="100%" />
    </td>
    <td width="44%" valign="middle">
      <h3>2. 多 Bot 群聊，谁出问题一看便知</h3>
      <p>把几个 Bot 拉进同一个群，用 <code>@成员</code> 点名或让它们自动接力，最后「定稿交付」。</p>
      <p>某个成员没配模型、缺 Key、登录过期或已归档时，错误行会<b>点名是哪个 Bot、缺什么</b>，旁边直接给「去配置」或「恢复 Bot」。</p>
      <p>Agent 要写文件、跑命令时会停下来等你：拒绝、允许一次、本会话允许或始终允许。接力和讨论的停止规则见 <a href="docs/roles-talk.md">docs/roles-talk.md</a>。</p>
    </td>
  </tr>
</table>

---

## 🔋 算力舱：账号、Key 和路由放在一处

<div align="center">
  <img src="docs/readme-assets/compute-light.webp" alt="Code 算力舱与额度" width="88%" />
</div>

<br />

<table>
  <tr>
    <td width="33%" valign="top">
      <h4>🔌 本机 CLI 与 API 一起用</h4>
      探测本机已登录的 Claude Code、Codex、Gemini 等官方 CLI，也能接 DeepSeek、Kimi、GLM、Qwen、OpenRouter、Ollama 等 API。每个 CLI 账号有独立的配置目录。
    </td>
    <td width="33%" valign="top">
      <h4>🧭 10 种路由策略</h4>
      按权重轮换、按顺序兜底、挑最便宜、挑最快、先用快过期的……出错时按状态码处理：401/403 停用、429 按 <code>Retry-After</code> 退避。已经开始输出的回合不会中途换号。
    </td>
    <td width="34%" valign="top">
      <h4>🛡️ 一号一 IP，代理断了就停</h4>
      给 Key 配代理池后，每把 Key 固定一个代理。代理断开时请求直接报错，<b>不会悄悄改走直连</b>。所有凭据加密存在本机，不进对话、不进日志。
    </td>
  </tr>
</table>

用 `Ctrl+U` 随时打开当前模式的算力舱。从 Magpie、BotArk、T3 Code 迁移账号、Bot 和历史记录，也在这里一键完成。

---

## 🐣 会眨眼的 Bot 形象

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme-assets/avatars-dark.webp" />
    <img src="docs/readme-assets/avatars-light.webp" alt="Bot 形象的不同造型与表情" width="92%" />
  </picture>
</div>

<br />

内置 **13 种造型、11 种颜色**，深浅色主题都好看。对话里的形象会眨眼、视线跟着鼠标走，点一下有反馈。小尺寸下只保留一个配饰，侧栏里也清清楚楚。不喜欢的话，可以上传自己的头像。

---

## 🧑‍🔧 五个现成角色

第一次启动时，Crane 会在 `~/.crane/roles.d/` 放好 5 个角色模板，只补不改你的本地修改：

| 角色 | 擅长 |
| :--- | :--- |
| **码匠** `coder` | 读写代码、跑测试，改之前自动打检查点，随时回滚 |
| **画师** `designer` | 前端与视觉，会在亮暗主题和不同窗口宽度下截图自检 |
| **学者** `writer` | 查本机 Zotero 文献，给关键结论记出处并可复核 |
| **守卫** `guard` | 只读扫描工作区里疑似泄漏的凭据和依赖清单 |
| **视频导演** `video-director` | 从一句话企划到剪辑、字幕、响度标准化的视频流程 |

想自己定义角色？写一个 JSON，用 `"extends"` 继承现成角色再改几项即可，详见 [技术参考](docs/reference.md#立契成形定义与继承角色)。

---

## ⚡ 快速开始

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
| **Windows**（Electron 安装包） | `cd desktop/electron && npm install && npm run dist:win` | `desktop/electron/dist/` |
| **macOS / Linux**（Electron） | 同上，改用 `npm run dist:mac` 或 `npm run dist:linux` | `desktop/electron/dist/` |
| **Windows 便携版** | `node desktop/build.mjs` | `dist/Crane/Crane.exe` |

### 3. 手机连接

`android/` 是原生 Android 客户端（Android 10+，凭据存在系统 Keystore）。电脑上运行：

```bash
node bin/crane.js serve --lan --tls
```

然后在「设置 › 连接与设备」生成二维码，手机扫一扫就配对好了。二维码 2 分钟内有效，只能用一次。也支持 Tailscale 和自有域名，见 [技术参考](docs/reference.md#3-万里应声手机连接与免中继配对)。

---

## ⌨️ 常用快捷键

| 快捷键（Windows / macOS） | 功能 |
| :--- | :--- |
| `Ctrl+K` / `⌘K` | 全局搜索命令和对话 |
| `Ctrl+U` / `⌘U` | 打开算力舱与额度 |
| `Ctrl+B` / `⌘B` | 显示或隐藏侧栏 |
| `Ctrl+J` / `⌘J` | Code 模式开关终端；Bot 与群聊打开详情 |
| `Ctrl+I` / `⌘I` | 展开或收起右侧工作台 |
| `Ctrl+Shift+P` / `⌘⇧P` | 命令面板 |
| `Ctrl+Shift+T` | 恢复刚关闭的会话 |

---

## 🧰 本地开发

| 命令 | 用途 |
| :--- | :--- |
| `npm start` | 启动本地核心服务 |
| `npm run dev:ui` | 前端热更新开发 |
| `npm run build:ui` | 构建前端 |
| `npm run typecheck` | TypeScript 类型检查 |
| `npm run lint` | 代码规范与架构棘轮检查 |
| `npm test` | 全部测试（全部跑在本地假服务器上，不消耗真实 API 额度） |

想了解角色契约、号池路由、安全边界和 HTTP API，看 [**技术参考**](docs/reference.md)。

---

## ❓ 常见问题

<details>
<summary><b>我的 Key 和账号安全吗？</b></summary>

所有 API Key、登录令牌和代理密码都加密存放在本机 `~/.crane/secrets/`，不会写进角色配置、对话记录或发给模型。每个 CLI 账号使用独立的配置目录，两个实例不能共用同一个目录。

</details>

<details>
<summary><b>Agent 会不会乱改我的文件？</b></summary>

读写被限制在角色自己的工作目录里，符号链接逃逸会被拦下。写文件、执行命令、联网默认按策略询问你，任何匹配的「拒绝」规则都优先。每次改动前会自动打检查点，随时能看差异或回滚。关键操作记在防篡改的审计日志里。

</details>

<details>
<summary><b>必须装 Magpie 或 BotArk 吗？</b></summary>

不需要。Crane 自带网关。Magpie 和 BotArk 只是可选的一次性迁移来源，导入后不再依赖它们。

</details>

---

<div align="center">
  以 <a href="LICENSE"><b>MIT 许可证</b></a> 开源。界面附带的 OpenDyslexic 字体遵循 SIL OFL 1.1（见 <a href="THIRD_PARTY_NOTICES.md">THIRD_PARTY_NOTICES.md</a>）。
</div>
