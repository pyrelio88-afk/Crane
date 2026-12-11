/// <summary>测试的临时目录清理：Windows 上 Core 刚退出时文件句柄可能还没放（杀毒、索引），重试几次，删不掉不算测试失败。</summary>
internal static class TestDirs
{
    public static void Delete(string dir)
    {
        for (var i = 0; i < 10; i++)
        {
            try { if (Directory.Exists(dir)) Directory.Delete(dir, true); return; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Thread.Sleep(300); }
        }
    }
}
