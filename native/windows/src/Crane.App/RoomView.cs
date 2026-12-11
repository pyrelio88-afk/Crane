using System.Text.Json;
using Crane.Client;
using Crane.Client.Timeline;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Crane.App;

/// <summary>
/// 群聊房间：条目列表（ListView 自带虚拟化；群聊条目数远少于长会话）+ 输入区（发言、停止）。
/// 成员栏显示房间成员；新建群聊选成员（/api/roles 里的角色）。
/// </summary>
internal sealed partial class RoomView : Grid
{
    private readonly MainWindow _w;
    private readonly InfoBar _info = Ui.Info("RoomInfo");
    private readonly TextBlock _title = Ui.Id(new TextBlock { FontSize = 16, FontWeight = FontWeights.SemiBold }, "RoomTitle");
    private readonly TextBlock _members = Ui.Muted("");
    private readonly ListView _entries = Ui.Id(new ListView { SelectionMode = ListViewSelectionMode.None, IsItemClickEnabled = false }, "RoomEntries", "群聊消息");
    private readonly TextBox _box = Ui.Id(new TextBox { PlaceholderText = "在群里说点什么", AcceptsReturn = false, MinHeight = 40 }, "RoomComposer", "群聊输入");
    private readonly Button _stop;
    private RoomFeed? _feed;
    private int _shown;

    public RoomView(MainWindow w)
    {
        _w = w;
        Padding = new Thickness(24, 14, 24, 14);
        RowSpacing = 6;
        RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        var head = new StackPanel();
        head.Children.Add(_title);
        head.Children.Add(_members);
        Children.Add(head);
        SetRow(_info, 1);
        Children.Add(_info);
        SetRow(_entries, 2);
        Children.Add(_entries);
        _stop = Ui.Button("停止", "RoomStop", () => { if (_feed != null) _ = Ui.Guard(_info, _feed.CancelAsync); });
        _stop.Visibility = Visibility.Collapsed;
        var bottom = new Grid { ColumnSpacing = 8 };
        bottom.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        bottom.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        bottom.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        bottom.Children.Add(_box);
        var send = Ui.Button("发送", "RoomSend", () => _ = SendAsync(), accent: true);
        SetColumn(send, 1);
        SetColumn(_stop, 2);
        bottom.Children.Add(send);
        bottom.Children.Add(_stop);
        SetRow(bottom, 3);
        Children.Add(bottom);
        _box.KeyDown += (sender, e) => { if (e.Key == Windows.System.VirtualKey.Enter) { e.Handled = true; _ = SendAsync(); } };
    }

    public async Task OpenAsync(ThreadInfo thread)
    {
        _feed?.Dispose();
        _entries.Items.Clear();
        _shown = 0;
        _title.Text = thread.Title;
        _members.Text = "";
        _info.IsOpen = false;
        var feed = new RoomFeed(_w.Host!.Client, thread.Id, _w.Post);
        _feed = feed;
        feed.Changed += () => { if (_feed == feed) Render(); };
        await Ui.Guard(_info, async () =>
        {
            using var room = await _w.Host!.Client.GetAsync("/api/rooms/" + CoreClient.Escape(thread.Id));
            if (room.RootElement.Arr("members") is { } m)
                _members.Text = "成员：" + string.Join("、", m.EnumerateArray().Select(x => x.ValueKind == JsonValueKind.String ? x.GetString() : x.Str("name") ?? x.Str("id")).Where(x => x != null));
            await feed.LoadAsync();
            feed.StartLive();
        });
    }

    private void Render()
    {
        if (_feed == null) return;
        var all = _feed.Entries.ToList();
        // 只追加新条目（按 id 有序；已有的不重建）
        for (var i = _shown; i < all.Count; i++) _entries.Items.Add(Item(all[i]));
        if (all.Count < _shown) { _entries.Items.Clear(); foreach (var e in all) _entries.Items.Add(Item(e)); }
        _shown = all.Count;
        _stop.Visibility = _feed.Running ? Visibility.Visible : Visibility.Collapsed;
        if (_entries.Items.Count > 0) _entries.ScrollIntoView(_entries.Items[^1]);
    }

    private static UIElement Item(RoomEntry e)
    {
        var mine = e.From == "user";
        var panel = new StackPanel { Spacing = 2, Padding = new Thickness(0, 6, 0, 6), HorizontalAlignment = mine ? HorizontalAlignment.Right : HorizontalAlignment.Left, MaxWidth = 760 };
        panel.Children.Add(Ui.Muted(mine ? "我" : e.From));
        var text = Ui.Body(e.Text);
        if (e.Status is "error") text.Foreground = Theme.Critical;
        panel.Children.Add(text);
        return panel;
    }

    private Task SendAsync() => Ui.Guard(_info, async () =>
    {
        var text = _box.Text.Trim();
        if (text.Length == 0 || _feed == null) return;
        _box.Text = "";
        await _feed.SendAsync(text);
    });

    public void Close()
    {
        _feed?.Dispose();
        _feed = null;
    }

    /// <summary>新建群聊：选成员（/api/roles 的角色），可起名。返回新房间 id。</summary>
    public static async Task<string?> CreateAsync(MainWindow w, XamlRoot root)
    {
        using var roles = await w.Host!.Client.GetAsync("/api/roles");
        var panel = new StackPanel { Spacing = 6, MinWidth = 340 };
        var title = Ui.Id(new TextBox { Header = "名称（可不填）" }, "RoomNewTitle", "名称");
        panel.Children.Add(title);
        panel.Children.Add(new TextBlock { Text = "成员" });
        var boxes = new List<(CheckBox Box, string Id)>();
        if (roles.RootElement.ValueKind == JsonValueKind.Array)
            foreach (var r in roles.RootElement.EnumerateArray())
            {
                var id = r.Str("id");
                if (id == null) continue;
                var cb = Ui.Id(new CheckBox { Content = r.Str("name") ?? id }, "member:" + id, r.Str("name") ?? id);
                boxes.Add((cb, id));
                panel.Children.Add(cb);
            }
        var dialog = new ContentDialog { Title = "新建群聊", Content = new ScrollViewer { Content = panel, MaxHeight = 420 }, PrimaryButtonText = "创建", CloseButtonText = "取消", XamlRoot = root };
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return null;
        var members = boxes.Where(b => b.Box.IsChecked == true).Select(b => b.Id).ToList();
        // 与 Core rooms.create 一致：普通群聊至少 2 个角色；不足时直接告诉用户，避免静默 400 后界面停在原页。
        if (members.Count < 2)
            throw new CoreApiException(400, null, "新建群聊至少选择两个角色", null);
        var fields = new List<(string, object?)> { ("members", members) };
        if (title.Text.Trim().Length > 0) fields.Add(("title", title.Text.Trim()));
        using var created = await w.Host!.Client.PostAsync("/api/rooms", JsonBody.Object([.. fields]));
        return created.RootElement.Str("id");
    }
}
