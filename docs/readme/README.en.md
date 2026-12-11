<div align="center">

<img src="../../ui/public/icon.png" width="108" alt="Crane" />

# Crane

**One local window for all your agents, bots and accounts.**

For people who already use several official CLIs and APIs: accounts, proxies and routing are managed on your machine,<br />
several bots hand work to each other inside one project, and file changes wait for your approval.

<p>
  <img src="https://img.shields.io/badge/version-0.11.0-2563eb?style=flat-square" alt="Version 0.11.0" />
  <img src="https://img.shields.io/badge/Windows%20%C2%B7%20macOS%20%C2%B7%20Linux-desktop-0078d4?style=flat-square" alt="Desktop" />
  <img src="https://img.shields.io/badge/Android-10%2B-16a34a?style=flat-square&logo=android&logoColor=white" alt="Android 10+" />
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022.6-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js ≥ 22.6" />
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MIT-0ea5e9?style=flat-square" alt="MIT" /></a>
</p>

<h3>
  <a href="#quick-start">Quick start</a>
  &nbsp;·&nbsp;
  <a href="#2-build-the-desktop-app">Download &amp; build</a>
  &nbsp;·&nbsp;
  <a href="../reference.md">Technical reference</a>
</h3>

<sub><a href="../../README.md">中文</a> · <b>English</b></sub>

</div>

<br />

<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../readme-assets/hero-dark.webp" />
    <img src="../readme-assets/hero-light.webp" alt="The Crane workbench: a sidebar with Bots, Projects and Sessions on the left; on the right, coder and guard bots take turns editing a README in a project session" width="100%" />
  </picture>
</div>

<br />

## What Crane is

Crane is an agent workbench that runs on your own computer. Official CLIs such as Claude Code, Codex and Gemini CLI, and APIs such as DeepSeek, Kimi and Qwen, plug in as bots, each with its own name, memory and working directory.

**Who it is for:** people with several subscriptions and keys who switch between terminals and web pages all day.

**Compared with using each CLI or web app directly:**

| | Each CLI / web app on its own | Crane |
| :-- | :-- | :-- |
| Accounts | One window per vendor; switch accounts by hand when quota runs out | Keys, subscriptions and proxies live in the compute bay; one of 10 routing strategies picks the account |
| Collaboration | Copy and paste between windows | `@`-mention bots in one project session and let them take turns |
| Changes | Each tool has its own permission rules | One approval card before writing files or running commands; a checkpoint before every change |
| Network | A dropped proxy may silently fall back to a direct connection | Chat requests are bound to their own proxy; if it drops, the request fails |

The sidebar has three sections: **Bots, Projects, Sessions**. The 云栖台 entry (the compute bay and the bot library) sits under Projects. There is no mode switch: what you see on the right follows what you select in the sidebar.

---

## Features

<table>
  <tr>
    <td width="42%" valign="middle">
      <h3>Several bots, one project</h3>
      <p>Group chats are now part of projects. Add several bots to a project session, <code>@</code>-mention one, or let them take turns, then hit “定稿交付” (finalize and deliver).</p>
      <ul>
        <li>Each reply shows who it is addressed to (coder → guard)</li>
        <li>Turns, tokens and cost are capped; loops and ping-pong stop automatically</li>
        <li>Stop rules and API: <a href="../roles-talk.md">docs/roles-talk.md</a></li>
      </ul>
    </td>
    <td width="58%" valign="middle">
      <picture>
        <source srcset="../readme-assets/relay.webp" type="image/webp" />
        <img src="../readme-assets/relay.poster.jpg" alt="Designer, coder and guard bots take turns revising a home page in one project session" width="100%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td width="58%" valign="middle">
      <picture>
        <source srcset="../readme-assets/proxy.webp" type="image/webp" />
        <img src="../readme-assets/proxy.poster.jpg" alt="The writer bot's dedicated proxy is down, so its reply fails and refuses a direct connection; the coder bot answers normally" width="100%" />
      </picture>
    </td>
    <td width="42%" valign="middle">
      <h3>One proxy per key, no silent direct fallback</h3>
      <p>Give a key a proxy pool and each key is pinned to one proxy. Chat requests go only through that proxy.</p>
      <p>If the proxy drops, the turn fails with the channel and the reason. <b>Chat requests never quietly switch to a direct connection.</b> Other bots in the same project keep working.</p>
    </td>
  </tr>
  <tr>
    <td width="42%" valign="middle">
      <h3>Compute bay: accounts, keys and routing in one place</h3>
      <p>Two parts: the <b>Code compute bay</b> for local CLI accounts and API channels, and <b>Bot accounts &amp; platforms</b> for bot accounts. Open it any time with <code>Ctrl+U</code>.</p>
      <ul>
        <li>10 routing strategies: weighted rotation, ordered, cheapest first, fastest first token, expiring first and more</li>
        <li>401/403 disables the account; 429 backs off by <code>Retry-After</code> for up to 1 hour; without that header it starts at 60 s and doubles up to 30 minutes</li>
        <li>A turn that has started streaming never switches accounts midway</li>
      </ul>
    </td>
    <td width="58%" valign="middle">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="../readme-assets/compute-dark.webp" />
        <img src="../readme-assets/compute-light.webp" alt="The API channels page of the Code compute bay, with a routing strategy per channel" width="100%" />
      </picture>
    </td>
  </tr>
  <tr>
    <td width="58%" valign="middle">
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="../readme-assets/approval-dark.webp" />
        <img src="../readme-assets/approval-light.webp" alt="An approval card before the agent writes src/lib/api.ts: deny, always allow, allow for this session, allow once" width="100%" />
      </picture>
    </td>
    <td width="42%" valign="middle">
      <h3>Approve first, then act</h3>
      <p>Before writing files or running commands, the agent stops and shows you the arguments.</p>
      <ul>
        <li>Four choices: deny, allow once, allow for this session, always allow</li>
        <li>Add a reason when you deny, and the agent adjusts its plan</li>
        <li>A checkpoint is taken before each change, so you can diff and roll back</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="42%" valign="middle">
      <h3>Bot avatars that blink</h3>
      <p>19 shapes, 12 colors, 6 expressions and 10 accessories to combine.</p>
      <ul>
        <li>They blink, follow your pointer with their eyes, and react when clicked</li>
        <li>They flap their wings while waiting for a reply</li>
        <li>You can upload your own picture instead</li>
      </ul>
    </td>
    <td width="58%" valign="middle" align="center">
      <picture>
        <source srcset="../readme-assets/avatar-motion.webp" type="image/webp" />
        <img src="../readme-assets/avatar-motion.poster.jpg" alt="A bot avatar blinking, looking at the pointer, bouncing on click and flapping while waiting" width="100%" />
      </picture>
      <br />
      <picture>
        <source media="(prefers-color-scheme: dark)" srcset="../readme-assets/avatar-picker-dark.webp" />
        <img src="../readme-assets/avatar-picker-light.webp" alt="The avatar editor: shape, color, expression and accessory" width="80%" />
      </picture>
    </td>
  </tr>
</table>

---

## Supported models and CLIs

**Official CLIs and ACP agents**: Crane drives only official programs you installed and signed in to yourself; their credentials stay in the vendor's own storage. A generic ACP entry connects other ACP agents.

<p align="center">
  <kbd><img src="../../assets/brand-icons/claude-color.svg" width="16" valign="middle" alt="" /> Claude Code</kbd>
  <kbd><img src="../../assets/brand-icons/codex-color.svg" width="16" valign="middle" alt="" /> Codex</kbd>
  <kbd><img src="../../assets/brand-icons/gemini-color.svg" width="16" valign="middle" alt="" /> Gemini CLI</kbd>
  <kbd><img src="../../assets/brand-icons/githubcopilot.svg" width="16" valign="middle" alt="" /> GitHub Copilot CLI</kbd>
  <kbd><img src="../../assets/brand-icons/cursor.svg" width="16" valign="middle" alt="" /> Cursor CLI</kbd>
  <kbd><img src="../../assets/brand-icons/antigravity-color.svg" width="16" valign="middle" alt="" /> Antigravity</kbd>
  <kbd><img src="../../assets/brand-icons/kimi.svg" width="16" valign="middle" alt="" /> Kimi Code</kbd>
  <kbd><img src="../../assets/brand-icons/qoder.svg" width="16" valign="middle" alt="" /> Qoder CLI</kbd>
  <kbd><img src="../../assets/brand-icons/grok.svg" width="16" valign="middle" alt="" /> Grok Build</kbd>
  <kbd><img src="../../assets/brand-icons/opencode.svg" width="16" valign="middle" alt="" /> OpenCode</kbd>
  <kbd><img src="../../assets/brand-icons/factory.svg" width="16" valign="middle" alt="" /> Factory Droid</kbd>
  <kbd>goose</kbd>
  <kbd><img src="../../assets/brand-icons/claude-color.svg" width="16" valign="middle" alt="" /> Claude Agent (ACP)</kbd>
  <kbd><img src="../../assets/brand-icons/codex-color.svg" width="16" valign="middle" alt="" /> Codex (ACP)</kbd>
  <kbd>Generic ACP</kbd>
</p>

**API providers**: 76 built-in presets; some of them are below. Any OpenAI- or Anthropic-compatible endpoint can also be added with a custom base URL.

<p align="center">
  <kbd><img src="../../assets/brand-icons/openai.svg" width="16" valign="middle" alt="" /> OpenAI</kbd>
  <kbd><img src="../../assets/brand-icons/anthropic.svg" width="16" valign="middle" alt="" /> Anthropic</kbd>
  <kbd><img src="../../assets/brand-icons/gemini-color.svg" width="16" valign="middle" alt="" /> Gemini</kbd>
  <kbd><img src="../../assets/brand-icons/deepseek-color.svg" width="16" valign="middle" alt="" /> DeepSeek</kbd>
  <kbd><img src="../../assets/brand-icons/moonshot.svg" width="16" valign="middle" alt="" /> Kimi</kbd>
  <kbd>Zhipu GLM / Z.ai</kbd>
  <kbd><img src="../../assets/brand-icons/qwen-color.svg" width="16" valign="middle" alt="" /> Qwen</kbd>
  <kbd><img src="../../assets/brand-icons/bailian-color.svg" width="16" valign="middle" alt="" /> Alibaba Cloud Bailian</kbd>
  <kbd><img src="../../assets/brand-icons/minimax-color.svg" width="16" valign="middle" alt="" /> MiniMax</kbd>
  <kbd><img src="../../assets/brand-icons/volcengine-color.svg" width="16" valign="middle" alt="" /> Volcengine Ark</kbd>
  <kbd><img src="../../assets/brand-icons/hunyuan-color.svg" width="16" valign="middle" alt="" /> Tencent Hunyuan</kbd>
  <kbd><img src="../../assets/brand-icons/baiducloud-color.svg" width="16" valign="middle" alt="" /> Baidu Qianfan</kbd>
  <kbd><img src="../../assets/brand-icons/huaweicloud-color.svg" width="16" valign="middle" alt="" /> Huawei Cloud MaaS</kbd>
  <kbd><img src="../../assets/brand-icons/stepfun-color.svg" width="16" valign="middle" alt="" /> StepFun</kbd>
  <kbd><img src="../../assets/brand-icons/longcat.svg" width="16" valign="middle" alt="" /> LongCat</kbd>
  <kbd><img src="../../assets/brand-icons/siliconcloud-color.svg" width="16" valign="middle" alt="" /> SiliconFlow</kbd>
  <kbd><img src="../../assets/brand-icons/modelscope-color.svg" width="16" valign="middle" alt="" /> ModelScope</kbd>
  <kbd><img src="../../assets/brand-icons/openrouter.svg" width="16" valign="middle" alt="" /> OpenRouter</kbd>
  <kbd><img src="../../assets/brand-icons/grok.svg" width="16" valign="middle" alt="" /> xAI Grok</kbd>
  <kbd><img src="../../assets/brand-icons/mistral-color.svg" width="16" valign="middle" alt="" /> Mistral</kbd>
  <kbd><img src="../../assets/brand-icons/groq.svg" width="16" valign="middle" alt="" /> Groq</kbd>
  <kbd><img src="../../assets/brand-icons/nvidia-color.svg" width="16" valign="middle" alt="" /> NVIDIA NIM</kbd>
  <kbd><img src="../../assets/brand-icons/azure-color.svg" width="16" valign="middle" alt="" /> Azure OpenAI</kbd>
  <kbd><img src="../../assets/brand-icons/bedrock-color.svg" width="16" valign="middle" alt="" /> Amazon Bedrock</kbd>
  <kbd><img src="../../assets/brand-icons/vercel.svg" width="16" valign="middle" alt="" /> Vercel AI Gateway</kbd>
  <kbd><img src="../../assets/brand-icons/together-color.svg" width="16" valign="middle" alt="" /> Together AI</kbd>
  <kbd><img src="../../assets/brand-icons/fireworks-color.svg" width="16" valign="middle" alt="" /> Fireworks AI</kbd>
  <kbd><img src="../../assets/brand-icons/deepinfra-color.svg" width="16" valign="middle" alt="" /> DeepInfra</kbd>
  <kbd><img src="../../assets/brand-icons/cerebras.svg" width="16" valign="middle" alt="" /> Cerebras</kbd>
  <kbd><img src="../../assets/brand-icons/perplexity-color.svg" width="16" valign="middle" alt="" /> Perplexity</kbd>
  <kbd><img src="../../assets/brand-icons/newapi-color.svg" width="16" valign="middle" alt="" /> New API</kbd>
  <kbd><img src="../../assets/brand-icons/ollama.svg" width="16" valign="middle" alt="" /> Ollama</kbd>
  <kbd><img src="../../assets/brand-icons/lmstudio.svg" width="16" valign="middle" alt="" /> LM Studio</kbd>
  <kbd><img src="../../assets/brand-icons/gpustack-color.png" width="16" valign="middle" alt="" /> GPUStack</kbd>
</p>

Full list: [technical reference](../reference.md#内置供应商与本地网关预设) (Chinese).

---

## Built-in roles

On a fresh install, Crane copies 6 roles into `~/.crane/roles.d/`:

| Role | Good at |
| :--- | :--- |
| **Coder** `coder` | Reading and writing code, running tests; minimal changes, always verified |
| **Designer** `designer` | Front end and visuals, self-checked against contrast and color rules |
| **Scholar** `writer` | Searching local Zotero and primary sources, citing key claims |
| **Guard** `guard` | Read-only scans of the workspace for leaked credentials, with redacted reports |
| **Video director** `video-director` | From brief, script and storyboard to editing, subtitles and export |
| **Xiaohe** `companion` | Everyday chat that remembers what matters to you |

To define your own role, write a JSON file that `"extends"` an existing role and changes a few fields. See the [technical reference](../reference.md#立契成形定义与继承角色) (Chinese).

---

## Quick start

### 1. Run locally

You only need **Node.js ≥ 22.6**; the core has no third-party runtime dependencies:

```bash
git clone https://github.com/pyrelio88-afk/Crane.git
cd Crane
npm start
```

### 2. Build the desktop app

| Platform | Command | Output |
| :--- | :--- | :--- |
| **Windows / macOS / Linux** (Tauri v2, system WebView) | `npm ci && npm --prefix ui ci && npm run build:ui && node scripts/prepare-tauri.mjs && npm --prefix desktop/tauri ci && npm --prefix desktop/tauri run icons && npm --prefix desktop/tauri run build` (needs Rust, see [desktop/tauri/README.md](../../desktop/tauri/README.md)) | `desktop/tauri/src-tauri/target/release/bundle/` (NSIS / dmg / deb / AppImage) |
| **Windows portable** | `node desktop/build.mjs` | `dist/Crane/Crane.exe` |

The Tauri app is the only desktop build (the Electron app was removed in 0.11.x). Gaps and platform limits are listed in [desktop/tauri/README.md](../../desktop/tauri/README.md#功能现状--status). Bot pages with a dedicated proxy (optional username/password) and phone access over HTTPS are supported; see that section for OS-specific limits.

### 3. Connect your phone

`android/` is the native Android client. It needs Android 10 or later (minSdk 29) and keeps credentials in the system Keystore. On your computer, run:

```bash
node bin/crane.js serve --lan --tls
```

The terminal prints a pairing QR code; scan it with your phone. You can also create a pairing code under 设置 › 设备与局域网接入 (Settings › Devices &amp; LAN access). A pairing code is valid for 2 minutes and works once. For Tailscale or your own domain, see the [technical reference](../reference.md#3-万里应声手机连接与免中继配对) (Chinese).

---

## Keyboard shortcuts

| Shortcut (Windows / macOS) | Action |
| :--- | :--- |
| `Ctrl+K` / `⌘K` | Search and command palette (commands and full-text chat search) |
| `Ctrl+Shift+P` / `⌘⇧P` | Same, opens the command palette |
| `Ctrl+N` / `⌘N` | New session |
| `Ctrl+U` / `⌘U` | Open the compute bay and quotas |
| `Ctrl+B` / `⌘B` | Show or hide the sidebar |
| `Ctrl+I` / `⌘I` | Expand or collapse the right-hand workbench |
| `Ctrl+J` / `⌘J` | Toggle the terminal in a code session; open details when a bot is selected |
| `` Ctrl+` `` / `` ⌘` `` | Toggle the terminal |
| `Ctrl+Shift+T` | Restore the session you just archived |
| `Ctrl+,` / `⌘,` | Open settings |
| Hold `Ctrl+Q` | Quit the desktop app (a short press only shows a hint) |

---

## Development

| Command | Purpose |
| :--- | :--- |
| `npm start` | Start the local core service |
| `npm run dev:ui` | Front end with hot reload |
| `npm run build:ui` | Build the front end |
| `npm run typecheck` | TypeScript type check |
| `npm run lint` | Lint, architecture ratchet and agent-doc checks |
| `npm test` | All tests (run against local fake servers, no real API quota used) |

Role contracts, account-pool routing, security boundaries and the HTTP API are in the [technical reference](../reference.md) (Chinese).

---

## FAQ

<details>
<summary><b>Are my keys and accounts safe?</b></summary>

API keys, sign-in tokens and proxy passwords are stored encrypted on your machine under `~/.crane/secrets/`. They are not written into role configs or chat logs and are never sent to a model. Official CLI sign-ins stay in the vendor's own storage; Crane does not read, store or forward them. Each CLI account uses its own config directory.

</details>

<details>
<summary><b>Will an agent change my files without asking?</b></summary>

Reads and writes are confined to the role's own working directory. Writing files and running commands show an approval card by default, and any matching “deny” rule wins. A checkpoint is taken before each change, so you can diff or roll back at any time.

</details>

<details>
<summary><b>What happens when a proxy drops?</b></summary>

Chat requests bound to a dedicated proxy fail with an error instead of switching to a direct connection. The “Test” button in the channel list uses the same proxy and fails the same way when it is down.

</details>

<details>
<summary><b>Are there still Code and Bot modes?</b></summary>

No. The view follows what you select in the sidebar: a project session shows code and the terminal, a bot shows its chat and details. Group chats are now part of projects.

</details>

<details>
<summary><b>Do I need BotArk?</b></summary>

No. Crane has its own gateway. BotArk is an optional one-time import source; after importing, Crane no longer depends on it. The Magpie integration has been removed: channels an older version imported from Magpie show as "retired" and can be deleted; nothing else is affected.

</details>

---

## License

Released under the [MIT License](../../LICENSE). The bundled OpenDyslexic font is under SIL OFL 1.1; see [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md).
