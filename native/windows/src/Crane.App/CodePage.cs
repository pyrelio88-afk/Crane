using System.Text.Json;
using Crane.Client;
using Crane.Client.Timeline;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Crane.App;

/// <summary>
/// 代码工作区：当前会话的工作目录（绑定的 worktree，或角色的工作区）——分支、改动文件、diff、暂存、提交、推送（/api/worktrees/:threadKey/*）；
/// 以及会话与仓库的绑定列表（GET /api/worktrees）。
/// </summary>
internal sealed partial class CodePage : Grid
{
    private readonly MainWindow _w;
    private readonly InfoBar _info = Ui.Info("CodeInfo");
    private readonly TextBlock _session = Ui.Id(Ui.Muted(""), "CodeSession");
    private readonly TextBlock _branch = Ui.Id(new TextBlock { FontSize = 14 }, "CodeBranch");
    private readonly StackPanel _files = new() { Spacing = 2 };
    private readonly TextBlock _diff = Ui.Id(new TextBlock { FontFamily = Theme.Mono, FontSize = 12.5, IsTextSelectionEnabled = true, TextWrapping = TextWrapping.NoWrap }, "CodeDiff", "diff");
    private readonly TextBox _message = Ui.Id(new TextBox { PlaceholderText = "提交说明", MinWidth = 360 }, "CodeCommitMessage", "提交说明");
    private readonly StackPanel _bindings = new() { Spacing = 2 };
    private string? _threadKey;

    public CodePage(MainWindow w)
    {
        _w = w;
        var root = new StackPanel { Spacing = 6 };
        root.Children.Add(Ui.Title("代码"));
        root.Children.Add(_session);
        root.Children.Add(_info);
        root.Children.Add(_branch);
        root.Children.Add(Ui.Row(Ui.Button("刷新", "CodeRefresh", () => _ = RefreshAsync()), Ui.Button("全部暂存", "CodeStageAll", () => _ = StageAsync()), Ui.Button("推送", "CodePush", () => _ = PushAsync())));
        root.Children.Add(Ui.Section("改动"));
        root.Children.Add(Ui.Id(_files, "CodeFiles", "改动文件"));
        root.Children.Add(Ui.Row(_message, Ui.Button("提交", "CodeCommit", () => _ = CommitAsync(), accent: true)));
        root.Children.Add(Ui.Section("diff"));
        root.Children.Add(new ScrollViewer { Content = _diff, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalScrollMode = ScrollMode.Enabled, VerticalScrollMode = ScrollMode.Disabled, MaxHeight = 4000 });
        root.Children.Add(Ui.Section("会话与仓库"));
        root.Children.Add(_bindings);
        Children.Add(Ui.Page(root, "CodePage"));
    }

    private string Base => "/api/worktrees/" + CoreClient.Escape(_threadKey!);

    public Task RefreshAsync() => Ui.Guard(_info, async () =>
    {
        var client = _w.Host!.Client;
        using (var list = await client.GetAsync("/api/worktrees"))
        {
            _bindings.Children.Clear();
            if (list.RootElement.Arr("bindings") is { } arr)
                foreach (var b in arr.EnumerateArray())
                    _bindings.Children.Add(Ui.Muted($"{b.Str("threadKey")} → {b.Str("worktreePath") ?? b.Str("repoPath")}{(b.Str("branch") is { } br ? "（" + br + "）" : "")}"));
        }
        var thread = _w.Feed?.Thread;
        _threadKey = thread?.Kind == "dm" && thread.RoleId != null ? $"{thread.RoleId}/{thread.Id}" : null;
        _session.Text = thread != null ? "会话：" + thread.Title : "先在左边打开一个会话。";
        _files.Children.Clear();
        _diff.Text = "";
        _branch.Text = "";
        if (_threadKey == null) return;
        try
        {
            using var status = await client.GetAsync(Base + "/status");
            RenderStatus(status.RootElement);
            using var diff = await client.GetAsync(Base + "/diff");
            var raw = diff.RootElement.Str("rawDiff") ?? "";
            _diff.Text = raw.Length > 200_000 ? raw[..200_000] + "\n…（太长，只显示前 200 000 个字符）" : raw;
        }
        catch (CoreApiException e) when (e.Status == 404)
        {
            _branch.Text = "这个会话没有绑定工作目录。";
        }
    });

    private void RenderStatus(JsonElement s)
    {
        if (s.Bool("git") != true) { _branch.Text = "工作目录不是 git 仓库。"; return; }
        var ahead = s.Num("ahead") ?? 0;
        var behind = s.Num("behind") ?? 0;
        _branch.Text = $"分支 {s.Str("branch")}" + (ahead > 0 ? $" · 领先 {ahead}" : "") + (behind > 0 ? $" · 落后 {behind}" : "") + (s.Bool("clean") == true ? " · 没有改动" : "");
        if (s.Arr("entries") is not { } entries) return;
        foreach (var e in entries.EnumerateArray())
        {
            var tag = e.Bool("untracked") == true ? "新" : e.Bool("staged") == true ? "已暂存" : "改";
            _files.Children.Add(new TextBlock { Text = $"[{tag}] {e.Str("path")}", FontFamily = Theme.Mono, FontSize = 12.5 });
        }
    }

    private Task StageAsync() => Ui.Guard(_info, async () =>
    {
        if (_threadKey == null) return;
        using var _ = await _w.Host!.Client.PostAsync(Base + "/stage", "{}");
        await RefreshAsync();
    });

    private Task CommitAsync() => Ui.Guard(_info, async () =>
    {
        if (_threadKey == null) return;
        var msg = _message.Text.Trim();
        if (msg.Length == 0) { Ui.Show(_info, "写一句提交说明。", InfoBarSeverity.Warning); return; }
        using var doc = await _w.Host!.Client.PostAsync(Base + "/commit", JsonBody.Object(("message", msg)));
        _message.Text = "";
        Ui.Show(_info, "已提交 " + (doc.RootElement.Str("sha") is { Length: >= 7 } sha ? sha[..7] : ""), InfoBarSeverity.Success);
        await RefreshAsync();
    });

    private async Task PushAsync()
    {
        if (_threadKey == null || !await Ui.Confirm(XamlRoot, "推送", "把当前分支推送到远端？", "推送")) return;
        await Ui.Guard(_info, async () =>
        {
            using var _ = await _w.Host!.Client.PostAsync(Base + "/push", JsonBody.Object(("setUpstream", true)));
            Ui.Show(_info, "已推送。", InfoBarSeverity.Success);
            await RefreshAsync();
        });
    }
}
