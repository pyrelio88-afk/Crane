<div align="center">

<img src="ui/public/icon.png" width="84" alt="" />

# Crane

**把代码、Bot 和待审批的操作放在同一个本地工作台。**

[快速开始](#快速开始) · [桌面端构建](desktop/tauri/README.md) · [技术参考](docs/reference.md) · [English](docs/readme/README.en.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme-assets/workspace-dark.webp" />
  <img src="docs/readme-assets/workspace-light.webp" width="100%" alt="Crane 工作台：左侧按项目列出会话，右侧是小鹤的对话首页和输入框" />
</picture>

## 侧栏与项目图标

想接着上次的任务做？展开「北辰设计系统」，选「检查键盘交互」。想单独问小鹤，点侧栏上方的头像。添加项目时，可以用代码、阅读、分析等图标区分项目，也可以选 Emoji。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme-assets/sidebar-dark.webp" />
    <img src="docs/readme-assets/sidebar-light.webp" width="218" alt="侧栏特写：小鹤与星河、三个项目下的会话和云栖台入口" />
  </picture>
  &nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme-assets/project-marks-dark.webp" />
    <img src="docs/readme-assets/project-marks-light.webp" width="460" alt="添加项目时，为北辰设计系统选中代码图标；下方还有羽毛、幼苗和调色板" />
  </picture>
  <br />
  <sub>本地实拍，项目和会话均为示例。</sub>
</p>

在项目会话里，可以用 `@` 点名，让一个 Bot 读代码，另一个检查改动。也可以让它们各自在独立的 Git 工作树里给出方案，再决定保留哪一份。

## 快速开始

从源码启动浏览器版，准备好 **Git、Node.js 22.12+ 和 npm**。核心服务最低要求 Node.js 22.6，下面的步骤还需要构建前端，因此使用 22.12 或更新版本。

```bash
git clone https://github.com/pyrelio88-afk/Crane.git
cd Crane
npm ci
npm --prefix ui ci
npm run build:ui
npm start
```

打开终端打印的本机地址，默认是 <http://127.0.0.1:7788/>。端口被占用时以实际输出为准。保持终端运行，按 `Ctrl+C` 停止。下次直接运行 `npm start` 即可；更新前端源码后要重新构建。

想用独立窗口、系统托盘或内嵌 Bot 网页？请看 [Windows、macOS 和 Linux 桌面端构建指南](desktop/tauri/README.md)。

## 第一次使用

1. **接入自己的账号。** 打开侧栏的「云栖台」。使用已经安装并登录的本机 CLI，或配置 API 渠道，选「Code 算力舱」；管理 Bot 的平台登录，选「Bot 账号与平台」。
2. **选一个项目目录。** 建议先用没有敏感数据的测试仓库。新建会话，确认模型、账号和代理，再发送第一条消息。
3. **先读再改。** 试试下面这句话。等你确认它找对了文件，再要求它修改。

> 只读这个项目。告诉我程序从哪个文件启动，列出相关路径，并给出一条验证方法。先别改文件或执行命令。

出现审批卡时，核对**当前会话、目标路径和完整参数**。第一次可以只允许一次；如果内容对不上，拒绝并回到发起请求的会话检查。权限规则和外部 CLI 的设置会影响哪些操作需要确认。

### 本地运行，谁在处理数据？

Crane 在你的电脑上管理项目和会话。使用远程模型时，请求和相关上下文仍会发给选定的服务，费用或额度由对应账号承担。需要固定账号时，先检查渠道的路由策略和可选账号，避免把任务交给错误的账号。

不要把密钥、登录令牌、配对码或含有这些信息的截图放在对话、仓库或问题报告里。默认只在本机使用，无需开放公网端口。了解更多：[账号与路由](docs/reference.md#活水号池多源路由与凭据隔离) · [运行时与安全](docs/reference.md#机枢深处运行时与安全架构)。

## 怎么选工作方式

| 想做的事 | 从这里开始 |
| :--- | :--- |
| 继续上次的代码任务 | 在项目下打开会话，查看上下文、终端和文件差异。 |
| 让不同角色接力 | 在项目会话里 `@` 成员，指定谁起草、谁复核。见 [多 Bot 协作](docs/roles-talk.md)。 |
| 比较两种实现 | 打开「并行工作台」，选择「同题对比」或「分工协作」。选用 Git 项目隔离改动时，原目录未提交的修改不会带入，各角色单独消耗额度，结果不会自动合并。 |
| 找待审批的操作 | 按 `Ctrl+K`（macOS 为 `⌘K`），选择「需处理」，进入对应会话。 |
| 给代码留更多空间 | 拖动侧栏边界调宽度，或按 `Ctrl+B` / `⌘B` 收起侧栏。新布局默认宽度为 252 px，已有手动设置优先。 |

## 实验功能

- **Code 输入框 · 本机整理**：在本机整理草稿格式，预览后再决定是否采用。它不会替你调用远程模型重写内容。
- **Web 本机听写**：不随应用打包语音模型。需要浏览器支持本机识别，并由你主动启用、按需安装语言包和授权麦克风。确认识别结果后再插入草稿。浏览器不支持时不改用云端听写。
- **设备与局域网接入**：设置页提供配对入口和设备状态。仅在可信网络中尝试，核对连接地址与证书。生成配对码并不表示手机已经连通；原生手机端和外网访问尚未完成端到端验证。

## 开发与目录

| 位置 | 职责 |
| :--- | :--- |
| [`src/`](src/) | Node.js 核心服务、CLI、会话、账号路由和工具权限 |
| [`ui/`](ui/) | React 工作台，构建到 `ui/dist/`，由核心服务提供给浏览器 |
| [`desktop/tauri/`](desktop/tauri/) | Tauri 桌面外壳、系统集成与本机核心进程管理 |
| [`roles/`](roles/) | 内置角色定义，详见 [角色配置](docs/reference.md#立契成形定义与继承角色) |
| [`android/`](android/) · [`apple/`](apple/) | 原生客户端源码，见 [客户端与部署](docs/native-clients-and-self-hosting.md) |

开发前端时，在一个终端运行 `npm start`，另一个终端运行 `npm run dev:ui`，打开 Vite 显示的地址。开发服务器默认把 `/api` 转发到本机 `7788` 端口。

```bash
npm run typecheck          # 核心类型检查
npm --prefix ui run typecheck
npm run lint               # 代码规范、架构与文档检查
npm test                   # 核心与前端测试
```

[更新记录](CHANGELOG.md) · [MIT 许可证](LICENSE) · [第三方许可与署名](THIRD_PARTY_NOTICES.md)
