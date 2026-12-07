// Crane 桌面启动器（Windows）：单实例、起本地服务、开独立窗口、托盘。
// Compiled by desktop/build.mjs with the .NET Framework 4 csc.exe (4.0.30319), which only speaks C# 5:
// no $"" interpolation, no ?. / ?[, no nameof, no expression-bodied members, no auto-property
// initializers, no `when` filters, no out var. test/desktop-launcher.test.ts scans for these.
// Zero dependencies: System, System.Drawing, System.Windows.Forms only; JSON is read with regexes
// because every payload here is small and has a fixed shape (and System.Web.Extensions is not
// guaranteed to be referenced by default).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyTitle("Crane")]
[assembly: System.Reflection.AssemblyProduct("Crane")]
[assembly: System.Reflection.AssemblyDescription("Crane desktop launcher")]
[assembly: System.Reflection.AssemblyVersion("0.11.0.0")]
[assembly: System.Reflection.AssemblyFileVersion("0.11.0.0")]

namespace CraneDesktop
{
    static class Program
    {
        [STAThread]
        static int Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            string home = Paths.CraneHome();
            string id = Paths.InstanceId(home);
            bool createdNew;
            Mutex mutex = new Mutex(true, "Local\\Crane.Desktop." + id, out createdNew);
            if (!createdNew)
            {
                // Another launcher owns this Crane home: ask it to show its window, start nothing.
                SignalExisting(home, id);
                mutex.Dispose();
                return 0;
            }
            try
            {
                Application.Run(new TrayApp(home, id));
            }
            finally
            {
                try { mutex.ReleaseMutex(); } catch (Exception) { }
                mutex.Dispose();
            }
            return 0;
        }

        static void SignalExisting(string home, string id)
        {
            // The lock file names the live launcher; only signal when that process really exists.
            int pid = LockFile.ReadPid(Paths.LockPath(home));
            bool alive = pid > 0 && Native.ProcessAlive(pid);
            try
            {
                // Let the running launcher move its window to the front (we hold the user's click).
                Native.AllowSetForegroundWindow(alive ? pid : Native.ASFW_ANY);
                EventWaitHandle ev = EventWaitHandle.OpenExisting("Local\\Crane.Desktop.Show." + id);
                ev.Set();
                ev.Dispose();
            }
            catch (Exception)
            {
                MessageBox.Show(L10n.Pick("Crane 已在运行，但没有响应。请在任务栏右下角的托盘图标里打开它。",
                    "Crane is already running but did not respond. Open it from its tray icon."), "Crane",
                    MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
        }
    }

    /// <summary>Bilingual copy. The server's language setting wins once known; Windows UI language before that.</summary>
    static class L10n
    {
        public static volatile bool English = !CultureInfo.CurrentUICulture.Name.StartsWith("zh", StringComparison.OrdinalIgnoreCase);
        public static string Pick(string zh, string en) { return English ? en : zh; }
    }

    static class Paths
    {
        public static string AppDir() { return AppDomain.CurrentDomain.BaseDirectory; }

        /// <summary>Same rule as src/engine.ts: CRANE_HOME, else %USERPROFILE%\.crane.</summary>
        public static string CraneHome()
        {
            string env = Environment.GetEnvironmentVariable("CRANE_HOME");
            if (!string.IsNullOrEmpty(env)) return Path.GetFullPath(env);
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".crane");
        }

        public static string StateDir(string home) { return Path.Combine(home, "state"); }
        public static string LockPath(string home) { return Path.Combine(StateDir(home), "desktop.lock"); }
        public static string ServerStatePath(string home) { return Path.Combine(StateDir(home), "desktop.json"); }
        public static string PrefsPath(string home) { return Path.Combine(StateDir(home), "desktop-prefs.json"); }
        public static string LogPath(string home) { return Path.Combine(StateDir(home), "desktop.log"); }

        /// <summary>Separate browser profile so the app window is its own window, apart from the user's browsing.</summary>
        public static string WindowProfile()
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Crane", "window");
        }

        public static string InstanceId(string home)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] h = sha.ComputeHash(Encoding.UTF8.GetBytes(home.ToLowerInvariant()));
                return BitConverter.ToString(h, 0, 8).Replace("-", "");
            }
        }

        public static string Quote(string arg)
        {
            if (arg.Length > 0 && arg.IndexOfAny(new char[] { ' ', '\t', '"' }) < 0) return arg;
            StringBuilder sb = new StringBuilder("\"");
            int slashes = 0;
            foreach (char c in arg)
            {
                if (c == '\\') { slashes++; continue; }
                if (c == '"') { sb.Append('\\', slashes * 2 + 1); sb.Append('"'); }
                else { sb.Append('\\', slashes); sb.Append(c); }
                slashes = 0;
            }
            sb.Append('\\', slashes * 2);
            sb.Append('"');
            return sb.ToString();
        }
    }

    /// <summary>~/.crane/state/desktop.lock: {"pid":…,"port":…,"startedAt":…}. Atomic replace, removed on exit.</summary>
    static class LockFile
    {
        public static void Write(string path, int pid, int port)
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            long now = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
            string json = "{\"pid\":" + pid + ",\"port\":" + port + ",\"startedAt\":" + now + "}\n";
            string tmp = path + "." + pid + ".tmp";
            File.WriteAllText(tmp, json, new UTF8Encoding(false));
            if (File.Exists(path)) File.Replace(tmp, path, null);
            else File.Move(tmp, path);
        }

        public static int ReadPid(string path) { return ReadInt(path, "pid"); }

        public static int ReadInt(string path, string key)
        {
            try
            {
                Match m = Regex.Match(File.ReadAllText(path), "\"" + key + "\"\\s*:\\s*(\\d{1,10})");
                int v;
                if (m.Success && int.TryParse(m.Groups[1].Value, out v)) return v;
            }
            catch (Exception) { }
            return 0;
        }

        public static void RemoveIfOurs(string path, int pid)
        {
            try { if (ReadPid(path) == pid) File.Delete(path); } catch (Exception) { }
        }
    }

    static class Http
    {
        /// <summary>Loopback HTTP without proxies or an Origin header. Returns the status (0 = no answer).</summary>
        public static int Send(string method, string url, string token, string body, int timeoutMs, out string text)
        {
            text = "";
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = method;
                req.Proxy = null; // a system proxy must never see loopback traffic or the token
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.KeepAlive = false;
                req.UserAgent = "CraneDesktop/0.3";
                if (!string.IsNullOrEmpty(token)) req.Headers[HttpRequestHeader.Authorization] = "Bearer " + token;
                if (body != null)
                {
                    byte[] data = Encoding.UTF8.GetBytes(body);
                    req.ContentType = "application/json";
                    req.ContentLength = data.Length;
                    using (Stream s = req.GetRequestStream()) { s.Write(data, 0, data.Length); }
                }
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                {
                    text = ReadAll(res);
                    return (int)res.StatusCode;
                }
            }
            catch (WebException e)
            {
                HttpWebResponse res = e.Response as HttpWebResponse;
                if (res == null) return 0;
                using (res) { text = ReadAll(res); return (int)res.StatusCode; }
            }
            catch (Exception) { return 0; }
        }

        static string ReadAll(HttpWebResponse res)
        {
            using (StreamReader r = new StreamReader(res.GetResponseStream(), Encoding.UTF8)) { return r.ReadToEnd(); }
        }
    }

    static class Native
    {
        public const int ASFW_ANY = -1;
        const int SW_RESTORE = 9;
        const uint WM_CLOSE = 0x0010;

        [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int pid);
        [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int cmd);
        [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int max);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hWnd, StringBuilder s, int max);
        delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
        [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attrs, string name);
        [DllImport("kernel32.dll")] static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
        [DllImport("kernel32.dll")] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

        [StructLayout(LayoutKind.Sequential)]
        struct BasicLimits
        {
            public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
            public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct IoCounters
        {
            public ulong ReadOperationCount; public ulong WriteOperationCount; public ulong OtherOperationCount;
            public ulong ReadTransferCount; public ulong WriteTransferCount; public ulong OtherTransferCount;
        }
        [StructLayout(LayoutKind.Sequential)]
        struct ExtendedLimits
        {
            public BasicLimits Basic; public IoCounters Io;
            public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit; public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
        }

        /// <summary>
        /// A job object that kills everything in it (node and the tools it started) when the launcher's
        /// handle closes — including when the launcher crashes. Returns IntPtr.Zero if unavailable.
        /// </summary>
        public static IntPtr KillOnCloseJob()
        {
            IntPtr job = CreateJobObject(IntPtr.Zero, null);
            if (job == IntPtr.Zero) return job;
            ExtendedLimits info = new ExtendedLimits();
            info.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            int size = Marshal.SizeOf(typeof(ExtendedLimits));
            IntPtr ptr = Marshal.AllocHGlobal(size);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                if (!SetInformationJobObject(job, 9, ptr, (uint)size)) return IntPtr.Zero; // JobObjectExtendedLimitInformation
            }
            finally { Marshal.FreeHGlobal(ptr); }
            return job;
        }

        public static bool AddToJob(IntPtr job, Process p)
        {
            return job != IntPtr.Zero && AssignProcessToJobObject(job, p.Handle);
        }

        public static bool ProcessAlive(int pid)
        {
            try { Process p = Process.GetProcessById(pid); bool alive = !p.HasExited; p.Dispose(); return alive; }
            catch (Exception) { return false; }
        }

        /// <summary>
        /// The Crane app window: a Chromium top-level window titled exactly "Crane" (app windows show
        /// the page title alone; normal browser windows append " - Microsoft Edge" etc.).
        /// </summary>
        public static IntPtr FindAppWindow()
        {
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr h, IntPtr l)
            {
                if (!IsWindowVisible(h)) return true;
                StringBuilder cls = new StringBuilder(64), title = new StringBuilder(64);
                GetClassName(h, cls, cls.Capacity);
                if (cls.ToString() != "Chrome_WidgetWin_1") return true;
                GetWindowText(h, title, title.Capacity);
                if (title.ToString() != "Crane") return true;
                uint pid;
                GetWindowThreadProcessId(h, out pid);
                try
                {
                    string name = Process.GetProcessById((int)pid).ProcessName.ToLowerInvariant();
                    if (name != "msedge" && name != "chrome") return true;
                }
                catch (Exception) { return true; }
                found = h;
                return false;
            }, IntPtr.Zero);
            return found;
        }

        public static bool Focus(IntPtr h)
        {
            if (h == IntPtr.Zero) return false;
            if (IsIconic(h)) ShowWindow(h, SW_RESTORE);
            return SetForegroundWindow(h);
        }

        public static void Close(IntPtr h) { if (h != IntPtr.Zero) PostMessage(h, WM_CLOSE, IntPtr.Zero, IntPtr.Zero); }
    }

    sealed class TrayApp : ApplicationContext
    {
        const int PreferredPort = 7788;
        readonly string home, appDir, instanceId;
        readonly int myPid = Process.GetCurrentProcess().Id;
        readonly object logLock = new object();
        readonly Control ui = new Control();
        readonly NotifyIcon tray = new NotifyIcon();
        readonly ContextMenuStrip menu = new ContextMenuStrip();
        readonly ToolStripMenuItem rolesItem = new ToolStripMenuItem();
        readonly ToolStripMenuItem approvalsItem = new ToolStripMenuItem();
        readonly ToolStripMenuItem openItem = new ToolStripMenuItem();
        readonly ToolStripMenuItem lanItem = new ToolStripMenuItem();
        readonly ToolStripMenuItem autostartItem = new ToolStripMenuItem();
        readonly ToolStripMenuItem quitItem = new ToolStripMenuItem();
        readonly System.Windows.Forms.Timer poll = new System.Windows.Forms.Timer();
        EventWaitHandle showEvent;
        Process child;
        IntPtr job = IntPtr.Zero;
        volatile int port;
        volatile string token;
        volatile bool quitting, ready, polling, restarting;
        int lastPending = -1;
        DateTime lastOpen = DateTime.MinValue;

        public TrayApp(string home, string instanceId)
        {
            this.home = home;
            this.instanceId = instanceId;
            appDir = Paths.AppDir();
            IntPtr handle = ui.Handle; // create the marshaling window on the UI thread now
            poll.Interval = 5000;
            poll.Tick += delegate { PollStatus(); };
            BuildTray();
            showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, "Local\\Crane.Desktop.Show." + instanceId);
            Thread waiter = new Thread(WaitForShowRequests);
            waiter.IsBackground = true;
            waiter.Start();
            Application.ApplicationExit += delegate { Cleanup(); };
            Thread start = new Thread(StartServer);
            start.IsBackground = true;
            start.Start();
        }

        void BuildTray()
        {
            rolesItem.Enabled = false;
            approvalsItem.Enabled = false;
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += delegate { OpenWindow(); };
            lanItem.Click += delegate { ToggleLan(); };
            autostartItem.Click += delegate { ToggleAutostart(); };
            quitItem.Click += delegate { Quit(); };
            menu.Items.Add(rolesItem);
            menu.Items.Add(approvalsItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(openItem);
            menu.Items.Add(lanItem);
            menu.Items.Add(autostartItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(quitItem);
            menu.Opening += delegate { lanItem.Checked = LanEnabled(); autostartItem.Checked = AutostartEnabled(); };
            tray.ContextMenuStrip = menu;
            tray.Icon = LoadIcon();
            tray.MouseClick += delegate(object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) OpenWindow(); };
            Relabel();
            SetStatus(L10n.Pick("正在启动…", "Starting…"), "");
            tray.Visible = true;
        }

        void Relabel()
        {
            openItem.Text = L10n.Pick("打开 Crane", "Open Crane");
            lanItem.Text = L10n.Pick("允许手机连接（局域网 / Tailscale）", "Allow phone connection (LAN / Tailscale)");
            autostartItem.Text = L10n.Pick("开机自启", "Start at sign-in");
            quitItem.Text = L10n.Pick("退出", "Quit");
        }

        Icon LoadIcon()
        {
            try
            {
                string ico = Path.Combine(appDir, "crane.ico");
                if (File.Exists(ico)) return new Icon(ico, SystemInformation.SmallIconSize);
                return Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch (Exception) { return SystemIcons.Application; }
        }

        void SetStatus(string roles, string approvals)
        {
            rolesItem.Text = roles;
            approvalsItem.Text = approvals;
            approvalsItem.Visible = approvals.Length > 0;
            string tip = "Crane · " + roles;
            tray.Text = tip.Length > 63 ? tip.Substring(0, 62) + "…" : tip; // NotifyIcon.Text is capped at 63 chars
        }

        void OnUi(MethodInvoker fn)
        {
            if (ui.IsDisposed) return;
            try { ui.BeginInvoke(fn); } catch (Exception) { }
        }

        void Log(string line)
        {
            lock (logLock)
            {
                try
                {
                    string path = Paths.LogPath(home);
                    Directory.CreateDirectory(Path.GetDirectoryName(path));
                    FileInfo fi = new FileInfo(path);
                    if (fi.Exists && fi.Length > 1024 * 1024) { File.Copy(path, path + ".1", true); File.Delete(path); }
                    File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + Environment.NewLine, Encoding.UTF8);
                }
                catch (Exception) { }
            }
        }

        // ---------- server lifecycle (background thread) ----------

        void StartServer()
        {
            string error = null;
            try { error = Launch(); }
            catch (Exception e) { error = e.Message; }
            if (error == null) return;
            Log("start failed: " + error);
            OnUi(delegate
            {
                if (quitting) return;
                MessageBox.Show(L10n.Pick("Crane 没能启动：", "Crane could not start: ") + error + "\n\n" +
                    L10n.Pick("日志：", "Log: ") + Paths.LogPath(home), "Crane", MessageBoxButtons.OK, MessageBoxIcon.Error);
                Quit();
            });
        }

        /// <summary>Start node, wait until it answers, trade the one-time secret for a token. Returns an error or null.</summary>
        string Launch()
        {
            string node = Path.Combine(appDir, "node.exe");
            string cli = Path.Combine(Path.Combine(appDir, "src"), "cli.ts");
            if (!File.Exists(node)) return L10n.Pick("找不到 node.exe：", "node.exe is missing: ") + node;
            if (!File.Exists(cli)) return L10n.Pick("找不到程序文件：", "Program files are missing: ") + cli;
            string serverState = Paths.ServerStatePath(home);
            try { File.Delete(serverState); } catch (Exception) { } // stale record from a crash

            string secret = NewSecret();
            string args = "--experimental-strip-types --no-warnings " + Paths.Quote(cli) + " serve --desktop --port " + PreferredPort + (LanEnabled() ? " --lan" : "");
            ProcessStartInfo psi = new ProcessStartInfo(node, args);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            psi.WorkingDirectory = appDir;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;
            psi.EnvironmentVariables["CRANE_DESKTOP_SECRET"] = secret; // the server scrubs it from its env at once
            psi.EnvironmentVariables["CRANE_HOME"] = home;

            if (job == IntPtr.Zero) job = Native.KillOnCloseJob();
            Process p = new Process();
            p.StartInfo = psi;
            p.EnableRaisingEvents = true;
            p.OutputDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log("node: " + e.Data); };
            p.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e) { if (e.Data != null) Log("node! " + e.Data); };
            p.Exited += delegate { OnChildExit(); };
            if (!p.Start()) return L10n.Pick("无法启动 node.exe", "node.exe did not start");
            child = p;
            if (!Native.AddToJob(job, p)) Log("job object unavailable; node will be stopped explicitly on quit");
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            Log("started node pid " + p.Id);

            // 1. desktop.json names our child's pid and its port (7788, or a free port if 7788 was busy).
            DateTime deadline = DateTime.UtcNow.AddSeconds(60);
            int found = 0;
            while (DateTime.UtcNow < deadline && !quitting)
            {
                if (p.HasExited) return L10n.Pick("服务启动后立即退出了。", "The server exited during startup.");
                if (LockFile.ReadInt(serverState, "pid") == p.Id) { found = LockFile.ReadInt(serverState, "port"); if (found > 0) break; }
                Thread.Sleep(200);
            }
            if (quitting) return null;
            if (found <= 0) return L10n.Pick("等待服务启动超时（60 秒）。", "Timed out waiting for the server (60 s).");
            port = found;
            string body;
            // 2. it answers HTTP.
            int status = 0;
            while (DateTime.UtcNow < deadline && (status = Http.Send("GET", Url("/api/ping"), null, null, 2000, out body)) != 200) Thread.Sleep(200);
            if (status != 200) return L10n.Pick("服务没有响应。", "The server is not answering.");
            // 3. one-time secret → the desktop device token.
            status = Http.Send("POST", Url("/api/desktop/bootstrap"), null, "{\"secret\":\"" + secret + "\"}", 5000, out body);
            Match m = Regex.Match(body, "\"token\"\\s*:\\s*\"(crd_[A-Za-z0-9_-]{20,})\"");
            if (status != 200 || !m.Success) return L10n.Pick("无法取得本机令牌（HTTP ", "Could not obtain the local token (HTTP ") + status + ").";
            token = m.Groups[1].Value;
            // 4. the token works.
            status = Http.Send("GET", Url("/api/health"), token, null, 5000, out body);
            if (status != 200) return "/api/health HTTP " + status;
            LockFile.Write(Paths.LockPath(home), myPid, port);
            ready = true;
            Log("ready on port " + port);
            OnUi(delegate
            {
                if (quitting) return;
                poll.Start();
                PollStatus();
                OpenWindow();
            });
            return null;
        }

        string Url(string path) { return "http://127.0.0.1:" + port + path; }

        bool LanEnabled()
        {
            try
            {
                string path = Paths.PrefsPath(home);
                if (!File.Exists(path)) return false;
                string raw = File.ReadAllText(path, Encoding.UTF8);
                return Regex.IsMatch(raw, "\"lan\"\\s*:\\s*true");
            }
            catch (Exception) { return false; }
        }

        void SetLanEnabled(bool on)
        {
            try
            {
                string path = Paths.PrefsPath(home);
                Directory.CreateDirectory(Path.GetDirectoryName(path));
                File.WriteAllText(path, "{\"lan\":" + (on ? "true" : "false") + "}", Encoding.UTF8);
            }
            catch (Exception e) { Log("prefs save: " + e.Message); }
        }

        void ToggleLan()
        {
            if (restarting || quitting) return;
            bool next = !LanEnabled();
            if (next)
            {
                DialogResult r = MessageBox.Show(
                    L10n.Pick("开启后 Crane 将监听本机局域网 / Tailscale 地址以便手机连接（请仅在受信任的家庭网络或个人 VPN 中使用）。是否立即切换并重启本地服务？",
                              "Allowing phone connection binds Crane to your LAN / Tailscale interfaces (only use on a trusted home network or personal VPN). Restart the local server now?"),
                    "Crane", MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
                if (r != DialogResult.Yes) return;
            }
            SetLanEnabled(next);
            lanItem.Checked = next;
            restarting = true;
            ready = false;
            poll.Stop();
            SetStatus(L10n.Pick("正在切换手机连接模式…", "Switching phone access…"), "");
            Thread t = new Thread(delegate()
            {
                StopServer(4000);
                StartServer();
                restarting = false;
            });
            t.IsBackground = true;
            t.Start();
        }

        static string NewSecret()
        {
            byte[] b = new byte[32];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider()) { rng.GetBytes(b); }
            return Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        }

        void OnChildExit()
        {
            if (quitting || restarting) return;
            int code = -1;
            try { code = child.ExitCode; } catch (Exception) { }
            Log("node exited unexpectedly, code " + code);
            if (!ready) return; // Launch() reports startup failures itself
            OnUi(delegate
            {
                if (quitting) return;
                MessageBox.Show(L10n.Pick("Crane 服务意外退出（代码 ", "The Crane server stopped unexpectedly (code ") + code + ").\n\n" +
                    L10n.Pick("日志：", "Log: ") + Paths.LogPath(home), "Crane", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                Quit();
            });
        }

        // ---------- tray status (polls /api/status every 5 s off the UI thread) ----------

        void PollStatus()
        {
            if (polling || quitting || !ready) return;
            polling = true;
            ThreadPool.QueueUserWorkItem(delegate
            {
                string body, settings;
                int status = Http.Send("GET", Url("/api/status"), token, null, 3000, out body);
                int sstatus = Http.Send("GET", Url("/api/settings"), token, null, 3000, out settings);
                polling = false;
                if (sstatus == 200)
                {
                    Match lang = Regex.Match(settings, "\"language\"\\s*:\\s*\"(en|zh-CN)\"");
                    if (lang.Success) L10n.English = lang.Groups[1].Value == "en";
                }
                string roles, approvals;
                int pendingCount = -1;
                if (status == 200) pendingCount = Describe(body, out roles, out approvals);
                else
                {
                    // Never guess: an unanswered poll is shown as unknown, not as "nothing running".
                    roles = L10n.Pick("状态未知（服务未响应）", "Status unknown (server not answering)");
                    approvals = "";
                }
                OnUi(delegate
                {
                    Relabel();
                    SetStatus(roles, approvals);
                    // Tell the user once when something new needs them; unknown (-1) never triggers it.
                    if (pendingCount > 0 && lastPending >= 0 && pendingCount > lastPending)
                        tray.ShowBalloonTip(4000, "Crane", approvals, ToolTipIcon.Info);
                    if (pendingCount >= 0) lastPending = pendingCount;
                });
            });
        }

        /// <summary>Tray lines from /api/status. Returns the pending count, or -1 when the reply is unreadable.</summary>
        static int Describe(string json, out string roles, out string approvals)
        {
            List<string> names = new List<string>();
            Match list = Regex.Match(json, "\"runningRoles\"\\s*:\\s*\\[([^\\]]*)\\]");
            Match pending = Regex.Match(json, "\"pendingApprovals\"\\s*:\\s*(\\d+)");
            if (!list.Success || !pending.Success)
            {
                roles = L10n.Pick("状态未知（无法解析）", "Status unknown (unreadable reply)");
                approvals = "";
                return -1;
            }
            foreach (Match m in Regex.Matches(list.Groups[1].Value, "\"([A-Za-z0-9_-]{1,64})\"")) names.Add(m.Groups[1].Value);
            roles = names.Count == 0 ? L10n.Pick("没有角色在工作", "No role is working")
                : L10n.Pick("工作中：", "Working: ") + string.Join(L10n.Pick("、", ", "), names.ToArray());
            approvals = L10n.Pick("待审批：", "Approvals waiting: ") + pending.Groups[1].Value;
            int n;
            return int.TryParse(pending.Groups[1].Value, out n) ? n : -1;
        }

        // ---------- window ----------

        void WaitForShowRequests()
        {
            while (true)
            {
                try { showEvent.WaitOne(); }
                catch (Exception) { return; }
                if (quitting) return;
                OnUi(delegate { OpenWindow(); });
            }
        }

        void OpenWindow()
        {
            if (quitting) return;
            if (!ready)
            {
                tray.ShowBalloonTip(3000, "Crane", L10n.Pick("还在启动，请稍候。", "Still starting, one moment."), ToolTipIcon.Info);
                return;
            }
            if (Native.Focus(Native.FindAppWindow())) return;
            if ((DateTime.UtcNow - lastOpen).TotalSeconds < 5) return; // a window is already on its way
            lastOpen = DateTime.UtcNow;
            ThreadPool.QueueUserWorkItem(delegate { OpenNewWindow(); });
        }

        /// <summary>
        /// The long-lived token never goes on a command line (other processes can read those): mint a
        /// one-time pairing code instead, redeemable only from this computer ({"local":true}). The page
        /// skips it when its stored token still works.
        /// </summary>
        void OpenNewWindow()
        {
            string body;
            int status = Http.Send("POST", Url("/api/devices/pair"), token, "{\"local\":true}", 5000, out body);
            Match m = Regex.Match(body, "\"code\"\\s*:\\s*\"([A-Z0-9-]{8,20})\"");
            string url = Url("/") + (status == 200 && m.Success ? "#pair=" + m.Groups[1].Value : "");
            string profile = Paths.WindowProfile();
            try { Directory.CreateDirectory(profile); } catch (Exception) { }
            string args = Paths.Quote("--app=" + url) + " " + Paths.Quote("--user-data-dir=" + profile) +
                " --no-first-run --no-default-browser-check --window-size=1280,860";
            foreach (string browser in BrowserCandidates())
            {
                try
                {
                    if (!File.Exists(browser)) continue;
                    ProcessStartInfo psi = new ProcessStartInfo(browser, args);
                    psi.UseShellExecute = false;
                    Process.Start(psi);
                    Log("opened window with " + browser);
                    return;
                }
                catch (Exception e) { Log("browser failed: " + browser + ": " + e.Message); }
            }
            try { Process.Start(url); Log("opened default browser"); } // last resort: the user's default browser
            catch (Exception e)
            {
                Log("no browser: " + e.Message);
                OnUi(delegate { MessageBox.Show(L10n.Pick("找不到可用的浏览器。请手动打开：", "No browser found. Open this address yourself: ") + Url("/"), "Crane"); });
            }
        }

        static IEnumerable<string> BrowserCandidates()
        {
            string pf = Environment.GetEnvironmentVariable("ProgramFiles") ?? "";
            string pf86 = Environment.GetEnvironmentVariable("ProgramFiles(x86)") ?? "";
            string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            List<string> list = new List<string>();
            AddAppPath(list, "msedge.exe");
            list.Add(Path.Combine(pf86, @"Microsoft\Edge\Application\msedge.exe"));
            list.Add(Path.Combine(pf, @"Microsoft\Edge\Application\msedge.exe"));
            list.Add(Path.Combine(local, @"Microsoft\Edge\Application\msedge.exe"));
            AddAppPath(list, "chrome.exe");
            list.Add(Path.Combine(pf, @"Google\Chrome\Application\chrome.exe"));
            list.Add(Path.Combine(pf86, @"Google\Chrome\Application\chrome.exe"));
            list.Add(Path.Combine(local, @"Google\Chrome\Application\chrome.exe"));
            return list;
        }

        static void AddAppPath(List<string> list, string exe)
        {
            foreach (RegistryKey root in new RegistryKey[] { Registry.CurrentUser, Registry.LocalMachine })
            {
                try
                {
                    using (RegistryKey k = root.OpenSubKey(@"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\" + exe))
                    {
                        if (k == null) continue;
                        string v = k.GetValue(null) as string;
                        if (!string.IsNullOrEmpty(v)) list.Add(v.Trim('"'));
                    }
                }
                catch (Exception) { }
            }
        }

        // ---------- start at sign-in (HKCU Run, off unless the user turns it on) ----------

        const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

        static string RunCommand() { return Paths.Quote(Application.ExecutablePath); }

        static bool AutostartEnabled()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey))
                {
                    string v = k == null ? null : k.GetValue("Crane") as string;
                    return v != null && string.Equals(v, RunCommand(), StringComparison.OrdinalIgnoreCase);
                }
            }
            catch (Exception) { return false; }
        }

        void ToggleAutostart()
        {
            try
            {
                using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey))
                {
                    if (AutostartEnabled()) k.DeleteValue("Crane", false);
                    else k.SetValue("Crane", RunCommand());
                }
            }
            catch (Exception e)
            {
                MessageBox.Show(L10n.Pick("无法修改开机自启：", "Could not change start at sign-in: ") + e.Message, "Crane");
            }
            autostartItem.Checked = AutostartEnabled();
        }

        // ---------- quit ----------

        void Quit()
        {
            if (quitting) return;
            quitting = true;
            poll.Stop();
            SetStatus(L10n.Pick("正在退出…", "Quitting…"), "");
            Thread t = new Thread(delegate()
            {
                StopServer(6000);
                OnUi(delegate
                {
                    Native.Close(Native.FindAppWindow());
                    Cleanup();
                    ExitThread();
                });
            });
            t.IsBackground = true;
            t.Start();
        }

        /// <summary>Ask the server to stop (POST /api/shutdown), wait, and only then kill it.</summary>
        void StopServer(int waitMs)
        {
            Process p = child;
            if (p == null) return;
            try
            {
                if (p.HasExited) return;
                string body;
                if (token != null && port > 0) Http.Send("POST", Url("/api/shutdown"), token, "{}", 3000, out body);
                if (!p.WaitForExit(waitMs))
                {
                    Log("server did not stop in time; killing pid " + p.Id);
                    p.Kill();
                    p.WaitForExit(2000);
                }
            }
            catch (Exception e) { Log("stop: " + e.Message); }
        }

        bool cleaned;
        void Cleanup()
        {
            if (cleaned) return;
            cleaned = true;
            quitting = true;
            if (child != null && !child.HasExited) StopServer(1500); // e.g. Windows is signing out
            LockFile.RemoveIfOurs(Paths.LockPath(home), myPid);
            tray.Visible = false;
            tray.Dispose();
            try { showEvent.Set(); } catch (Exception) { }
        }
    }
}
