using System.Text.Json;

namespace Crane.Client;

/// <summary>号池渠道的用途：新建时必须二选一（没有默认），创建后锁定（plan 第 5 节；Core 对改 purpose 的 PATCH 回 409 purpose_locked）。</summary>
public static class PoolPurpose
{
    public const string Code = "code";
    public const string Bot = "bot";

    public static string Label(string? purpose) => purpose switch { Bot => "给 Bot 用", _ => "给 Code 用" };

    /// <summary>新建渠道的请求体。purpose 没选（null）或不是 code / bot 时拒绝，不替用户选。</summary>
    public static string CreateBody(string name, string? purpose, string? baseUrl, string? key, string? preset = null, string? defaultModel = null)
    {
        if (purpose is not (Code or Bot)) throw new ArgumentException("请先选择用途：给 Code 用或给 Bot 用", nameof(purpose));
        if (string.IsNullOrWhiteSpace(name)) throw new ArgumentException("请填写名称", nameof(name));
        var fields = new List<(string, object?)> { ("name", name.Trim()), ("purpose", purpose) };
        if (!string.IsNullOrWhiteSpace(baseUrl)) fields.Add(("baseUrl", baseUrl.Trim()));
        if (!string.IsNullOrWhiteSpace(key)) fields.Add(("key", key.Trim()));
        if (!string.IsNullOrWhiteSpace(preset)) fields.Add(("preset", preset));
        if (!string.IsNullOrWhiteSpace(defaultModel)) fields.Add(("defaultModel", defaultModel.Trim()));
        return JsonBody.Object([.. fields]);
    }

    /// <summary>改渠道的字段里不许有用途（本地先拒绝，Core 也会拒绝）。</summary>
    public static bool TouchesPurpose(IEnumerable<string> keys) => keys.Any(k => k is "purpose" or "purposeSince" or "purposeNote");
}

/// <summary>号池里的一个渠道（只读视图；Key 永不出 Core，视图里只有名称、状态、用量）。</summary>
public sealed record PoolChannel(string Id, string Name, string Purpose, string? PurposeNote, string? BaseUrl, int Keys, int LiveKeys, bool Enabled)
{
    public static IReadOnlyList<PoolChannel> ParseList(JsonElement root)
    {
        var list = new List<PoolChannel>();
        if (root.Arr("providers") is not { } arr) return list;
        foreach (var p in arr.EnumerateArray())
        {
            var id = p.Str("id");
            if (id == null) continue;
            var keys = 0;
            var live = 0;
            if (p.Arr("keys") is { } ks)
                foreach (var k in ks.EnumerateArray())
                {
                    keys++;
                    var state = k.Obj("live") is { } l ? l.Str("state") : null;
                    if (state is null or "ok") live++;
                }
            list.Add(new PoolChannel(id, p.Str("name") ?? id, p.Str("purpose") ?? PoolPurpose.Code, p.Str("purposeNote"), p.Str("baseUrl"), keys, live, p.Bool("enabled") ?? true));
        }
        return list;
    }
}

/// <summary>设置（/api/settings）：revision 乐观锁，PATCH 只带 revision 与 values；过期时 Core 回错误并带 current。</summary>
public sealed record CoreSettings(long Revision, string Theme, string Language, string Font, double FontSize, string ServerName)
{
    public static CoreSettings Parse(JsonElement root)
    {
        var v = root.Obj("values") ?? default;
        double size = 14;
        if (v.ValueKind == JsonValueKind.Object && v.TryGetProperty("fontSize", out var fs))
        {
            if (fs.ValueKind == JsonValueKind.Number) size = fs.GetDouble();
            else if (fs.ValueKind == JsonValueKind.String && double.TryParse(fs.GetString(), System.Globalization.CultureInfo.InvariantCulture, out var d)) size = d;
        }
        return new CoreSettings(root.Num("revision") ?? 0, v.Str("theme") ?? "system", v.Str("language") ?? "zh", v.Str("font") ?? "", size, v.Str("serverName") ?? "");
    }

    public static string PatchBody(long revision, params (string Key, object? Value)[] values)
    {
        var allowed = new HashSet<string> { "theme", "language", "font", "fontSize", "serverName" };
        foreach (var (k, _) in values) if (!allowed.Contains(k)) throw new ArgumentException($"settings key {k} is not editable");
        return JsonBody.Object(("revision", revision), ("values", new JsonBody.RawJson(JsonBody.Object(values))));
    }
}

/// <summary>首次引导三步（与网页版 first-run.ts 同一规则：完成与否看 Core 的真实数据；是否显示记在本机）。</summary>
public static class FirstRun
{
    public enum State { Active, Done, Skipped }

    public sealed record Facts(int Providers, int Bots, IReadOnlyList<ThreadFact> Threads);
    public sealed record ThreadFact(string Kind, bool Answered, string? TurnStatus);
    public sealed record Step(string Id, string Title, bool Done);

    public static IReadOnlyList<Step> Steps(Facts f) =>
    [
        new("account", "接入账号或 Key", f.Providers > 0),
        new("create", "建一个 Bot 或会话", f.Bots > 0 || f.Threads.Count > 0),
        new("message", "发出第一条消息", f.Threads.Any(t => t.Kind == "room" ? t.Answered : t.TurnStatus == "done")),
    ];

    /// <summary>第一次检查：已有账号的不是新安装，直接记为完成；否则开始引导。</summary>
    public static State Initial(Facts f) => f.Providers > 0 ? State.Done : State.Active;

    public static State? Read(string file)
    {
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(file));
            return doc.RootElement.Str("firstRun") switch { "active" => State.Active, "done" => State.Done, "skipped" => State.Skipped, _ => null };
        }
        catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { return null; }
    }

    public static void Write(string file, State state)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        var tmp = file + ".tmp-" + Environment.ProcessId;
        File.WriteAllText(tmp, JsonBody.Object(("firstRun", state.ToString().ToLowerInvariant())));
        File.Move(tmp, file, overwrite: true);
    }

    public static Facts FromCore(JsonElement pool, JsonElement bots, JsonElement threads)
    {
        var providers = pool.Arr("providers") is { } p ? p.GetArrayLength() : 0;
        var botCount = bots.Arr("bots") is { } b ? b.GetArrayLength() : bots.ValueKind == JsonValueKind.Array ? bots.GetArrayLength() : 0;
        var list = new List<ThreadFact>();
        if (threads.ValueKind == JsonValueKind.Array)
            foreach (var t in threads.EnumerateArray()) list.Add(new ThreadFact(t.Str("kind") ?? "dm", t.Bool("answered") ?? false, t.Str("turnStatus")));
        return new Facts(providers, botCount, list);
    }
}

/// <summary>
/// 网页 Bot 的专用代理（POST /api/bots/:id/desktop-proxy 的 proxy 对象），交给这个 Bot 自己的 WebView2 环境，不做本机中转。
/// 与 Tauri 版 proxy.rs 一致：--proxy-server + --proxy-bypass-list=&lt;-loopback&gt;、WebRTC 只走代理 TCP；带用户名的 SOCKS5 拒绝（Chromium 不支持 SOCKS5 认证）。
/// </summary>
public sealed record BotProxy(string Scheme, string Host, int Port, string? Username, string? Password)
{
    public const string SetupFailure = "无法为这个 Bot 应用专用代理，已停止加载（不会改用系统代理或本机网络）。";
    public const string SocksAuthRefused = "此 Bot 的专用代理是带用户名密码的 SOCKS5。Windows 的系统 WebView（WebView2，基于 Chromium）不支持 SOCKS5 代理认证，已停止加载（不会改用系统代理或本机网络）。请改用带认证的 HTTP / HTTPS 代理，或不带认证的 SOCKS5。";

    public bool HasAuth => Username != null;

    public static BotProxy Parse(JsonElement root)
    {
        var p = root.Obj("proxy") ?? throw new FormatException("no proxy");
        var scheme = p.Str("scheme");
        if (scheme is not ("http" or "https" or "socks5")) throw new FormatException("unsupported proxy scheme");
        var host = (p.Str("host") ?? "").ToLowerInvariant();
        if (host.Length == 0 || host.Length > 253 || !host.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '-' or '_' or ':')) throw new FormatException("invalid proxy host");
        var port = p.Num("port") ?? 0;
        if (port is < 1 or > 65535) throw new FormatException("invalid proxy port");
        static string? Text(JsonElement e, string k) => e.Str(k) is { Length: > 0 and <= 255 } s && !s.Contains('\0') ? s : null;
        return new BotProxy(scheme, host, (int)port, Text(p, "username"), Text(p, "password"));
    }

    /// <summary>代理本身的地址（scheme://host:port，IPv6 加方括号）。</summary>
    public string Endpoint => $"{Scheme}://{(Host.Contains(':') ? "[" + Host + "]" : Host)}:{Port}";

    /// <summary>WebView2 环境的附加参数。带认证的 SOCKS5 返回 null（拒绝）。</summary>
    public string? BrowserArguments()
    {
        if (Scheme == "socks5" && HasAuth) return null;
        return $"--proxy-server={Endpoint} --proxy-bypass-list=<-loopback> --force-webrtc-ip-handling-policy=disable_non_proxied_udp";
    }

    /// <summary>认证请求是不是来自这个代理（只对代理本身回答用户名密码，不对网站回答）。</summary>
    public bool IsChallengeFromProxy(string? challengeUri)
    {
        if (string.IsNullOrEmpty(challengeUri) || !Uri.TryCreate(challengeUri, UriKind.Absolute, out var u)) return false;
        var host = u.Host.Trim('[', ']').ToLowerInvariant();
        return host == Host && (u.IsDefaultPort ? DefaultPort(u.Scheme) : u.Port) == Port;
    }

    private static int DefaultPort(string scheme) => scheme switch { "http" => 80, "https" => 443, _ => -1 };
}

/// <summary>Bot 的 WebView2 隔离：每个分区一个独立的用户数据目录（= 独立的 CoreWebView2Environment）。</summary>
public static class BotPartition
{
    /// <summary>分区名 → 目录名（只留安全字符，再加一段哈希，避免不同分区落到同一目录）。</summary>
    public static string DirectoryName(string partition, bool proxied)
    {
        var safe = new string(partition.Select(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' ? c : '_').ToArray());
        if (safe.Length > 60) safe = safe[..60];
        var hash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(partition + (proxied ? "|proxy" : ""))))[..12].ToLowerInvariant();
        return $"{safe}-{hash}";
    }

    /// <summary>Core 给的分区必须是这个 Bot 的（persist:crane-bot-&lt;id&gt;）或它绑定账号的（与 Tauri bots.rs 同一规则）。</summary>
    public static bool Allowed(string botId, string partition, string? accountId)
    {
        if (partition == $"persist:crane-bot-{botId}")
        {
            var firstOk = botId.Length > 0 && char.IsAsciiLetterOrDigit(botId[0]);
            var restOk = botId.Length <= 128 && botId.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '.' or '-');
            return firstOk && restOk && !botId.StartsWith("account-", StringComparison.OrdinalIgnoreCase);
        }
        return accountId != null && AccountAllowed(accountId, partition);
    }

    public static bool AccountAllowed(string accountId, string partition)
    {
        if (accountId.Length == 0 || accountId.Length > 256) return false;
        static bool Safe(string id) => id.Length <= 128 && id.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-');
        var canonical = Safe(accountId)
            ? $"persist:crane-bot-account-{accountId}"
            : $"persist:crane-bot-account-.{Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(accountId))).ToLowerInvariant()}";
        var legacy = new string(accountId.Select(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-' ? c : '_').ToArray());
        return partition == canonical || partition == $"persist:crane-bot-account-{legacy}";
    }
}
