using FlaUI.Core.AutomationElements;
using FlaUI.Core.Definitions;
using Xunit;

[assembly: CollectionBehavior(DisableTestParallelization = true)]

namespace Crane.UiTests;

/// <summary>主窗口：Core 握手、新建会话、发消息、手机连接开关读 Tauri 的同一份设置、关窗口 Core 跟着退出。</summary>
public class ShellTests
{
    private static readonly TimeSpan Long = TimeSpan.FromSeconds(60);

    [Fact]
    public void StartsCoreCreatesSessionSendsAndQuitsClean()
    {
        int? core;
        using (var s = new AppSession())
        {
            var add = s.ById("NewSession", 90).AsButton();
            s.WaitUntil(() => add.IsEnabled, TimeSpan.FromSeconds(90), "Core 就绪（新建会话可用）");
            core = s.CorePid();
            Assert.NotNull(core);
            add.Invoke();
            s.WaitUntil(() => s.ById("Composer").IsEnabled, Long, "输入框可用");
            var composer = s.ById("Composer").AsTextBox();
            composer.Text = "UI 测试：你好";
            s.ById("Send").AsButton().Invoke();
            s.ByName("UI 测试：你好", 30); // 用户气泡出现在对话区
            s.WaitUntil(() => s.ById("ThreadList").FindAllDescendants(c => c.ByControlType(ControlType.Button)).Length >= 1, Long, "侧栏出现会话");
        }
        Assert.False(AppSession.Alive(core!.Value), "关窗口后 Core 还在");
    }

    [Fact]
    public void PhoneAccessToggleReadsTauriPreferences()
    {
        using var s = new AppSession(prepare: (_, prefs) =>
            File.WriteAllText(Path.Combine(prefs, "desktop-preferences.json"), "{\"phoneAccess\":true,\"phoneTls\":false}"));
        var toggle = s.ById("PhoneAccess", 90).AsToggleButton();
        s.WaitUntil(() => toggle.ToggleState == ToggleState.On, Long, "手机连接开关为开（读自 Tauri 的 desktop-preferences.json）");
    }
}
