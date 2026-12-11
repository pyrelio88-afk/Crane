using Crane.Client;
using Xunit;

public class RedactorTests
{
    [Fact]
    public void RedactsKeysUrlsAndAccounts()
    {
        // 合成值，运行时拼出来，源码里没有形似 Key 的字面量
        var fake = "sk-" + new string('a', 24);
        var line = $"key {fake} via http://u:p@127.0.0.1:9/x?t=1 for a@b.example";
        var output = Redactor.RedactLogText(line);
        Assert.DoesNotContain(fake, output);
        Assert.DoesNotContain("u:p@", output);
        Assert.DoesNotContain("t=1", output);
        Assert.Contains("<account>", output);
        Assert.Contains("«secret:openai-style:", output);
        Assert.Contains("http://127.0.0.1:9/x", output);
    }

    [Fact]
    public void KeepsPlaceholders() => Assert.Equal("API_KEY=changeme", Redactor.RedactText("API_KEY=changeme"));

    [Fact]
    public void RedactsBearerAndDeviceTokens()
    {
        var token = "crd_" + new string('Z', 40);
        var output = Redactor.RedactLogText($"Authorization: Bearer {token} and raw {token}");
        Assert.DoesNotContain(token, output);
        Assert.Contains("«secret:", output);
    }

    [Fact]
    public void RedactsJsonSecretAndKeepsClosingQuote()
    {
        var output = Redactor.RedactText("{\"apiKey\":\"abcdef123456\"}");
        Assert.DoesNotContain("abcdef123456", output);
        Assert.EndsWith("\"}", output);
    }

    [Fact]
    public void SameFingerprintAsRust()
    {
        // redact.rs: sha256 前 4 个字节的十六进制
        Assert.Equal("2cf24dba", Redactor.Fingerprint("hello"));
    }

    [Fact]
    public void LogLineIsOneLineAndCapped()
    {
        var formatted = AppLog.Format("a\nb\r\nc" + new string('x', 5000));
        Assert.DoesNotContain('\n', formatted);
        Assert.DoesNotContain('\r', formatted);
        Assert.Equal(AppLog.MaxLine, formatted.Length);
    }

    [Fact]
    public void SocksProxyPasswordRemoved()
    {
        var output = Redactor.RedactLogText("proxy socks5://user:synthetic-pass@10.0.0.2:1080 down");
        Assert.DoesNotContain("synthetic-pass", output);
        Assert.Contains("socks5://10.0.0.2:1080", output);
    }
}
