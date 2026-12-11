using System.Diagnostics;

namespace Crane.Client;

/// <summary>进程是否还在、是什么进程。抽出来是为了单测（真实实现读系统）。</summary>
public interface IProcessProbe
{
    bool Alive(int pid);
    /// <summary>Windows：进程映像名（node）；macOS / Linux：「父 pid + 空格 + 命令行」（与 Tauri 的 ps -o ppid=,command= 同形）。认不出返回 null。</summary>
    string? Identity(int pid);
    void Terminate(int pid);
    void Kill(int pid);
}

public sealed class SystemProcessProbe : IProcessProbe
{
    public static readonly SystemProcessProbe Instance = new();

    public bool Alive(int pid)
    {
        if (pid <= 0) return false;
        try
        {
            using var p = Process.GetProcessById(pid);
            return !p.HasExited;
        }
        catch (ArgumentException) { return false; }
        catch (InvalidOperationException) { return false; }
        catch (System.ComponentModel.Win32Exception) { return true; } // 进程在，只是没权限看
    }

    public string? Identity(int pid)
    {
        try
        {
            if (OperatingSystem.IsWindows())
            {
                using var p = Process.GetProcessById(pid);
                return p.ProcessName;
            }
            var cmd = File.ReadAllText($"/proc/{pid}/cmdline").Replace('\0', ' ').Trim();
            var stat = File.ReadAllText($"/proc/{pid}/stat");
            var close = stat.LastIndexOf(')');
            var ppid = close < 0 ? "?" : stat[(close + 2)..].Split(' ')[1];
            return cmd.Length == 0 ? null : $"{ppid} {cmd}";
        }
        catch (Exception e) when (e is ArgumentException or InvalidOperationException or IOException or UnauthorizedAccessException or System.ComponentModel.Win32Exception)
        {
            return null;
        }
    }

    public void Terminate(int pid)
    {
        if (OperatingSystem.IsWindows()) { Kill(pid); return; }
        try { Process.Start(new ProcessStartInfo("kill", ["-TERM", pid.ToString()]) { UseShellExecute = false })?.WaitForExit(2000); }
        catch (System.ComponentModel.Win32Exception) { }
    }

    public void Kill(int pid)
    {
        try
        {
            using var p = Process.GetProcessById(pid);
            p.Kill();
        }
        catch (Exception e) when (e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception) { }
    }
}
