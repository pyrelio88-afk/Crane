<div align="center">

<img src="ui/public/icon.png" width="84" alt="" />

# Crane

在本机按项目管理编程会话，查看代码改动，处理工具审批。

[快速开始](#快速开始) · [桌面端构建](desktop/tauri/README.md) · [技术参考](docs/reference.md) · [English](docs/readme/README.en.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme-assets/workspace-dark.webp" />
  <img src="docs/readme-assets/workspace-light.webp" width="100%" alt="Crane 工作台：左侧按项目列出会话，右侧是小鹤的对话首页和输入框" />
</picture>

## 项目与会话

侧栏上方是单独的 Bot 对话。项目会话按目录分组，展开「北辰设计系统」就能继续「检查键盘交互」这条会话。添加项目时可自选图标。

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
  <sub>本地运行的 Crane，图中使用示例项目。</sub>
</p>

在多人会话里用 `@` 指定[由谁回复](docs/roles-talk.md)。要比较两种实现，可以在「并行工作台」里为每个角色分配独立的 Git 工作树。原目录里未提交的改动不会带过去，结果也不会自动合并。

## 快速开始

从源码运行浏览器版需要 Git、Node.js 22.12 或更新版本，以及 npm。

```bash
git clone https://github.com/pyrelio88-afk/Crane.git
cd Crane
npm ci
npm --prefix ui ci
npm run build:ui
npm start
```

打开终端显示的地址（默认 <http://127.0.0.1:7788/>）。按 `Ctrl+C` 停止服务。下次直接运行 `npm start`；前端有改动时，先运行 `npm run build:ui`。

在侧栏打开「云栖台」。通过「Code 算力舱」接入已登录的本机 CLI 或配置 API，在「Bot 账号与平台」管理平台登录。添加项目目录后，新建会话并确认所用账号和模型。

Crane 在本机运行。选用远程模型时，请求和相关上下文会发给服务商，使用对应账号的额度。审批前请核对会话、路径和参数。哪些操作需要审批取决于权限规则和外部 CLI 的配置。

## 实验功能

- **本机整理**只调整 Code 草稿的格式，预览后再应用，不调用模型改写内容。
- **本机听写**需要浏览器支持本地识别和麦克风权限。语言包按需安装，不随应用分发；浏览器不支持时不会切换到云端。
- **设备与局域网接入**仅建议在可信网络中试用。配对时核对地址和证书。生成配对码不代表已经连通，[原生手机端和外网访问](docs/native-clients-and-self-hosting.md)尚未完成端到端验证。

## 开发

运行 `npm start` 后，在另一个终端运行 `npm run dev:ui`，打开 Vite 显示的地址。开发服务器默认将 `/api` 转发到本机 7788 端口。

```bash
npm run typecheck
npm --prefix ui run typecheck
npm run lint
npm test
```

[更新记录](CHANGELOG.md) · [MIT 许可证](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md)
