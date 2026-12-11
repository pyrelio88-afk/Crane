using System.Text.Json;
using Crane.Client;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace Crane.App;

/// <summary>
/// 设置：外观（主题、字号）与服务器名走 /api/settings（revision 乐观锁，别处先改了就重新读、提示再改一次）；
/// 手机连接开关是壳层偏好，读写与 Tauri 版同一份 desktop-preferences.json；设备列表、出配对码、吊销。
/// </summary>
internal sealed partial class SettingsPage : Grid
{
    private readonly MainWindow _w;
    private readonly InfoBar _info = Ui.Info("SettingsInfo");
    private readonly RadioButtons _theme = Ui.Id(new RadioButtons { Header = "主题", MaxColumns = 3 }, "SettingsTheme", "主题");
    private readonly NumberBox _fontSize = Ui.Id(new NumberBox { Header = "字号", Minimum = 12, Maximum = 20, SmallChange = 1, SpinButtonPlacementMode = NumberBoxSpinButtonPlacementMode.Inline, Width = 160, HorizontalAlignment = HorizontalAlignment.Left }, "SettingsFontSize", "字号");
    private readonly TextBox _serverName = Ui.Id(new TextBox { Header = "服务器名", MaxLength = 60, MinWidth = 320, HorizontalAlignment = HorizontalAlignment.Left }, "SettingsServerName", "服务器名");
    private readonly ToggleSwitch _phone = Ui.Id(new ToggleSwitch { Header = "手机连接", OnContent = "开", OffContent = "关" }, "SettingsPhoneAccess", "手机连接");
    private readonly StackPanel _devices = new() { Spacing = 6 };
    private readonly TextBlock _pairCode = Ui.Id(new TextBlock { FontSize = 22, IsTextSelectionEnabled = true }, "PairCode", "配对码");
    private readonly TextBlock _connection = Ui.Muted("");
    private CoreSettings? _current;
    private bool _loading;

    private static readonly string[] Themes = ["system", "light", "dark"];
    private static readonly string[] ThemeLabels = ["跟随系统", "浅色", "深色"];

    public SettingsPage(MainWindow w)
    {
        _w = w;
        foreach (var label in ThemeLabels) _theme.Items.Add(label);
        _theme.SelectionChanged += (_, _) => { if (!_loading && _theme.SelectedIndex >= 0) _ = SaveAsync(("theme", Themes[_theme.SelectedIndex])); };
        _fontSize.ValueChanged += (sender, e) => { if (!_loading && !double.IsNaN(e.NewValue)) _ = SaveAsync(("fontSize", (int)Math.Round(e.NewValue))); };
        _phone.Toggled += (_, _) => { if (!_loading) _ = _w.SetPhoneAccessAsync(_phone.IsOn); };

        var root = new StackPanel { Spacing = 8 };
        root.Children.Add(Ui.Title("设置"));
        root.Children.Add(_info);
        root.Children.Add(Ui.Section("外观"));
        root.Children.Add(_theme);
        root.Children.Add(_fontSize);
        root.Children.Add(Ui.Section("这台电脑"));
        root.Children.Add(Ui.Row(_serverName, new Border { VerticalAlignment = VerticalAlignment.Bottom, Child = Ui.Button("保存", "SettingsSaveName", () => _ = SaveAsync(("serverName", _serverName.Text))) }));
        root.Children.Add(_phone);
        root.Children.Add(_connection);
        root.Children.Add(Ui.Section("设备"));
        root.Children.Add(_devices);
        root.Children.Add(Ui.Row(Ui.Button("出配对码", "PairNew", () => _ = PairAsync()), _pairCode));
        Children.Add(Ui.Page(root, "SettingsPage"));
    }

    public Task RefreshAsync() => Ui.Guard(_info, async () =>
    {
        var client = _w.Host!.Client;
        using var s = await client.GetAsync("/api/settings");
        Apply(CoreSettings.Parse(s.RootElement));
        using var c = await client.GetAsync("/api/connection");
        var addresses = c.RootElement.Arr("addresses") is { } a ? string.Join("  ", a.EnumerateArray().Select(x => x.GetString())) : "";
        _connection.Text = (c.RootElement.Bool("lan") == true ? "局域网可连：" : "只在本机：") + addresses;
        using var d = await client.GetAsync("/api/devices");
        RenderDevices(d.RootElement);
    });

    private void Apply(CoreSettings s)
    {
        _loading = true;
        _current = s;
        _theme.SelectedIndex = Math.Max(0, Array.IndexOf(Themes, s.Theme));
        _fontSize.Value = s.FontSize;
        _serverName.Text = s.ServerName;
        _phone.IsOn = _w.Prefs.PhoneAccess;
        _loading = false;
        _w.ApplyAppearance(s);
    }

    private Task SaveAsync(params (string Key, object? Value)[] values) => Ui.Guard(_info, async () =>
    {
        if (_current == null) return;
        try
        {
            using var doc = await _w.Host!.Client.PatchAsync("/api/settings", CoreSettings.PatchBody(_current.Revision, values));
            Apply(CoreSettings.Parse(doc.RootElement));
        }
        catch (CoreApiException e) when (e.Status == 409)
        {
            // 别处（网页版、手机、Tauri 版）先改了：按 Core 现在的值重新显示，请用户再改一次
            await RefreshAsync();
            Ui.Show(_info, "设置刚在别处改过，已显示最新的值，请再改一次。", InfoBarSeverity.Warning);
        }
    });

    private void RenderDevices(JsonElement list)
    {
        _devices.Children.Clear();
        if (list.ValueKind != JsonValueKind.Array) return;
        foreach (var d in list.EnumerateArray())
        {
            var id = d.Str("id");
            if (id == null) continue;
            var name = d.Str("name") ?? id;
            var current = d.Bool("current") == true;
            var row = Ui.Row(new TextBlock { Text = name + (current ? "（这台）" : "") + (d.Bool("desktop") == true ? " · 桌面" : ""), VerticalAlignment = VerticalAlignment.Center, MinWidth = 260 });
            if (!current) row.Children.Add(Ui.Button("吊销", "revoke:" + id, () => _ = RevokeAsync(id, name)));
            _devices.Children.Add(row);
        }
    }

    private Task PairAsync() => Ui.Guard(_info, async () =>
    {
        using var doc = await _w.Host!.Client.PostAsync("/api/devices/pair", "{}");
        _pairCode.Text = doc.RootElement.Str("code") ?? "";
        var check = doc.RootElement.Str("check");
        if (!_w.Prefs.PhoneAccess) Ui.Show(_info, "手机连接是关着的：手机要连这台电脑，先打开手机连接。", InfoBarSeverity.Informational);
        else if (check != null) Ui.Show(_info, "校验码 " + check, InfoBarSeverity.Informational);
    });

    private async Task RevokeAsync(string id, string name)
    {
        if (!await Ui.Confirm(XamlRoot, "吊销设备", $"吊销「{name}」？它会立刻断开。", "吊销")) return;
        await Ui.Guard(_info, async () =>
        {
            using var _ = await _w.Host!.Client.DeleteAsync("/api/devices/" + CoreClient.Escape(id));
            await RefreshAsync();
        });
    }

    public void PhoneChanged(bool on)
    {
        _loading = true;
        _phone.IsOn = on;
        _loading = false;
    }
}
