using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace Crane.Client;

/// <summary>
/// Windows：用 Job Object 把 Core 绑在 App 上（与 Tauri 的 job.rs 一致）。
/// KILL_ON_JOB_CLOSE：App 以任何方式结束（包括任务管理器强杀），系统关掉句柄，Core 跟着结束。
/// SILENT_BREAKAWAY_OK：只有 Core 本身在 Job 里，它再拉起的进程（比如用户从 Crane 打开的登录终端）不被连带关掉。
/// 句柄故意从不关闭：进程结束时由系统关，这正是要的效果。
/// </summary>
[SupportedOSPlatform("windows")]
public static partial class JobObject
{
    private const int JobObjectExtendedLimitInformation = 9;
    internal const uint JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK = 0x00001000;
    internal const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimit
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public nuint MinimumWorkingSetSize;
        public nuint MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public nuint Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimit
    {
        public BasicLimit BasicLimitInformation;
        public IoCounters IoInfo;
        public nuint ProcessMemoryLimit;
        public nuint JobMemoryLimit;
        public nuint PeakProcessMemoryUsed;
        public nuint PeakJobMemoryUsed;
    }

    [LibraryImport("kernel32.dll", EntryPoint = "CreateJobObjectW", SetLastError = true, StringMarshalling = StringMarshalling.Utf16)]
    private static partial nint CreateJobObject(nint attributes, string? name);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static unsafe partial bool SetInformationJobObject(nint job, int infoClass, void* info, uint length);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool AssignProcessToJobObject(nint job, nint process);

    [LibraryImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    internal static partial bool CloseHandle(nint handle);

    private static readonly Lazy<nint> Shared = new(() => Create(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK));

    /// <summary>新建一个带这些限制的 Job；失败返回 0。单测用它造一个可以主动关闭的 Job。</summary>
    internal static unsafe nint Create(uint flags)
    {
        var handle = CreateJobObject(0, null);
        if (handle == 0) return 0;
        var info = new ExtendedLimit();
        info.BasicLimitInformation.LimitFlags = flags;
        if (!SetInformationJobObject(handle, JobObjectExtendedLimitInformation, &info, (uint)sizeof(ExtendedLimit)))
        {
            CloseHandle(handle);
            return 0;
        }
        return handle;
    }

    internal static void Assign(nint job, nint process)
    {
        if (job == 0) throw new InvalidOperationException($"CreateJobObject failed: {Marshal.GetLastPInvokeError()}");
        if (!AssignProcessToJobObject(job, process))
            throw new InvalidOperationException($"AssignProcessToJobObject failed: {Marshal.GetLastPInvokeError()}");
    }

    /// <summary>把 Core 放进 App 生命周期内唯一的那个 Job（换端口、开手机连接重启 Core 时复用同一个）。</summary>
    public static void BindToShell(nint processHandle) => Assign(Shared.Value, processHandle);
}
