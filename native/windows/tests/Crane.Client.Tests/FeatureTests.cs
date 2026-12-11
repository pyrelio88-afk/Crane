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
