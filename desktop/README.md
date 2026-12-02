# Crane 桌面版（Windows 绿色版）/ Crane for Windows (portable)

一个文件夹：双击 `Crane.exe`，托盘出现鹤，Crane 在自己的窗口里打开。没有安装程序，没有 npm 依赖。
One folder: double-click `Crane.exe`, a crane appears in the tray, and Crane opens in its own window. No installer, no npm dependencies.

## 构建 / Build

在 Windows 10/11 上（需要 Node ≥ 22.6，推荐 24；.NET Framework 4 随 Windows 自带）：
On Windows 10/11 (Node ≥ 22.6, 24 recommended; .NET Framework 4 ships with Windows):

```bat
node desktop\build.mjs
```

脚本会 / The script:

1. 找到 `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`（找不到会直接报错）/ finds the .NET Framework 4 `csc.exe` (fails with a clear message if missing);
2. 从 `web/icon.png` 生成多尺寸 `crane.ico`（16/24/32/48/64/128/256，纯 Node 实现）/ generates a multi-size `crane.ico` in plain Node;
3. 用 `/target:winexe /win32icon` 编译 `desktop/launcher.cs` → `Crane.exe`（只用 System、System.Drawing、System.Windows.Forms）/ compiles the launcher;
4. 复制当前 `node.exe` 以及 `src/ web/ roles/ bin/ package.json LICENSE THIRD_PARTY_NOTICES.md README.md` / copies the running `node.exe` and the sources;
5. 打印每一项和总体积 / prints every item's size and the total.

产物在 `dist\Crane\`（已在 `.gitignore`）。约 95 MB，几乎全是 `node.exe`。把整个文件夹复制到任意位置即可使用。
Output: `dist\Crane\` (git-ignored), about 95 MB, almost all of it `node.exe`. Copy the whole folder anywhere.

其他选项 / Options: `--out <dir>` 换输出目录 / another output directory；`--skip-compile` 在任何系统上只整理文件和图标（不生成 `Crane.exe`、不复制 `node.exe`）/ stage files and the icon only, on any OS. 脚本不会清空不是它创建的目录 / it never clears a directory it did not create.

`launcher.cs` 必须保持 **C# 5** 语法（系统自带的 csc 4.0.30319 不认识 `$""`、`?.`、`nameof`、`=>` 成员等）；`npm test` 会扫描这些写法。
`launcher.cs` must stay **C# 5** (the built-in csc 4.0.30319 rejects `$""`, `?.`, `nameof`, `=>` members, …); `npm test` scans for them.

## 运行时做了什么 / What happens at run time

- **单实例 / Single instance**：每个 Crane 主目录一个互斥锁，`~\.crane\state\desktop.lock` 记录 `{pid, port, startedAt}`。再次双击只会把已有窗口拉到前台（窗口关了就重新打开），不会再起第二个服务。 A second double-click brings the existing window forward (or reopens it); it never starts a second server.
- **服务 / Server**：隐藏启动 `node.exe --experimental-strip-types --no-warnings src\cli.ts serve --desktop --port 7788`。7788 被占用时自动换一个空闲端口，实际端口写在 `~\.crane\state\desktop.json`。服务进程放在 Windows 作业对象里：启动器无论怎么退出（包括崩溃），node 及其子进程都会一起结束。日志：`~\.crane\state\desktop.log`。 If 7788 is busy a free port is used; node runs in a kill-on-close job object; log at `state\desktop.log`.
- **免配对码 / No pairing code to type**：启动器生成一次性密钥，经环境变量交给服务（服务读到后立即从自身环境删除，工具子进程拿不到）；只能在本机、非浏览器请求、用一次，换得"桌面"设备令牌。每次启动替换上一次的桌面设备，不会越积越多。窗口地址里只放一次性配对码，**长期令牌不进命令行**；窗口已有可用令牌时会忽略这个码。 A one-time secret (environment variable, scrubbed by the server at once) is traded for the desktop device token from this computer only. The window URL carries only a one-time pairing code, never the long-lived token.
- **窗口 / Window**：`msedge.exe --app=… --user-data-dir=%LOCALAPPDATA%\Crane\window`，与日常浏览分开；没有 Edge 用 Chrome，再没有就用默认浏览器。任务栏图标会是 Edge/Chrome 的。 Edge app window with its own profile; Chrome, then the default browser, as fallbacks. The taskbar shows the browser's icon.
- **托盘 / Tray**：正在工作的角色、待审批数（每 5 秒读 `/api/status`；读不到就显示"状态未知"，不猜）、打开、开机自启（`HKCU\…\Run`，默认关）、退出（先 `POST /api/shutdown` 优雅关闭，6 秒后仍未退出才结束进程）。 Working roles and pending approvals (unknown when unreadable, never guessed), Open, Start at sign-in (off by default), Quit (graceful shutdown first).

## SmartScreen 与签名 / SmartScreen and signing

`Crane.exe` 没有代码签名。第一次运行 Windows 可能显示「Windows 已保护你的电脑 / 未知发布者」：点 **更多信息 → 仍要运行**。这是因为没有证书，不代表文件有问题；你可以对照源码（`desktop/launcher.cs`）自己构建。若从网上下载了压缩包，也可以在解压前右键 → 属性 → 勾选「解除锁定」。
`Crane.exe` is unsigned, so SmartScreen may say "Windows protected your PC / Unknown publisher": choose **More info → Run anyway**. It means there is no certificate, not that the file is harmful; build it yourself from `desktop/launcher.cs` if you prefer. For a downloaded zip, right-click → Properties → Unblock before extracting.

## 暂不做 / Deferred

- **SEA 单文件 / Single-file SEA**：Node 24 能生成 SEA blob，但注入需要 `postject`（npm 包）。为保持零依赖，先发绿色版。若以后做，`postject` 只作构建期依赖并记入 `THIRD_PARTY_NOTICES.md`；不要手写 PE 资源注入。 Needs `postject` for injection; deferred to keep zero dependencies.
- **WebView2 原生窗口 / WebView2 window**：需要 NuGet SDK，破坏零依赖；`msedge --app` 已够用。 Needs the NuGet SDK.
- **代码签名 / Code signing**：需要证书。 Needs a certificate.

## 只能在 Windows 上验证的 / Verify on Windows

在 Linux 上已做：`launcher.cs` 用 Roslyn `-langversion:5` 对 .NET Framework 4.0 引用程序集编译通过（0 警告）、C# 6+ 语法扫描、服务端端点测试、图标格式测试。以下需要在 Windows 上手动确认：
Checked on Linux: Roslyn `-langversion:5` compile against .NET Framework 4.0 reference assemblies (0 warnings), the C# 6+ scan, server endpoint tests, icon format tests. Confirm on Windows by hand:

1. `node desktop\build.mjs` 成功，`dist\Crane\Crane.exe` 有鹤图标 / build succeeds and the exe shows the crane icon;
2. 双击 → 托盘出现、窗口打开且已登录（不出现配对页）/ double-click → tray icon, window opens already signed in;
3. 再双击 → 不起第二个服务，窗口到前台 / double-click again → no second server, window comes forward;
4. 先占用 7788（如另开 `crane serve`）再启动 → 仍能打开 / with 7788 taken it still opens;
5. 托盘显示工作中角色和待审批数；开机自启开关写入/删除 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run\Crane` / tray status and the Run key toggle;
6. 退出 → `node.exe` 消失，`desktop.json`、`desktop.lock` 被删除；任务管理器结束 `Crane.exe` → `node.exe` 也随之结束 / Quit removes node and the state files; killing Crane.exe also ends node.
