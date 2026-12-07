# Crane 桌面版（Tauri v2）/ Crane desktop on Tauri v2

用系统 WebView（Windows WebView2、macOS WKWebView、Linux WebKitGTK）代替 Electron 自带的 Chromium。Core 不变：安装包带一个 Node 运行时（Tauri sidecar）运行预打包的 `core-dist/cli.mjs`。
The system WebView replaces Electron's bundled Chromium. Core is unchanged: the installer ships a Node runtime (Tauri sidecar) that runs the pre-bundled `core-dist/cli.mjs`.

在 Tauri 版达到功能对齐、三平台 CI 构建通过之前，`desktop/electron/` 保留为正式桌面版。下表是当前对齐情况。
Until the Tauri shell reaches parity and builds on all three platforms in CI, `desktop/electron/` stays the shipping desktop app. The table below is the current state.

## 构建 / Build

需要 Rust stable、Node ≥ 22.6；Linux 另需 `libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev patchelf`。
Requires Rust stable and Node ≥ 22.6; on Linux also the WebKitGTK packages above.

```bash
npm ci && npm --prefix ui ci && npm run build:ui
node scripts/prepare-tauri.mjs          # core-dist/ + src-tauri/binaries/node-<triple>
npm --prefix desktop/tauri ci
npm --prefix desktop/tauri run icons    # src-tauri/icons/ from ui/public/icon.png
npm --prefix desktop/tauri run build    # src-tauri/target/release/bundle/
```

CI：`.github/workflows/tauri.yml` 在 ubuntu / macos / windows 上跑 `cargo test` 和 `tauri build`，并把 Tauri 与 Electron 安装包体积写进任务摘要。
CI: `.github/workflows/tauri.yml` runs `cargo test` and `tauri build` on the three platforms and writes Tauri and Electron installer sizes to the job summary.

## 安装包体积 / Installer sizes

2026-12-07 CI（`.github/workflows/tauri.yml`，commit 688e57a）同一提交、同一 Node 22 / UI 构建下的实测；两者都带完整 Core 与 UI。
Measured in CI on the same commit; both ship the full Core and UI.

| 平台 / Platform | Tauri | Electron |
| :--- | ---: | ---: |
| Windows x64（NSIS） | 28.3 MB | 113.7 MB |
| macOS arm64（dmg） | 46.0 MB | 119.5 MB |
| Linux x64（deb） | 51.5 MB | 101.4 MB |
| Linux x64（AppImage） | 126.4 MB | 124.0 MB |

Tauri 体积大头是随附的 Node 运行时；Linux AppImage 要把 WebKitGTK 一起打进去，所以不比 Electron 小，deb 依赖系统的 `libwebkit2gtk-4.1-0`。
Most of the Tauri size is the bundled Node runtime; the AppImage carries WebKitGTK itself, while the deb depends on the system package.

## 结构 / Layout

| 文件 / File | 作用 / Role |
| :--- | :--- |
| `src-tauri/src/core.rs` | 启动 Core sidecar；`desktop.json` + `/api/desktop/bootstrap` 握手；退出时 `/api/shutdown`，5 秒后强制结束 / Core sidecar, handshake, shutdown |
| `src-tauri/src/shell.rs` | 主窗口、托盘、手机连接、主题、缩放、退出、终端桥接 / window, tray, phone access, theme, zoom, quit, terminals |
| `src-tauri/src/bots.rs` | Bot 原生网页：多 webview，每个分区独立数据目录或数据仓 / Bot pages as child webviews, one isolated profile per partition |
| `src-tauri/src/crane-desktop.js` | 注入主窗口的 `window.CraneDesktop`，形状同 `desktop/electron/preload.cjs` / the injected bridge |
| `src-tauri/capabilities/main.json` | 只允许主窗口在 `http://127.0.0.1` 上调用这些命令 / IPC only for the main webview on the loopback Core page |
| `src-tauri/src/cookies.rs`, `redact.rs` | 会话导入解析、日志脱敏（与 Electron 版同规则）/ session import parsing, log redaction |

## 功能对齐 / Parity with Electron

| 功能 / Feature | 状态 / Status | 说明 / Notes |
| :--- | :--- | :--- |
| 启动 Core、握手、配对码进窗口、长期令牌不出进程 | 已对齐 | 同一 `CRANE_DESKTOP_SECRET` + `desktop.json` + bootstrap 流程；同一主目录已有 Core 在跑时拒绝启动 |
| 退出时结束 Core | 已对齐 | 托盘退出、`quitApp`、关窗都会先 `/api/shutdown`，5 秒未退出再强制结束。Tauri 版没有 Windows 作业对象：壳进程被强杀时 Core 可能残留（Electron 的 utilityProcess 会随之结束） |
| 单实例、托盘、打开/退出 | 已对齐 | `tauri-plugin-single-instance`；托盘菜单同 Electron（无 macOS 应用菜单里的手机开关，托盘里有） |
| 手机连接（LAN） | 已对齐 | 重启 Core 加 `--lan`，失败回滚；开启时关窗隐藏到托盘 |
| 手机连接加密（HTTPS TLS） | **未对齐** | 系统 WebView 不能只信任 Crane 自签证书，主窗口无法加载 `https://127.0.0.1`；`setPhoneAccess({phoneTls:true})` 返回错误，不降低证书校验 |
| 主题、窗口背景、缩放快捷键、F11、`getWindowEnv` | 已对齐 | Windows / Linux 保留系统标题栏（`titleBarOverlay: false`，顶栏不再留出覆盖按钮的位置）；macOS 用覆盖式标题栏，`.crane-drag` 区域可拖动窗口 |
| 渲染进程崩溃自动恢复、GPU 策略、玻璃材质检测 | **未对齐** | 系统 WebView 不提供崩溃事件和 GPU 状态；`glass` 固定为 true |
| `pty.*` | 已对齐（换实现） | 改走 Core 自己的 `/api/terminals` 与 `/api/ports`（与 node-pty 宿主同形）；界面当前不调用 `pty.*` |
| Bot 网页：挂载/隐藏/位置/导航/刷新/前进后退/固定/休眠 | 已对齐（部分） | `canGoBack` 由加载次数推断，`canGoForward` 恒为 false；加载失败显示 WebView 自带错误页，没有 Electron 的分类错误提示和「改用系统代理」建议 |
| Bot 会话隔离 | 已对齐 | Windows / Linux：每个分区独立数据目录；macOS 14+：独立 `WKWebsiteDataStore`。**macOS 13 及更早不能隔离，拒绝打开（不回退到共享会话）** |
| Bot 专用代理（network = proxy） | **未对齐，拒绝打开** | Core 的代理桥要求 Basic 认证，Tauri 不提供代理认证回调；为不改用系统代理或直连，直接拒绝并提示用 Electron 版 |
| 网络 direct / system | 部分 | Windows：direct 用 `--no-proxy-server`；macOS / Linux 的系统 WebView 总是跟随系统代理设置，direct 无法强制直连 |
| 下载 | 已对齐（部分） | 存到 `下载/Crane Bots/<botId>/`，重名自动编号，「在文件夹中显示」可用；没有下载进度字节数（只有开始与完成） |
| 权限（麦克风/摄像头/通知） | 已对齐（部分） | 已存「始终允许」和本页「允许一次」直接放行；新请求先拒绝并弹出权限条，用户允许后刷新页面让网页重新请求（系统 WebView 的权限回调是同步的，不能等待回答） |
| 会话导入（Bot / 号池账号） | 已对齐 | 同一解析规则（只保留平台自己站点的 Cookie），写入该分区自己的 Cookie 仓 |
| 号池账号登录窗口 | 已对齐（部分） | 账号自己的分区；Google OAuth 交给系统默认浏览器；关窗后按平台 Cookie 判断是否已登录。弹窗（非 Google 的 OAuth/SSO 子窗口）改为在系统浏览器打开，不在同分区子窗口里完成 |
| 遮挡保护（打开对话框时隐藏原生网页） | 已对齐（部分） | 隐藏原生 webview；没有 Electron 的页面截图占位 |
| 冒烟测试（`CRANE_DESKTOP_SMOKE_TEST`） | **未对齐** | 尚无 Tauri 版自动冒烟；CI 只验证编译、单元测试和打包 |
