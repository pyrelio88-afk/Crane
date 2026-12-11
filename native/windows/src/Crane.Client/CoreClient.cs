using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.Json;

namespace Crane.Client;

/// <summary>Core 回的非 2xx。<see cref="Code"/> 是 JSON 里的 error 字段（cursor_reset、purpose_locked…），界面原样显示 Core 的文案。</summary>
public sealed class CoreApiException(int status, string? code, string message, string? body) : Exception(message)
{
    public int Status { get; } = status;
    public string? Code { get; } = code;
    public string? Body { get; } = body;
}

/// <summary>客户端连的那个 Core：地址、当前令牌，以及令牌失效时怎么恢复（<see cref="CoreHost"/> 实现）。</summary>
public interface ICoreEndpoint
{
    Uri BaseUri { get; }
    string? Token { get; }
    /// <summary>每换一次令牌加一。恢复时用来判断别的请求是不是已经恢复过了。</summary>
    int TokenGeneration { get; }
    /// <summary>令牌被拒（401 + Bearer realm="Crane Core"）后调用：重新走握手，必要时重启 Core。成功返回 true。</summary>
    Task<bool> RecoverAsync(int failedGeneration, CancellationToken ct);
}

/// <summary>
/// 只连本机 Core 的 HTTP 客户端。规则（plan 第 3 节 8 步、4.1 节）：
/// 不带 Origin、不带任何 Sec-Fetch-* 头（带了 Core 会当成浏览器，回 403）；不走系统代理；不压缩；不存 Cookie；
/// 令牌只放 Authorization 头，不进 URL、不进日志。
/// </summary>
public sealed class CoreClient : IDisposable
{
    private readonly HttpClient _http;
    private readonly ICoreEndpoint _endpoint;

    public static readonly TimeSpan DefaultTimeout = TimeSpan.FromSeconds(30);

    public CoreClient(ICoreEndpoint endpoint, HttpMessageHandler? inner = null)
    {
        _endpoint = endpoint;
        inner ??= new SocketsHttpHandler
        {
            UseProxy = false,
            UseCookies = false,
            AllowAutoRedirect = false,
            AutomaticDecompression = DecompressionMethods.None,
            ConnectTimeout = TimeSpan.FromSeconds(5),
            PooledConnectionIdleTimeout = TimeSpan.FromSeconds(30),
        };
        _http = new HttpClient(new NoBrowserHeadersHandler { InnerHandler = inner }) { Timeout = Timeout.InfiniteTimeSpan };
        _http.DefaultRequestHeaders.ExpectContinue = false;
    }

    public void Dispose() => _http.Dispose();

    /// <summary>浏览器才会带的头。原生客户端一律不发。</summary>
    public static bool IsBrowserOnlyHeader(string name) =>
        name.Equals("Origin", StringComparison.OrdinalIgnoreCase) || name.StartsWith("Sec-Fetch-", StringComparison.OrdinalIgnoreCase);

    private HttpRequestMessage Make(HttpMethod method, string path, string? body, bool auth, string accept)
    {
        var req = new HttpRequestMessage(method, new Uri(_endpoint.BaseUri, path));
        req.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue(accept));
        if (auth && _endpoint.Token is { } token) req.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        if (body != null) req.Content = new StringContent(body, Encoding.UTF8, "application/json");
        return req;
    }

    internal static bool IsCraneAuthChallenge(HttpResponseMessage res) =>
        res.StatusCode == HttpStatusCode.Unauthorized &&
        res.Headers.WwwAuthenticate.Any(h => h.Scheme.Equals("Bearer", StringComparison.OrdinalIgnoreCase) && (h.Parameter ?? "").Contains("Crane Core", StringComparison.Ordinal));

    /// <summary>发请求；令牌被拒时让 endpoint 恢复一次再重发。</summary>
    public async Task<HttpResponseMessage> SendAsync(HttpMethod method, string path, string? body, bool auth = true, bool stream = false, CancellationToken ct = default)
    {
        for (var attempt = 0; ; attempt++)
        {
            var generation = _endpoint.TokenGeneration;
            using var req = Make(method, path, body, auth, stream ? "text/event-stream" : "application/json");
            var sw = Stopwatch.StartNew();
            HttpResponseMessage res;
            if (stream)
            {
                res = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
            }
            else
            {
                using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
                timeout.CancelAfter(DefaultTimeout);
                res = await _http.SendAsync(req, HttpCompletionOption.ResponseContentRead, timeout.Token).ConfigureAwait(false);
            }
            if (sw.ElapsedMilliseconds > 3000 && !stream)
                AppLog.Write($"slow core request {method} {RouteOf(path)} took {sw.ElapsedMilliseconds} ms ({(int)res.StatusCode})");
            if (auth && attempt == 0 && IsCraneAuthChallenge(res))
            {
                res.Dispose();
                AppLog.Write($"desktop token rejected on {method} {RouteOf(path)}; recovering");
                if (await _endpoint.RecoverAsync(generation, ct).ConfigureAwait(false)) continue;
                throw new CoreApiException(401, "unauthorized", "Crane Core 不再接受这个 App 的令牌，重新握手也没有成功。", null);
            }
            return res;
        }
    }

    /// <summary>只留方法和路由，不留查询串（日志用）。</summary>
    public static string RouteOf(string path)
    {
        var q = path.IndexOfAny(['?', '#']);
        return q < 0 ? path : path[..q];
    }

    private static async Task<CoreApiException> ErrorFrom(HttpResponseMessage res, CancellationToken ct)
    {
        var text = await res.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        string? code = null;
        string message = $"Crane Core HTTP {(int)res.StatusCode}";
        try
        {
            using var doc = JsonDocument.Parse(text);
            code = doc.RootElement.Str("error") ?? doc.RootElement.Str("code");
            message = doc.RootElement.Str("message") ?? code ?? message;
        }
        catch (JsonException) { }
        return new CoreApiException((int)res.StatusCode, code, message, text);
    }

    public async Task<JsonDocument> JsonAsync(HttpMethod method, string path, string? body = null, bool auth = true, CancellationToken ct = default)
    {
        using var res = await SendAsync(method, path, body, auth, stream: false, ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw await ErrorFrom(res, ct).ConfigureAwait(false);
        var bytes = await res.Content.ReadAsByteArrayAsync(ct).ConfigureAwait(false);
        return bytes.Length == 0 ? JsonDocument.Parse("null") : JsonDocument.Parse(bytes);
    }

    public Task<JsonDocument> GetAsync(string path, CancellationToken ct = default) => JsonAsync(HttpMethod.Get, path, null, true, ct);
    public Task<JsonDocument> PostAsync(string path, string body, CancellationToken ct = default) => JsonAsync(HttpMethod.Post, path, body, true, ct);
    public Task<JsonDocument> PatchAsync(string path, string body, CancellationToken ct = default) => JsonAsync(HttpMethod.Patch, path, body, true, ct);
    public Task<JsonDocument> PutAsync(string path, string body, CancellationToken ct = default) => JsonAsync(HttpMethod.Put, path, body, true, ct);
    public Task<JsonDocument> DeleteAsync(string path, CancellationToken ct = default) => JsonAsync(HttpMethod.Delete, path, null, true, ct);

    /// <summary>SSE（GET 的事件流，或 POST …/messages 返回的本轮流）。非 2xx 抛 <see cref="CoreApiException"/>；流断开时正常结束。</summary>
    public async IAsyncEnumerable<SseFrame> StreamAsync(HttpMethod method, string path, string? body = null, [EnumeratorCancellation] CancellationToken ct = default)
    {
        using var res = await SendAsync(method, path, body, auth: true, stream: true, ct).ConfigureAwait(false);
        if (!res.IsSuccessStatusCode) throw await ErrorFrom(res, ct).ConfigureAwait(false);
        await using var stream = await res.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        await foreach (var frame in SseParser.ReadAsync(stream, ct).ConfigureAwait(false)) yield return frame;
    }

    public static string Escape(string s) => Uri.EscapeDataString(s);
}

/// <summary>最后一道保险：不管上层怎么写，发出去的请求里没有 Origin 和 Sec-Fetch-*。</summary>
public sealed class NoBrowserHeadersHandler : DelegatingHandler
{
    protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        foreach (var name in request.Headers.Select(h => h.Key).Where(CoreClient.IsBrowserOnlyHeader).ToList()) request.Headers.Remove(name);
        return base.SendAsync(request, cancellationToken);
    }
}
