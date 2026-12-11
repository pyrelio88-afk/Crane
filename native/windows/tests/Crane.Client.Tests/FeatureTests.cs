using System.Text.Json;
using Crane.Client;
using Xunit;

public class FeatureTests
{
    private static JsonElement J(string s) => JsonDocument.Parse(s).RootElement.Clone();

    [Fact]
    public void PoolPurposeMustBeChosenAndIsNeverDefaulted()
    {
        Assert.Throws<ArgumentException>(() => PoolPurpose.CreateBody("A", null, "http://x", "k"));
        Assert.Throws<ArgumentException>(() => PoolPurpose.CreateBody("A", "", "http://x", "k"));
        Assert.Throws<ArgumentException>(() => PoolPurpose.CreateBody("A", "both", "http://x", "k"));
        var body = J(PoolPurpose.CreateBody(" A ", "bot", " http://x/v1 ", null));
        Assert.Equal("bot", body.Str("purpose"));
        Assert.Equal("A", body.Str("name"));
        Assert.Equal("http://x/v1", body.Str("baseUrl"));
        Assert.Null(body.Str("key"));
        Assert.True(PoolPurpose.TouchesPurpose(["name", "purposeNote"]));
        Assert.False(PoolPurpose.TouchesPurpose(["name", "baseUrl"]));
    }

    [Fact]
    public void PoolChannelsParseLiveKeysAndPurpose()
    {
        var list = PoolChannel.ParseList(J("""{"providers":[{"id":"p1","name":"甲","purpose":"bot","keys":[{"live":{"state":"ok"}},{"live":{"state":"rest"}}]},{"id":"p2","purposeNote":"migrated"}]}"""));
        Assert.Equal(2, list.Count);
        Assert.Equal(("bot", 2, 1), (list[0].Purpose, list[0].Keys, list[0].LiveKeys));
        Assert.Equal("code", list[1].Purpose); // 老条目没有 purpose 按 Code
        Assert.Equal("migrated", list[1].PurposeNote);
    }

    [Fact]
    public void SettingsPatchCarriesRevisionAndOnlyEditableKeys()
    {
        var s = CoreSettings.Parse(J("""{"revision":7,"values":{"theme":"dark","fontSize":"15","serverName":"家里"}}"""));
        Assert.Equal((7L, "dark", 15.0, "家里"), (s.Revision, s.Theme, s.FontSize, s.ServerName));
        var body = J(CoreSettings.PatchBody(7, ("theme", "light")));
        Assert.Equal(7, body.Num("revision"));
        Assert.Equal("light", body.Obj("values")!.Value.Str("theme"));
        Assert.Throws<ArgumentException>(() => CoreSettings.PatchBody(7, ("phoneAccess", true)));
    }

    [Fact]
    public void FirstRunStepsFollowCoreFacts()
    {
        var fresh = FirstRun.FromCore(J("""{"providers":[]}"""), J("""{"bots":[]}"""), J("[]"));
        Assert.Equal(FirstRun.State.Active, FirstRun.Initial(fresh));
        Assert.All(FirstRun.Steps(fresh), s => Assert.False(s.Done));
        var mid = FirstRun.FromCore(J("""{"providers":[{}]}"""), J("""{"bots":[]}"""), J("""[{"kind":"dm","answered":true,"turnStatus":null}]"""));
        Assert.Equal(FirstRun.State.Done, FirstRun.Initial(mid)); // 已有账号的老用户不打扰
        Assert.Equal([true, true, false], FirstRun.Steps(mid).Select(s => s.Done));
        var done = FirstRun.FromCore(J("""{"providers":[{}]}"""), J("""{"bots":[]}"""), J("""[{"kind":"room","answered":true}]"""));
        Assert.True(FirstRun.Steps(done).All(s => s.Done));
        var file = Path.Combine(Directory.CreateTempSubdirectory("crane-fr-").FullName, "native-ui.json");
        Assert.Null(FirstRun.Read(file));
        FirstRun.Write(file, FirstRun.State.Skipped);
        Assert.Equal(FirstRun.State.Skipped, FirstRun.Read(file));
    }

    [Fact]
    public void BotProxyGoesToTheWebViewWithoutARelay()
    {
        var http = BotProxy.Parse(J("""{"proxy":{"scheme":"http","host":"Proxy.Example","port":8080,"username":"u","password":"p"}}"""));
        Assert.Equal("http://proxy.example:8080", http.Endpoint);
        Assert.Equal("--proxy-server=http://proxy.example:8080 --proxy-bypass-list=<-loopback> --force-webrtc-ip-handling-policy=disable_non_proxied_udp", http.BrowserArguments());
        Assert.True(http.IsChallengeFromProxy("http://proxy.example:8080/"));
        Assert.False(http.IsChallengeFromProxy("https://site.example/"));
        Assert.False(http.IsChallengeFromProxy("http://proxy.example:8081/"));
        var socksAuth = BotProxy.Parse(J("""{"proxy":{"scheme":"socks5","host":"s","port":1080,"username":"u","password":"p"}}"""));
        Assert.Null(socksAuth.BrowserArguments()); // Chromium 没有 SOCKS5 认证：拒绝，不降级
        var socks = BotProxy.Parse(J("""{"proxy":{"scheme":"socks5","host":"::1","port":1080}}"""));
        Assert.StartsWith("--proxy-server=socks5://[::1]:1080 ", socks.BrowserArguments());
        Assert.Throws<FormatException>(() => BotProxy.Parse(J("""{"proxy":{"scheme":"ftp","host":"h","port":1}}""")));
        Assert.Throws<FormatException>(() => BotProxy.Parse(J("""{"proxy":{"scheme":"http","host":"a b","port":1}}""")));
        Assert.Throws<FormatException>(() => BotProxy.Parse(J("""{"proxy":{"scheme":"http","host":"h","port":0}}""")));
    }

    [Fact]
    public void BotPartitionsAreIsolatedPerBot()
    {
        Assert.True(BotPartition.Allowed("bot1", "persist:crane-bot-bot1", null));
        Assert.False(BotPartition.Allowed("bot1", "persist:crane-bot-bot2", null));
        Assert.False(BotPartition.Allowed("account-x", "persist:crane-bot-account-x", null));
        Assert.True(BotPartition.Allowed("bot1", "persist:crane-bot-account-bacc_1", "bacc_1"));
        Assert.False(BotPartition.Allowed("bot1", "persist:crane-bot-account-bacc_2", "bacc_1"));
        Assert.NotEqual(BotPartition.DirectoryName("persist:crane-bot-a", false), BotPartition.DirectoryName("persist:crane-bot-a", true));
        Assert.NotEqual(BotPartition.DirectoryName("persist:crane-bot-a.b", false), BotPartition.DirectoryName("persist:crane-bot-a_b", false));
    }
}

public class RoomFeedTests
{
    [Fact]
    public void EntriesDedupeByIdAndRoundSetsRunning()
    {
        var feed = new RoomFeed(null!, "r1", a => a());
        Assert.True(feed.Apply(JsonDocument.Parse("""{"type":"entry","id":2,"from":"user","text":"你好"}""").RootElement));
        Assert.True(feed.Apply(JsonDocument.Parse("""{"type":"entry","id":2,"from":"user","text":"你好"}""").RootElement));
        Assert.True(feed.Apply(JsonDocument.Parse("""{"type":"entry","id":1,"from":"coder","text":"早"}""").RootElement));
        Assert.Equal([1L, 2L], feed.Entries.Select(e => e.Id));
        Assert.Equal(2, feed.LastId);
        Assert.True(feed.Apply(JsonDocument.Parse("""{"type":"round","running":true,"queue":[]}""").RootElement));
        Assert.True(feed.Running);
        Assert.False(feed.Apply(JsonDocument.Parse("""{"type":"member","role":"coder","event":{}}""").RootElement));
    }
}

public class StreamingSplitTests
{
    /// <summary>与 bench/fake-model.mjs 的 piece(k) 同一形状：短句、每 10 段一个段落结束、每 25 段一个代码块。</summary>
    private static string Piece(int k) =>
        k % 25 == 24 ? "\n\n```ts\nconst seg" + k + " = await core.request(\"GET\", \"/api/threads\");\nconsole.log(seg" + k + ".length);\n```\n\n"
        : k % 10 == 9 ? $"第 {k + 1} 段：流式输出，段落结束。\n\n"
        : $"第 {k + 1} 段，这是流式增量（streaming delta {k + 1}）。";

    private static void AssertSame(List<Crane.Client.Timeline.Block> a, List<Crane.Client.Timeline.Block> b, string at)
    {
        Assert.True(a.Count == b.Count, $"块数不同 @ {at}: {a.Count} vs {b.Count}");
        for (var i = 0; i < a.Count; i++) Assert.True(a[i] == b[i], $"第 {i} 块不同 @ {at}");
    }

    [Fact]
    public void IncrementalSplitEqualsFullSplitAtEveryDelta()
    {
        Crane.Client.Timeline.Markdown.StreamState? state = null;
        var text = "";
        for (var k = 0; k < 600; k++)
        {
            text += Piece(k);
            AssertSame(Crane.Client.Timeline.Markdown.SplitStreaming(text, ref state), Crane.Client.Timeline.Markdown.Split(text), $"piece {k}");
        }
        Assert.True(state!.Prefix.Length > text.Length / 2, "前半段应当定型复用");
    }

    [Fact]
    public void IncrementalSplitHandlesFencesListsHeadingsAndCharByCharGrowth()
    {
        const string doc = "## 标题\n\n第一段，\n接着写。\n\n- 一\n- 二\n\n```py\nprint(1)\n\n\nprint(2)\n```\n\n> 引用\n\n1. 编号\n\n   \n最后一段" + "\r\n\r\n结尾";
        Crane.Client.Timeline.Markdown.StreamState? state = null;
        for (var n = 1; n <= doc.Length; n++)
        {
            var t = doc[..n];
            AssertSame(Crane.Client.Timeline.Markdown.SplitStreaming(t, ref state), Crane.Client.Timeline.Markdown.Split(t), $"len {n}");
        }
        // 整段被替换（snapshot）：不是前缀就从头切
        AssertSame(Crane.Client.Timeline.Markdown.SplitStreaming("全新内容\n\n第二段", ref state), Crane.Client.Timeline.Markdown.Split("全新内容\n\n第二段"), "snapshot");
    }
}

public class ChunkedDoublesTests
{
    [Fact]
    public void GrowsInPlaceKeepsValuesAndChunksStayOffLargeObjectHeap()
    {
        var a = new Crane.Client.Timeline.ChunkedDoubles();
        a.Resize(10);
        for (var i = 0; i < 10; i++) a[i] = i;
        a.Resize(30000);
        for (var i = 0; i < 10; i++) Assert.Equal(i, a[i]);
        Assert.Equal(0, a[29999]);
        a[29999] = 7;
        a.Resize(30001);
        Assert.Equal(7, a[29999]);
        Assert.Equal(30001, a.Count);
        Assert.True(Crane.Client.Timeline.ChunkedDoubles.ChunkSize * sizeof(double) < 85000);
        Assert.Equal(45 + 7, a.Sum(a.Count));
    }

    [Fact]
    public void ShrinkThenGrowZeroesTheReusedSlots()
    {
        var a = new Crane.Client.Timeline.ChunkedDoubles();
        a.Resize(9000);
        for (var i = 0; i < 9000; i++) a[i] = 1;
        a.Resize(100);
        a.Resize(9000);
        Assert.Equal(100, a.Sum(9000));
    }

    [Fact]
    public void ChunkSumsMatchThePlainSumAfterWritesResizesAndShrinkGrow()
    {
        var a = new Crane.Client.Timeline.ChunkedDoubles();
        var rnd = new Random(7);
        a.Resize(28000);
        for (var i = 0; i < 28000; i++) a[i] = rnd.NextDouble() * 100;
        void Check()
        {
            Assert.Equal(a.Sum(a.Count), a.Total, 6);
            foreach (var n in new[] { 0, 1, 4095, 4096, 4097, a.Count / 2, a.Count - 1, a.Count, a.Count + 5 })
            {
                double plain = 0;
                for (var i = 0; i < Math.Min(n, a.Count); i++) plain += a[i];
                Assert.Equal(plain, a.PrefixSum(n), 6);
            }
        }
        Check();
        for (var k = 0; k < 500; k++) a[rnd.Next(28000)] = rnd.NextDouble() * 50;
        Check();
        a.Resize(28010); // 流式输出：末尾加行
        for (var i = 28000; i < 28010; i++) a[i] = 23;
        Check();
        a.Resize(5000);
        Check();
        a.Resize(12000);
        Check();
        a.Resize(0);
        Assert.Equal(0, a.Total);
    }
}
