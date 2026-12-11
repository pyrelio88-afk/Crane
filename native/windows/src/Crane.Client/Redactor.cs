using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Crane.Client;

/// <summary>
/// 日志脱敏，与 Tauri 壳的 redact.rs、Core 的 src/security/redact.ts（redactLogText）同一套规则：
/// 密钥变成 «secret:&lt;规则&gt;:&lt;指纹&gt;»，URL 去掉账号密码、查询串和 #，邮箱变成 &lt;account&gt;。
/// </summary>
public static partial class Redactor
{
    private sealed record Rule(string Id, Regex Re, int? Group);

    [GeneratedRegex(@"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?s:.*?)(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)")]
    private static partial Regex PrivateKey();
    [GeneratedRegex(@"\bsk-ant-[A-Za-z0-9_-]{20,}")]
    private static partial Regex Anthropic();
    [GeneratedRegex(@"\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{20,}")]
    private static partial Regex OpenAiStyle();
    [GeneratedRegex(@"\b(?:sk|rk)_live_[A-Za-z0-9]{16,}")]
    private static partial Regex Stripe();
    [GeneratedRegex(@"\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})")]
    private static partial Regex GitHub();
    [GeneratedRegex(@"\bglpat-[A-Za-z0-9_-]{20,}")]
    private static partial Regex GitLab();
    [GeneratedRegex(@"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")]
    private static partial Regex AwsKeyId();
    [GeneratedRegex(@"\bxox[abposr]-[A-Za-z0-9-]{10,}")]
    private static partial Regex Slack();
    [GeneratedRegex(@"\bAIza[0-9A-Za-z_-]{35}")]
    private static partial Regex GoogleApi();
    [GeneratedRegex(@"\bhf_[A-Za-z0-9]{30,}")]
    private static partial Regex HuggingFace();
    [GeneratedRegex(@"\bnpm_[A-Za-z0-9]{36}\b")]
    private static partial Regex Npm();
    [GeneratedRegex(@"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}")]
    private static partial Regex Jwt();
    [GeneratedRegex(@"(?i)(\b(?:proxy-)?authorization[""']?\s*[:=]\s*[""']?(?:(?:Bearer|Basic|Token|Bot|Digest)\s+)?)([^\s""',;}]{8,})")]
    private static partial Regex Authorization();
    [GeneratedRegex(@"(?i)(\b(?:x-[a-z-]*)?api[-_]?key[""']?\s*[:=]\s*[""']?)([^\s""',;}]{8,})")]
    private static partial Regex ApiKeyHeader();
    [GeneratedRegex(@"(\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE)[A-Z0-9_]*\s*=\s*[""']?)([^\s""'#]{6,})")]
    private static partial Regex EnvAssignment();
    [GeneratedRegex(@"(?i)([""']?\b[\w.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret|password|passwd)[""']?\s*[:=]\s*[""'])([^""'\s]{6,})([""'])")]
    private static partial Regex JsonSecret();
    [GeneratedRegex(@"(?i)^(\$|«|<|\*{3}|x{4,}$|\.\.\.|your[-_]|changeme$|null$|undefined$|true$|false$|none$)")]
    private static partial Regex Placeholder();
    [GeneratedRegex(@"(?i)\b(?:https?|socks[45]h?)://[^\s""'<>(),;]+")]
    private static partial Regex Url();
    [GeneratedRegex(@"[^\s""'<>(),;:@]+@[^\s""'<>(),;:@]+\.[A-Za-z]{2,}")]
    private static partial Regex Email();
    // Crane 自己的令牌（设备令牌 crd_…、配对码不在日志里出现；这里多兜一层，Core 和 Tauri 的规则没有这条）
    [GeneratedRegex(@"\bcrd_[A-Za-z0-9_-]{16,}")]
    private static partial Regex CraneToken();

    private static readonly Rule[] Rules =
    [
        new("private-key", PrivateKey(), null),
        new("anthropic", Anthropic(), null),
        new("openai-style", OpenAiStyle(), null),
        new("stripe", Stripe(), null),
        new("github", GitHub(), null),
        new("gitlab", GitLab(), null),
        new("aws-key-id", AwsKeyId(), null),
        new("slack", Slack(), null),
        new("google-api", GoogleApi(), null),
        new("huggingface", HuggingFace(), null),
        new("npm", Npm(), null),
        new("jwt", Jwt(), null),
        new("crane-token", CraneToken(), null),
        new("authorization", Authorization(), 2),
        new("api-key-header", ApiKeyHeader(), 2),
        new("env-assignment", EnvAssignment(), 2),
        new("json-secret", JsonSecret(), 2),
    ];

    internal static string Fingerprint(string s)
    {
        Span<byte> digest = stackalloc byte[32];
        SHA256.HashData(Encoding.UTF8.GetBytes(s), digest);
        return Convert.ToHexString(digest[..4]).ToLowerInvariant();
    }

    private static bool IsPlaceholder(string v) =>
        Placeholder().IsMatch(v) || (v.Length > 0 && v.All(char.IsAsciiDigit));

    public static string RedactText(string s)
    {
        var output = s;
        foreach (var rule in Rules)
        {
            output = rule.Re.Replace(output, m =>
            {
                var whole = m.Value;
                if (rule.Group is not int g)
                    return whole.StartsWith("«secret:", StringComparison.Ordinal) ? whole : $"«secret:{rule.Id}:{Fingerprint(whole)}»";
                var secret = m.Groups[g].Value;
                if (secret.Length == 0 || secret.StartsWith("«secret:", StringComparison.Ordinal) || IsPlaceholder(secret)) return whole;
                var prefix = m.Groups[1].Value;
                var tail = whole[(prefix.Length + secret.Length)..];
                return $"{prefix}«secret:{rule.Id}:{Fingerprint(secret)}»{tail}";
            });
        }
        return output;
    }

    /// <summary>写日志前用：密钥、URL 里的凭据和查询串、邮箱都去掉。</summary>
    public static string RedactLogText(string text)
    {
        var redacted = RedactText(text);
        var urls = Url().Replace(redacted, m => StripUrl(m.Value));
        return Email().Replace(urls, "<account>");
    }

    internal static string StripUrl(string value)
    {
        var cut = value.IndexOfAny(['?', '#']);
        var at = value.IndexOf('@');
        var schemeEnd = value.IndexOf("://", StringComparison.Ordinal);
        var authorityEnd = schemeEnd < 0 ? -1 : value.IndexOf('/', schemeEnd + 3);
        if (authorityEnd < 0) authorityEnd = cut >= 0 ? cut : value.Length;
        var hasUser = at > schemeEnd && at < authorityEnd;
        if (cut < 0 && !hasUser) return value;
        if (Uri.TryCreate(value, UriKind.Absolute, out var uri) && !string.IsNullOrEmpty(uri.Host))
        {
            var port = uri.IsDefaultPort || uri.Port < 0 ? "" : $":{uri.Port}";
            var host = uri.HostNameType == UriHostNameType.IPv6 ? $"[{uri.DnsSafeHost}]" : uri.Host;
            return $"{uri.Scheme}://{host}{port}{uri.AbsolutePath}";
        }
        // 解析不了：至少把查询串、# 和 @ 之前的账号去掉
        var head = cut >= 0 ? value[..cut] : value;
        if (hasUser && schemeEnd >= 0) head = head[..(schemeEnd + 3)] + head[(at + 1)..];
        return head;
    }
}
