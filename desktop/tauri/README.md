# Crane 桌面版（Tauri v2）/ Crane desktop on Tauri v2

Crane 唯一的正式桌面版。用系统 WebView（Windows WebView2、macOS WKWebView、Linux WebKitGTK）显示界面；Core 不变：安装包带一个 Node 运行时（Tauri sidecar）运行预打包的 `core-dist/cli.mjs`。
Crane's only desktop app. It shows the UI in the system WebView; Core is unchanged: the installer ships a Node runtime (Tauri sidecar) that runs the pre-bundled `core-dist/cli.mjs`.

原来的 Electron 版已移除（2026-12）。下面「功能现状」列出 Tauri 版还不支持、或做法不同的地方。
The former Electron app has been removed (2026-12). "Status" below lists what the Tauri app does not support yet or does differently.

## 从 Electron 版升级 / Upgrading from the Electron app

- **Core 数据不用迁移**：配置、vault、状态、会话都在 `~/.crane`（或 `CRANE_HOME`），两版读写的是同一个目录。先退出 Electron 版再打开 Tauri 版（同一主目录同时只能跑一个 Core）。
  Core data needs no migration: config, vault, state and sessions live in `~/.crane` (or `CRANE_HOME`) for both apps. Quit the Electron app before starting this one.
- **桌面偏好一次性迁移**：Electron 版的 `desktop-preferences.json`（系统配置目录下的 `Crane/`）在 Tauri 版第一次启动时读入（原文件不改不删），「手机连接」和「手机连接加密 (HTTPS)」两个开关原样保留。见 `src-tauri/src/prefs.rs`。
  Desktop preferences are migrated once (`src-tauri/src/prefs.rs`); the Electron file is left as is. Both switches (phone access, and HTTPS for it) are kept.
- **Bot 网页登录要重新登录一次**：Electron 版的 Bot 网页登录态存在 Chromium 分区里，系统 WebView 用自己的 Cookie 仓，无法无损搬过来。首次打开每个网页 Bot 时重新登录，或用「导入会话」粘贴 Cookie。
  Bot web sign-ins live in Electron's Chromium partitions and cannot be carried over to the system WebView: sign in once more, or use session import.
- 卸载 Electron 版不会删除 `~/.crane`。
  Uninstalling the Electron app does not remove `~/.crane`.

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

CI：`.github/workflows/tauri.yml` 在 ubuntu / macos / windows 上跑 `cargo test`、`tauri build`，再真实启动构建出的应用做 e2e（见下节），并把安装包体积写进任务摘要。
CI: `.github/workflows/tauri.yml` runs `cargo test` and `tauri build` on the three platforms, then launches the built app for real (below), and writes installer sizes to the job summary.

## 真实运行测试 / E2E

| 脚本 / Script | 平台 / Platforms | 内容 / What it checks |
| :--- | :--- | :--- |
| `e2e/smoke.mjs` | Linux（xvfb）、macOS、Windows | 以 `CRANE_DESKTOP_SMOKE_TEST=1` 启动（`src-tauri/src/smoke.rs`）：Core 握手（桌面令牌、pid、端口）、主窗口进入 Core 页面并画出统一外壳、页面经回环访问 Core、`window.CraneDesktop` 存在且冻结、IPC 往返、新建 webview Bot 并经 `CraneDesktop.botView.mount` 打开本地测试页（独立分区、加载完成、测试页确由 WebView 请求、加载状态事件推到主界面；再杀掉它的渲染进程，检查显示中断提示、点刷新后重新加载完成）、再开四个带专用代理的 Bot（见「功能现状」Bot 专用代理一行）、正常退出后 Core 进程不残留；再启动一次后直接强杀壳进程，检查 Core 随之结束（三平台必须通过）；最后放一个壳已不在的假残留 Core，检查启动时清掉它并正常启动 |
| `test/secret-store.test.ts`（Windows 作业） | Windows | 真实 CurrentUser DPAPI 加解密、只经 stdin/stdout 传数据、不用 `Add-Type`（否则每次十几秒） |
| `e2e/webdriver.mjs` | Linux（WebKitWebDriver）、Windows（msedgedriver） | 经 `tauri-driver` 驱动真实主窗口：进入 Core 页面、主界面已画出、`window.CraneDesktop` 存在、页面能访问 Core、Core 握手文件与进程存在、经桥调用 `quitApp()` 后 Core 进程不残留。macOS 没有 WKWebView 的 WebDriver，只跑 `smoke.mjs` |

本地：`node desktop/tauri/e2e/smoke.mjs <构建出的 crane-desktop 可执行文件>`（Linux 需在 `xvfb-run` 下）。
Locally: `node desktop/tauri/e2e/smoke.mjs <built crane-desktop binary>` (under `xvfb-run` on Linux).

## 安装包体积 / Installer sizes

CI（`.github/workflows/tauri.yml`）每次构建都把实测体积写进任务摘要。2026-12-07（commit 688e57a）同一提交下与当时的 Electron 版对比，两者都带完整 Core 与 UI：
CI writes the measured sizes to the job summary on every build. Compared with the Electron app on the same commit (2026-12-07, 688e57a):

| 平台 / Platform | Tauri | Electron（已移除 / removed） |
| :--- | ---: | ---: |
| Windows x64（NSIS） | 28.3 MB | 113.7 MB |
| macOS arm64（dmg） | 46.0 MB | 119.5 MB |
| Linux x64（deb） | 51.5 MB | 101.4 MB |
| Linux x64（AppImage） | 126.4 MB | 124.0 MB |

体积大头是随附的 Node 运行时；Linux AppImage 要把 WebKitGTK 一起打进去，所以比 deb 大得多，deb 依赖系统的 `libwebkit2gtk-4.1-0`。
Most of the size is the bundled Node runtime; the AppImage carries WebKitGTK itself, while the deb depends on the system package.

## 结构 / Layout

| 文件 / File | 作用 / Role |
| :--- | :--- |
| `src-tauri/src/core.rs` | 启动 Core sidecar；`desktop.json` + `/api/desktop/bootstrap` 握手；退出时 `/api/shutdown`，5 秒后强制结束 / Core sidecar, handshake, shutdown |
| `src-tauri/src/shell.rs` | 主窗口、托盘、手机连接、主题、缩放、退出、终端桥接 / window, tray, phone access, theme, zoom, quit, terminals |
| `src-tauri/src/bots.rs` | Bot 原生网页：多 webview，每个分区独立数据目录或数据仓 / Bot pages as child webviews, one isolated profile per partition |
| `src-tauri/src/crane-desktop.js` | 注入主窗口的 `window.CraneDesktop`（界面调用的桌面桥）/ the injected bridge |
| `src-tauri/src/prefs.rs` | 桌面偏好（手机连接开关）与从 Electron 版的一次性迁移 / shell preferences and the one-time Electron migration |
| `src-tauri/capabilities/main.json` | 只允许主窗口在 `http://127.0.0.1` 上调用这些命令 / IPC only for the main webview on the loopback Core page |
| `src-tauri/src/popup.rs` | Bot 页面与号池登录窗口的弹窗策略，OAuth / 同站弹窗在同一隔离配置的子窗口打开 / popups on the opener's own profile |
| `src-tauri/src/watchdog.rs` | 主窗口页面无响应 / 渲染进程消失后的自动恢复 / main page recovery |
| `src-tauri/src/job.rs` | Windows 作业对象：壳进程结束（含被强杀）时 Core 一起结束 / Windows job object for Core |
| `src-tauri/src/smoke.rs` | `CRANE_DESKTOP_SMOKE_TEST=1` 冒烟模式 / smoke mode |
| `src-tauri/src/cookies.rs`, `redact.rs` | 会话导入解析、日志脱敏（同 `src/security/redact.ts` 规则）/ session import parsing, log redaction |
| `e2e/` | 真实运行测试（见上）/ real-window tests |

## 功能现状 / Status

「已对齐」指与已移除的 Electron 版行为一致；「未对齐」「部分」「不支持」是 Electron 版有、Tauri 版还没有的——升级后会失去这些。
"Aligned" means the behaviour of the removed Electron app; "not aligned" / "partial" / "not supported" is what it had and this app does not (yet).

| 功能 / Feature | 状态 / Status | 说明 / Notes |
| :--- | :--- | :--- |
| 启动 Core、握手、配对码进窗口、长期令牌不出进程 | 已对齐 | 同一 `CRANE_DESKTOP_SECRET` + `desktop.json` + bootstrap 流程；同一主目录已有 Core 在跑时拒绝启动 |
| 退出时结束 Core | 已对齐 | 托盘退出、`quitApp`、关窗都会先 `/api/shutdown`，5 秒未退出再强制结束（e2e 验证 Core 进程不残留） |
| 壳被强杀时 Core 一起结束 | 已对齐（换实现） | 三平台：壳把 Core 的 stdin 管道写端握在手里一直不关，壳以任何方式结束（含 `kill -9`、崩溃）管道都会被系统关闭，Core 收到 EOF 即走正常关机流程（`src/shutdown-signals.ts` 的 `watchParent`）；另外每秒检查自己是否被过继（Unix）、壳的 pid（`CRANE_DESKTOP_PARENT_PID`，读后立即从环境删除）是否还在，作为兜底。Windows 另有 `KILL_ON_JOB_CLOSE` 作业对象：只有 Core 本身在作业里，它启动的进程静默脱离（`SILENT_BREAKAWAY_OK`），所以退出 Crane 不会关掉用户从 Crane 打开的登录终端。**残留清理**：壳启动 Core 后在 `state/desktop-shell.json` 记下 {壳 pid, Core pid}；下次启动若 `desktop.json` 里的 Core 还活着，只有在确认它是桌面 Core（Unix 命令行含 `serve --desktop`，Windows 映像名是 node）且它的壳已不在（记录的壳 pid 已结束，或 Unix 上已过继给 1 号进程）时才当作残留：先等它自己退出 10 秒，再 SIGTERM，最后强杀，然后正常启动；认不出来、或它的壳还在，仍拒绝启动（绝不误杀别的进程）。e2e 三平台验证：强杀壳后 Core 15 秒内结束；放一个假的残留 Core 后启动会清掉它并正常启动 |
| 单实例、托盘、打开/退出 | 已对齐 | `tauri-plugin-single-instance`；托盘菜单同 Electron（无 macOS 应用菜单里的手机开关，托盘里有） |
| 手机连接（LAN） | 已对齐 | 重启 Core 加 `--lan`，失败回滚；开启时关窗隐藏到托盘 |
| 手机连接加密（HTTPS TLS） | 已对齐（换实现） | 托盘「手机连接加密 (HTTPS)」或 `setPhoneAccess({phoneAccess:true, phoneTls:true})`：Core 以 `--lan --tls` 重启，手机端口（默认 7788）只走 TLS，用 Crane 自签证书（`~/.crane/tls`，与 `crane serve --tls` 相同，需要 openssl；Windows 用 Git 自带的）。**主窗口不走 HTTPS**：Core 另开一个只绑 127.0.0.1 的明文端口（随机）给本机窗口，`desktop.json` 记 `{port: 回环端口, phonePort, phoneTls: true}`，系统 WebView 不必信任自签证书、也不降低证书校验。连接信息（`/api/connection`）和配对页给手机的始终是 `https://<局域网地址>:<手机端口>` 与证书指纹；CLI 片段按请求进来的连接给 http（本机窗口）或 https。手机连接关着时 HTTPS 开关只记下、不重启 Core；失败回滚到原设置。托盘提示显示 HTTP / HTTPS。e2e 三平台以 HTTPS 启动：窗口经明文回环进入 Core 页面、手机端口是 TLS 且证书即 Crane 自签证书、手机端口不接受明文 |
| 主题、窗口背景、缩放快捷键、F11、`getWindowEnv` | 已对齐 | Windows / Linux 保留系统标题栏（顶栏不为覆盖式窗口按钮留位置，Electron 时代的 WCO 预留已删除）；macOS 用覆盖式标题栏，`.crane-drag` 区域可拖动窗口 |
| 主窗口渲染进程崩溃 / 无响应自动恢复 | 已对齐（换实现） | macOS：WebKit 的 web content 进程终止事件，立即用新配对码重载主窗口。Windows / Linux：Tauri 不提供崩溃事件，壳每 5 秒用 `eval` 探一次页面（不受页面计时器节流影响），页面经 IPC 应答；已加载页面连续约 30 秒、刚加载的页面约 90 秒未应答即重载；窗口隐藏或最小化时不计数。10 分钟内最多自动重载 3 次（Electron 是 30 秒内第二次改为弹窗询问）。重载前先隐藏当前 Bot 网页 |
| Bot 网页渲染进程崩溃 | 已对齐 | 三平台都显示「平台网页意外中断」并拒绝该 Bot 的待定权限请求，用户点刷新恢复（`src-tauri/src/crash.rs`）。macOS：WebKit 的 web content 进程终止事件。Windows：WebView2 `ProcessFailed`，只认渲染进程退出 / 无响应和浏览器进程退出（子框架、GPU、工具进程会自行恢复，不算）；浏览器进程退出时该网页已不能重载，刷新会用同一分区与网络重新打开。Linux：WebKitGTK `web-process-terminated`（崩溃、超内存；Crane 自己关闭网页不算）。e2e 三平台真实杀掉 Bot 网页的渲染进程，检查中断提示出现、点刷新后重新加载完成 |
| GPU 策略、玻璃材质检测 | **未对齐** | 系统 WebView 不提供 GPU 状态；`glass` 固定为 true |
| `pty.*` | 已对齐（换实现） | 改走 Core 自己的 `/api/terminals` 与 `/api/ports`（与 node-pty 宿主同形）；界面当前不调用 `pty.*` |
| Bot 网页：挂载/隐藏/位置/导航/刷新/前进后退/固定/休眠 | 已对齐（部分） | 前进 / 后退走系统 WebView 自己的历史（WebView2 `CanGoBack`/`CanGoForward`/`GoBack`/`GoForward`、WKWebView `canGoBack`/`goBack`…、WebKitGTK 同名接口，`src-tauri/src/nav.rs`），`canGoBack` / `canGoForward` 与 Electron 一样如实上报；每次加载、每次前进后退后读一次，当前显示的 Bot 另每秒读一次（`history.pushState` 之类页内导航没有加载事件），变化时重发状态。加载失败显示 WebView 自带错误页，没有 Electron 的分类错误提示和「改用系统代理」建议。e2e 三平台：打开第二页、后退后可前进、前进后不可前进，界面收到 `canGoForward` |
| Bot 会话隔离 | 已对齐 | Windows / Linux：每个分区独立数据目录；macOS 14+：独立 `WKWebsiteDataStore`。**macOS 13 及更早不能隔离，拒绝打开（不回退到共享会话）** |
| Bot 专用代理（network = proxy，可带用户名密码） | 已对齐（换实现，有平台限制） | 不做本机中转：系统 WebView 直接连上游代理（`src-tauri/src/proxy.rs`），只走它，代理不通或认证失败就加载失败，不回落系统代理或本机网络。Core 只把上游代理交给桌面壳进程（`POST /api/bots/<id>/desktop-proxy`、`/api/bot-accounts/<id>/desktop-proxy`：只认桌面设备令牌、本机回环、无浏览器请求头）。**Windows**：分区自己的 WebView2 环境加 `--proxy-server` 与 `--proxy-bypass-list=<-loopback>`（回环也走代理），WebRTC 只许经代理的 TCP；HTTP / HTTPS 代理的用户名密码经 `BasicAuthenticationRequested` 应答，且只应答 URI 是该代理的质询（网站自己的认证不会拿到代理密码），30 秒内被拒 3 次即放弃不弹框。**Chromium 不支持 SOCKS5 认证**，带用户名密码的 SOCKS5 在 Windows 拒绝打开并说明（不带认证的 SOCKS5 可用）。**macOS 14+**：视图用自己的 `WKWebViewConfiguration`，分区的持久数据仓上设 `proxyConfigurations`（HTTP CONNECT / 到代理走 TLS 的 HTTPS / SOCKS5）+ `nw_proxy_config_set_username_and_password`，不允许回落直连，关 WebRTC；**macOS 13 及更早拒绝打开并说明**（系统没有逐网页代理）。**Linux**：分区自己的 WebKitGTK 上下文设自定义代理（SOCKS5 的用户名密码在代理 URI 里），HTTP 代理的认证经 `authenticate` 信号且只应答 `is_for_proxy` 且来自该代理的质询；**HTTPS 代理（到代理走 TLS）暂不支持，拒绝打开**。三平台都先停在 about:blank，代理与认证就位后才导航；页面里再禁用 RTCPeerConnection。弹窗沿用打开者的配置与代理，系统浏览器那条路（其他站点、Google 登录）对带代理的 Bot 一律拒绝。号池账号登录窗口同样处理。e2e（`e2e/smoke.mjs`）在三平台用本地 HTTP / SOCKS5 代理验证：只有代理能解析的 `.test` 域名经代理加载、带认证通过、错误密码不加载、代理挂掉不直连、子资源不绕过（macOS 回环两项只记录）、日志不含代理密码 |
| 网络 direct / system | 部分 | Windows：direct 用 `--no-proxy-server`；Linux：每个分区的 WebKitGTK 上下文按 Bot 设置（direct = 不用代理，system = 系统设置）；macOS 的系统 WebView 总是跟随系统代理设置，direct 无法强制直连 |
| 下载 | 已对齐（部分） | 存到 `下载/Crane Bots/<botId>/`，重名自动编号，「在文件夹中显示」可用。下载中报告已收字节（`src-tauri/src/dlprogress.rs`，每个下载最多每 250 毫秒一次）：Windows 用 WebView2 下载操作的 `BytesReceivedChanged`、Linux 用 WebKitGTK 的 `received-data`，都带总字节（服务器给了长度时）；**Linux** 另在 Response 策略里对无法显示的 MIME 调用 `download()`，否则 WebKitGTK 会忽略响应、下载事件为 0；无图形会话里 `download_dir` 为空时回退到 `~/Downloads` 或应用数据目录；**macOS** 的 WKDownload 归 wry 管，改为量正在写入的文件，只有已收字节、没有总字节。下载条显示百分比和「已收 / 总共」，总字节未知时只显示已收。e2e 三平台：4 MB 慢速下载过程中收到中间字节（Windows / Linux 带总字节），完成后字节数正确 |
| 权限（麦克风/摄像头/通知） | 已对齐（macOS 部分） | 已存「始终允许」和本页「允许一次」直接放行。新请求弹出权限条：**Windows / Linux** 把网页的请求挂起等用户回答（WebView2 的 deferral、WebKitGTK 保留请求对象，`src-tauri/src/permwait.rs`），允许后网页立即拿到权限、不刷新页面，与 Electron 相同；同时请求摄像头和麦克风时两项都允许才放行。Windows 关掉 WebView2 自己在配置文件里记住回答（`SavesInProfile = false`），每次都按 Crane 的授权判断，所以在 Crane 里撤销「始终允许」对下一次请求立即生效。**macOS**：WKWebView 的回答回调归 wry，仍是先拒绝、用户允许后刷新页面让网页重新请求。e2e：Windows / Linux 网页请求通知权限，「允许一次」后网页的 Promise 得到 granted、页面未刷新 |
| 会话导入（Bot / 号池账号） | 已对齐 | 同一解析规则（只保留平台自己站点的 Cookie），写入该分区自己的 Cookie 仓 |
| 号池账号登录窗口 | 已对齐 | 账号自己的分区；Google OAuth 交给系统默认浏览器（与 Electron 相同）；关窗后按平台 Cookie 判断是否已登录 |
| 弹窗（OAuth / SSO / 同站） | 已对齐 | Bot 网页与号池登录窗口里的 `window.open` 按 Electron `decidePopup` 规则：已知登录站点（Microsoft、Apple、OpenAI 等）或路径含 oauth / authorize / auth / sso / saml 的弹窗、以及与打开者同站的弹窗，在子窗口里打开，并与打开者共用同一隔离配置（Windows 同一 WebView2 环境、Linux 关联的 WebKitGTK 视图、macOS 同一 `WKWebViewConfiguration`，经 `window_features`），所以登录结果落在该 Bot 自己的会话里，`window.opener` 可用；Google 登录交给系统浏览器；其他站点在系统浏览器打开；非 http(s) 或带账号密码的地址拒绝。弹窗不接受下载和设备权限。e2e 尚未覆盖弹窗（无用户手势的 `window.open` 会被 WebView 拦截），逻辑有单元测试 |
| 遮挡保护（打开对话框时隐藏原生网页） | 已对齐（部分） | 隐藏原生 webview；没有 Electron 的页面截图占位 |
| 冒烟测试（`CRANE_DESKTOP_SMOKE_TEST`） | 已对齐 | `src-tauri/src/smoke.rs` + `e2e/smoke.mjs`，三平台 CI 真实启动；Linux / Windows 另有 `tauri-driver` WebDriver 检查（见「真实运行测试」） |
