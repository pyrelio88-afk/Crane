package ai.crane.core

import java.net.InetAddress
import java.net.URI
import java.security.MessageDigest
import java.util.Locale

/** 地址校验失败的原因；界面按 code 出中英文提示。 */
class OriginException(val code: String, message: String) : IllegalArgumentException(message)

object Origins {
    /**
     * 只接受服务器 Origin（scheme://host[:port]/）。明文 HTTP 只允许 localhost、私网、链路本地、
     * Tailscale/WireGuard CGNAT 100.64.0.0/10；公网域名必须 HTTPS。与老版 MainActivity.validateOrigin 同规则。
     */
    fun validate(raw: String): String {
        val uri = try { URI(raw.trim()).normalize() } catch (e: Exception) { throw OriginException("bad_url", "Not a valid URL") }
        val path = uri.path
        if (uri.userInfo != null || uri.query != null || uri.fragment != null || (path != null && path.isNotEmpty() && path != "/"))
            throw OriginException("origin_only", "Enter a server origin only, without a path, credentials, query, or fragment.")
        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        val host = uri.host
        if (host == null || (scheme != "http" && scheme != "https"))
            throw OriginException("scheme", "Server URL must start with http:// or https://.")
        if (scheme == "http" && !isPrivateHttpHost(host))
            throw OriginException("public_http", "HTTP is restricted to private LAN or Tailscale CGNAT addresses. Use HTTPS for public servers.")
        val port = uri.port
        return scheme + "://" + host + (if (port >= 0) ":$port" else "") + "/"
    }

    fun isPrivateHttpHost(host: String): Boolean {
        var local = "localhost".equals(host, ignoreCase = true)
        val addressHost = if (host.startsWith("[") && host.endsWith("]")) host.substring(1, host.length - 1) else host
        val numeric = addressHost.indexOf(':') >= 0 || addressHost.matches(Regex("[0-9.]+"))
        if (!local && !numeric) return false
        try {
            val address = InetAddress.getByName(addressHost)
            local = local || address.isLoopbackAddress || address.isSiteLocalAddress || address.isLinkLocalAddress
            val addrBytes = address.address
            if (addrBytes.size == 4) {
                val b0 = addrBytes[0].toInt() and 0xFF
                val b1 = addrBytes[1].toInt() and 0xFF
                if (b0 == 100 && b1 >= 64 && b1 <= 127) local = true // Tailscale / WireGuard CGNAT (100.64.0.0/10)
            }
            if (address.isAnyLocalAddress || address.isMulticastAddress) local = false
        } catch (_: Exception) {
        }
        return local
    }

    fun normalizeHex(raw: String?): String = (raw ?: "").replace(":", "").replace(" ", "").trim().uppercase(Locale.ROOT)

    fun toHex(bytes: ByteArray): String {
        val sb = StringBuilder(bytes.size * 2)
        for (b in bytes) sb.append(String.format(Locale.ROOT, "%02X", b.toInt() and 0xff))
        return sb.toString()
    }

    /** 叶子证书 DER 的 SHA-256（大写 hex，无分隔符），用于按指纹钉扎。 */
    fun certSha256(der: ByteArray): String = toHex(MessageDigest.getInstance("SHA-256").digest(der))
}
