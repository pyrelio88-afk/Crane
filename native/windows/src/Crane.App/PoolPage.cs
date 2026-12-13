using Crane.Client;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Crane.App;

/// <summary>
/// 号池（API 渠道）。新建时用途二选一：给 Code 用 / 给 Bot 用，默认都不选，不选不能提交；创建后只读显示带锁，
/// 页面上没有任何能改用途的控件（要换边只能删除后重新添加，Core 对改用途也回 409 purpose_locked）。Key 只进不出。
/// </summary>
internal sealed partial class PoolPage : Grid
{
    private readonly MainWindow _w;
    private readonly StackPanel _list = new() { Spacing = 10 };
    private readonly InfoBar _info = Ui.Info("PoolInfo");
    private readonly TextBox _name = Ui.Id(new TextBox { Header = "名称", PlaceholderText = "例如：公司账号", MinWidth = 320 }, "PoolName", "名称");
    private readonly TextBox _baseUrl = Ui.Id(new TextBox { Header = "Base URL", PlaceholderText = "https://…/v1", MinWidth = 320 }, "PoolBaseUrl", "Base URL");
    private readonly PasswordBox _key = Ui.Id(new PasswordBox { Header = "Key", MinWidth = 320 }, "PoolKey", "Key");
    private readonly TextBox _model = Ui.Id(new TextBox { Header = "默认模型（可不填）", MinWidth = 320 }, "PoolModel", "默认模型");
    private readonly RadioButton _forCode = Ui.Id(new RadioButton { Content = "给 Code 用", GroupName = "pool-purpose" }, "PurposeCode", "给 Code 用");
    private readonly RadioButton _forBot = Ui.Id(new RadioButton { Content = "给 Bot 用", GroupName = "pool-purpose" }, "PurposeBot", "给 Bot 用");
    private readonly Button _add;

    public PoolPage(MainWindow w)
    {
        _w = w;
        _add = Ui.Button("添加渠道", "PoolAdd", () => _ = AddAsync(), accent: true);
        _add.IsEnabled = false;
        var form = new StackPanel { Spacing = 8 };
        form.Children.Add(_name);
        form.Children.Add(_baseUrl);
        form.Children.Add(_key);
        form.Children.Add(_model);
        var purposeLabel = new TextBlock { Text = "用途（创建后不能修改）", Margin = new Thickness(0, 6, 0, 0) };
        form.Children.Add(purposeLabel);
        form.Children.Add(Ui.Row(_forCode, _forBot));
        form.Children.Add(_add);
        _name.TextChanged += (_, _) => UpdateAdd();
        _forCode.Checked += (_, _) => UpdateAdd();
        _forBot.Checked += (_, _) => UpdateAdd();

        var root = new StackPanel { Spacing = 4 };
        root.Children.Add(Ui.Title("号池"));
        root.Children.Add(_info);
        root.Children.Add(_list);
        root.Children.Add(Ui.Section("添加渠道"));
        root.Children.Add(form);
        Children.Add(Ui.Page(root, "PoolPage"));
    }

    /// <summary>选了的用途；都没选是 null（不替用户选）。</summary>
    private string? Purpose => _forCode.IsChecked == true ? PoolPurpose.Code : _forBot.IsChecked == true ? PoolPurpose.Bot : null;

    private void UpdateAdd() => _add.IsEnabled = Purpose != null && _name.Text.Trim().Length > 0;

    public Task RefreshAsync() => Ui.Guard(_info, async () =>
    {
        using var doc = await _w.Host!.Client.GetAsync("/api/pool");
        Render(PoolChannel.ParseList(doc.RootElement));
    });

    private void Render(IReadOnlyList<PoolChannel> channels)
    {
        _list.Children.Clear();
        if (channels.Count == 0) return;
        foreach (var c in channels)
        {
            var card = new StackPanel { Spacing = 3 };
            card.Children.Add(new TextBlock { Text = c.Name, FontSize = 15, FontWeight = FontWeights.SemiBold });
            // 用途只读：锁标记 + 文字，没有可改的控件
            var purpose = Ui.Id(new TextBlock { Text = PoolPurpose.Label(c.Purpose), FontSize = 12.5 }, "purpose:" + c.Id, "用途：" + PoolPurpose.Label(c.Purpose) + "（已锁定）");
            card.Children.Add(CraneGlyph.Beside(purpose, Glyph.Lock));
            if (c.PurposeNote is "migrated" or "migrated-conflict" or "migrated-bot-profile") card.Children.Add(Ui.Muted("用途由旧数据迁移补上"));
            card.Children.Add(Ui.Muted($"Key {c.Keys} 个，可用 {c.LiveKeys} 个" + (string.IsNullOrEmpty(c.BaseUrl) ? "" : " · " + c.BaseUrl)));
            var id = c.Id;
            var name = c.Name;
            card.Children.Add(Ui.Row(
                Ui.Button("测试连接", "test:" + id, () => _ = TestAsync(id)),
                Ui.Button("加 Key", "addkey:" + id, () => _ = AddKeyAsync(id)),
                Ui.Button("删除", "delete:" + id, () => _ = DeleteAsync(id, name))));
            _list.Children.Add(Ui.Id(new Border { Child = card, Padding = new Thickness(14, 10, 14, 12), CornerRadius = new CornerRadius(8), Background = Theme.Card, BorderBrush = Theme.Divider, BorderThickness = new Thickness(1) }, "channel:" + id, c.Name));
        }
    }

    private Task AddAsync() => Ui.Guard(_info, async () =>
    {
        var body = PoolPurpose.CreateBody(_name.Text, Purpose, _baseUrl.Text, _key.Password, defaultModel: _model.Text);
        using var _ = await _w.Host!.Client.PostAsync("/api/pool", body);
        _name.Text = "";
        _baseUrl.Text = "";
        _key.Password = "";
        _model.Text = "";
        _forCode.IsChecked = false;
        _forBot.IsChecked = false;
        UpdateAdd();
        Ui.Show(_info, "已添加。", InfoBarSeverity.Success);
        await RefreshAsync();
        _w.OnPoolChanged();
    });

    private Task TestAsync(string id) => Ui.Guard(_info, async () =>
    {
        using var doc = await _w.Host!.Client.PostAsync($"/api/pool/{CoreClient.Escape(id)}/test", JsonBody.Object(("all", true)));
        var ok = doc.RootElement.Bool("ok");
        Ui.Show(_info, ok == false ? "测试没有通过：" + (doc.RootElement.Str("error") ?? doc.RootElement.Str("message") ?? "") : "测试完成。", ok == false ? InfoBarSeverity.Warning : InfoBarSeverity.Success);
        await RefreshAsync();
    });

    private async Task AddKeyAsync(string id)
    {
        var box = Ui.Id(new PasswordBox { Header = "Key" }, "NewKey", "Key");
        var dialog = new ContentDialog { Title = "加 Key", Content = box, PrimaryButtonText = "添加", CloseButtonText = "取消", XamlRoot = XamlRoot };
        if (await dialog.ShowAsync() != ContentDialogResult.Primary || box.Password.Trim().Length == 0) return;
        await Ui.Guard(_info, async () =>
        {
            using var _ = await _w.Host!.Client.PostAsync($"/api/pool/{CoreClient.Escape(id)}/keys", JsonBody.Object(("key", box.Password.Trim())));
            await RefreshAsync();
        });
    }

    private async Task DeleteAsync(string id, string name)
    {
        if (!await Ui.Confirm(XamlRoot, "删除渠道", $"删除「{name}」和它的 Key？", "删除")) return;
        await Ui.Guard(_info, async () =>
        {
            using var _ = await _w.Host!.Client.DeleteAsync($"/api/pool/{CoreClient.Escape(id)}");
            await RefreshAsync();
            _w.OnPoolChanged();
        });
    }
}
