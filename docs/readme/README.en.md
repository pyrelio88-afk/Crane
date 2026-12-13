<div align="center">

<img src="../../ui/public/icon.png" width="84" alt="" />

# Crane

Organize coding sessions by project, review diffs, and approve tool requests on your machine.

[Quick start](#quick-start) · [Desktop build](../../desktop/tauri/README.md) · [Technical reference](../reference.md) · [中文](../../README.md)

</div>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../readme-assets/workspace-dark.webp" />
  <img src="../readme-assets/workspace-light.webp" width="100%" alt="Crane with projects and sessions on the left and a new chat with 小鹤 on the right" />
</picture>

## Projects and sessions

Direct chats with bots sit above the project list. Expand a project to resume a session. In the example below, the code icon marks the design system project (北辰设计系统). You can pick an icon when you add the project.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../readme-assets/sidebar-dark.webp" />
    <img src="../readme-assets/sidebar-light.webp" width="218" alt="Sidebar with two bots, three projects and their sessions" />
  </picture>
  &nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="../readme-assets/project-marks-dark.webp" />
    <img src="../readme-assets/project-marks-light.webp" width="460" alt="Add project dialog with the code icon selected" />
  </picture>
  <br />
  <sub>Crane running locally with sample projects.</sub>
</p>

Use `@` in a group session to [choose who replies](../roles-talk.md). To compare implementations, give each role a separate Git worktree in the parallel workspace (并行工作台). Worktrees exclude uncommitted changes from the original directory. Crane does not merge the results automatically.

## Quick start

The browser version requires Git, Node.js 22.12 or later, and npm to build from source.

```bash
git clone https://github.com/pyrelio88-afk/Crane.git
cd Crane
npm ci
npm --prefix ui ci
npm run build:ui
npm start
```

Open the URL printed in the terminal (default: <http://127.0.0.1:7788/>). Press `Ctrl+C` to stop the server. Run `npm start` to restart it. If the frontend has changed, run `npm run build:ui` first.

Open 云栖台 in the sidebar. Use Code 算力舱 to connect a local CLI you’ve signed in to or configure an API. Manage bot logins under Bot 账号与平台. Add a project directory, start a session, and check the account and model before sending a message.

Crane runs locally. Remote models receive your requests and relevant context and use the selected account’s quota. Check the session, paths, and arguments before approving a tool request. Permission rules and external CLI settings determine which actions require approval.

## Experimental features

- **Draft formatting** previews local formatting changes in the Code composer. It does not send text to a model for rewriting.
- **On-device dictation** requires browser support and microphone access. Language packs install on demand. There is no cloud fallback.
- **Devices and LAN access** is for trusted networks. Check the address and certificate when pairing. A pairing code alone does not confirm a connection. [Native mobile clients and remote access](../native-clients-and-self-hosting.md) have not been verified end to end.

## Development

With `npm start` running, run `npm run dev:ui` in a second terminal and open the URL printed by Vite. By default, Vite forwards `/api` to port 7788 on localhost.

```bash
npm run typecheck
npm --prefix ui run typecheck
npm run lint
npm test
```

[Changelog](../../CHANGELOG.md) · [MIT license](../../LICENSE) · [Third-party notices](../../THIRD_PARTY_NOTICES.md)
