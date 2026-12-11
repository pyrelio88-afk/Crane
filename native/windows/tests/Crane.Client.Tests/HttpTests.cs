using System.Net;
using System.Net.Sockets;
using System.Text;
using Crane.Client;
using Xunit;

/// <summary>一个最小的 HTTP 服务器：记下收到的原始请求头，按脚本回应。用来验证线上真正发出去的字节。</summary>
internal sealed class RawServer : IDisposable
{
    private readonly TcpListener _listener = new(IPAddress.Loopback, 0);
    private readonly Func<string, string> _respond;
    public List<string> Requests { get; } = [];
    public int Port => ((IPEndPoint)_listener.LocalEndpoint).Port;

    public RawServer(Func<string, string> respond)
    {
        _respond = respond;
        _listener.Start();
        _ = Task.Run(Loop);
    }

    private async Task Loop()
    {
        while (true)
        {
            TcpClient c;
            try { c = await _listener.AcceptTcpClientAsync(); } catch { return; }
            _ = Task.Run(async () =>
            {
                using var client = c;
                var s = client.GetStream();
                var buf = new byte[65536];
                var sb = new StringBuilder();
                while (!sb.ToString().Contains("\r\n\r\n"))
                {
                    var n = await s.ReadAsync(buf);
                    if (n == 0) return;
                    sb.Append(Encoding.UTF8.GetString(buf, 0, n));
                }
                var head = sb.ToString();
                var lenLine = head.Split("\r\n").FirstOrDefault(l => l.StartsWith("Content-Length:", StringComparison.OrdinalIgnoreCase));
                var bodyLen = lenLine == null ? 0 : int.Parse(lenLine.Split(':')[1].Trim());
                var have = Encoding.UTF8.GetByteCount(head[(head.IndexOf("\r\n\r\n") + 4)..]);
                while (have < bodyLen) { var n = await s.ReadAsync(buf); if (n == 0) break; have += n; sb.Append(Encoding.UTF8.GetString(buf, 0, n)); }
                lock (Requests) Requests.Add(sb.ToString());
                var resp = Encoding.UTF8.GetBytes(_respond(sb.ToString()));
                await s.WriteAsync(resp);
            });
        }
    }

    public static string Json(int status, string body, string extra = "") =>
        $"HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {Encoding.UTF8.GetByteCount(body)}\r\nConnection: close\r\n{extra}\r\n{body}";

    public void Dispose() => _listener.Stop();
}

internal sealed class TestEndpoint(int port) : ICoreEndpoint
{
    public Uri BaseUri => new($"http://127.0.0.1:{port}/");
    public string? Token { get; set; } = "crd_old";
    public int TokenGeneration { get; set; } = 1;
    public int Recoveries;
    public Task<bool> RecoverAsync(int failed, CancellationToken ct)
    {
        Recoveries++;
        Token = "crd_new";
        TokenGeneration++;
        return Task.FromResult(true);
    }
}

public class HttpTests
{
    [Fact]
    public async Task NeverSendsOriginOrSecFetchHeaders()
    {
        using var server = new RawServer(_ => RawServer.Json(200, "{\"ok\":true}"));
        var ep = new TestEndpoint(server.Port);
        using var client = new CoreClient(ep);
        using (await client.PostAsync("/api/desktop/bootstrap", "{\"secret\":\"x\"}")) { }
        using (await client.GetAsync("/api/threads")) { }
        Assert.Equal(2, server.Requests.Count);
        foreach (var r in server.Requests)
        {
            var headers = r[..r.IndexOf("\r\n\r\n")].Split("\r\n").Skip(1).Select(l => l.Split(':')[0].ToLowerInvariant()).ToList();
            Assert.DoesNotContain("origin", headers);
            Assert.DoesNotContain(headers, h => h.StartsWith("sec-fetch-"));
            Assert.DoesNotContain("cookie", headers);
        }
        Assert.Contains("Authorization: Bearer crd_old", server.Requests[1]);
    }

    [Fact]
    public async Task HandlerStripsBrowserHeadersEvenIfAdded()
    {
        using var server = new RawServer(_ => RawServer.Json(200, "{}"));
        var handler = new NoBrowserHeadersHandler { InnerHandler = new SocketsHttpHandler { UseProxy = false } };
        using var http = new HttpClient(handler);
        var req = new HttpRequestMessage(HttpMethod.Get, $"http://127.0.0.1:{server.Port}/api/ping");
        req.Headers.TryAddWithoutValidation("Origin", "http://evil.example");
        req.Headers.TryAddWithoutValidation("Sec-Fetch-Mode", "cors");
        req.Headers.TryAddWithoutValidation("Sec-Fetch-Site", "same-origin");
        using var res = await http.SendAsync(req);
        var raw = server.Requests.Single();
        Assert.DoesNotContain("Origin:", raw, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Sec-Fetch", raw, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task RecoversOnceOnCraneAuthChallengeThenRetries()
    {
        using var server = new RawServer(req => req.Contains("Bearer crd_old")
            ? RawServer.Json(401, "{\"error\":\"unauthorized\"}", "WWW-Authenticate: Bearer realm=\"Crane Core\"\r\n")
            : RawServer.Json(200, "[]"));
        var ep = new TestEndpoint(server.Port);
        using var client = new CoreClient(ep);
        using var doc = await client.GetAsync("/api/threads");
        Assert.Equal(1, ep.Recoveries);
        Assert.Equal(2, server.Requests.Count);
        Assert.Contains("Bearer crd_new", server.Requests[1]);
    }

    [Fact]
    public async Task PlainUnauthorizedWithoutCraneRealmIsNotRecovered()
    {
        using var server = new RawServer(_ => RawServer.Json(401, "{\"error\":\"nope\"}"));
        var ep = new TestEndpoint(server.Port);
        using var client = new CoreClient(ep);
        var e = await Assert.ThrowsAsync<CoreApiException>(() => client.GetAsync("/api/threads"));
        Assert.Equal(401, e.Status);
        Assert.Equal(0, ep.Recoveries);
    }

    [Fact]
    public async Task ErrorCodeAndMessageComeFromCore()
    {
        using var server = new RawServer(_ => RawServer.Json(409, "{\"error\":\"purpose_locked\",\"message\":\"用途创建后不能修改；要换到另一边，请删除后重新添加\"}"));
        using var client = new CoreClient(new TestEndpoint(server.Port));
        var e = await Assert.ThrowsAsync<CoreApiException>(() => client.PostAsync("/api/pool/x", "{}"));
        Assert.Equal("purpose_locked", e.Code);
        Assert.StartsWith("用途创建后不能修改", e.Message);
    }

    [Fact]
    public async Task StreamsSseFrames()
    {
        using var server = new RawServer(_ => "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n: ping\n\ndata: {\"type\":\"ready\"}\n\ndata: {\"type\":\"thread_updated\"}\n\n");
        using var client = new CoreClient(new TestEndpoint(server.Port));
        var frames = new List<string>();
        await foreach (var f in client.StreamAsync(HttpMethod.Get, "/api/events")) frames.Add(f.Data);
        Assert.Equal(["{\"type\":\"ready\"}", "{\"type\":\"thread_updated\"}"], frames);
        Assert.Contains("Accept: text/event-stream", server.Requests.Single());
    }

    [Fact]
    public void RouteOfDropsQuery() => Assert.Equal("/api/x", CoreClient.RouteOf("/api/x?since=3&ticket=abc"));
}
