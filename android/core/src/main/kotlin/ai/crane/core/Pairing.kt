package ai.crane.core

import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Locale
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** `crane://pair?server=<origin>&code=<一次性码>[&cert256=<TLS 指纹>]`（CLI `crane serve --api-only` / `crane pair` 打印的二维码）。 */
data class PairLink(val server: String?, val code: String?, val cert256: String?) {
    val complete: Boolean get() = !server.isNullOrBlank() && !code.isNullOrBlank()

    companion object {
        fun parse(raw: String?): PairLink? {
            if (raw.isNullOrBlank()) return null
            val uri = try { URI(raw.trim()) } catch (_: Exception) { return null }
            if (!"crane".equals(uri.scheme, true) || !"pair".equals(uri.host ?: uri.schemeSpecificPart.removePrefix("//").substringBefore('?').substringBefore('/'), true)) return null
            val q = HashMap<String, String>()
            (uri.rawQuery ?: "").split('&').filter { it.isNotEmpty() }.forEach { part ->
                val k = URLDecoder.decode(part.substringBefore('='), "UTF-8")
                val v = URLDecoder.decode(part.substringAfter('=', ""), "UTF-8")
                if (k !in q) q[k] = v
            }
            return PairLink(q["server"], q["code"], q["cert256"]?.takeIf { it.isNotBlank() })
        }
    }
}

/** 配对结果：record 是要写进安全存储的那一项；shownCheck 是给用户核对的码；mismatch 表示手机算出的与电脑返回的不一致。 */
class PairResult(val record: ServerRecord, val shownCheck: String, val mismatch: Boolean)

object Pairing {
    /**
     * Pairing check code (核对码), the same derivation as src/auth.ts pairCheckCode: SHA-256 of
     * "crane-pair-check|CODE|CERT" (code letters and digits only, certificate hex only, both upper case),
     * first eight hex digits as XXXX-XXXX. Not a secret.
     */
    @JvmStatic
    fun pairCheckCode(code: String?, cert256: String?): String {
        val norm = (code ?: "").replace(Regex("[^0-9A-Za-z]"), "").uppercase(Locale.ROOT)
        val tls = (cert256 ?: "").replace(Regex("[^0-9A-Fa-f]"), "").uppercase(Locale.ROOT)
        val h = MessageDigest.getInstance("SHA-256").digest(("crane-pair-check|" + norm + "|" + tls).toByteArray(StandardCharsets.UTF_8))
        val hex = StringBuilder()
        for (i in 0 until 4) hex.append(String.format(Locale.ROOT, "%02X", h[i].toInt() and 0xff))
        return hex.substring(0, 4) + "-" + hex.substring(4, 8)
    }

    /**
     * 一次性码换设备令牌（POST /api/pair，唯一无需令牌的人用接口），再取服务器名与多地址（/api/connection）。
     * 只返回结果，不写存储；由调用方写入。
     */
    fun pair(rawOrigin: String, rawCode: String, rawCert: String?, deviceName: String?, transport: (String) -> HttpTransport = { UrlConnectionTransport(it) }): PairResult {
        val base = Origins.validate(rawOrigin)
        val normalizedCert = Origins.normalizeHex(rawCert)
        val probe = ServerRecord(json("origin" to base, "token" to "", "cert256" to normalizedCert))
        val client = CoreClient(probe, transport)
        val name = deviceName?.trim().takeUnless { it.isNullOrEmpty() } ?: "Android phone"
        val result = client.post("/api/pair", json("code" to rawCode, "name" to name)).asObject() ?: throw ApiError(500, "bad pair reply", null, null)
        var record = json(
            "origin" to base,
            "token" to (result.str("token") ?: throw ApiError(500, "pair reply without token", null, null)),
            "deviceId" to (result.str("deviceId") ?: throw ApiError(500, "pair reply without deviceId", null, null)),
            "cert256" to normalizedCert,
        )
        val authed = CoreClient(ServerRecord(record), transport)
        val serverName = try { authed.get("/api/settings").asObject()?.obj("values")?.str("serverName") } catch (_: Exception) { null }
        record = record.with("name" to JsonPrimitive(serverName?.takeIf { it.isNotBlank() } ?: base))
        // 核对码: the computer shows the same XXXX-XXXX under the pairing code; the phone also derives it itself
        val serverCheck = result.string("check")
        val localCheck = pairCheckCode(rawCode, normalizedCert)
        if (serverCheck.isNotEmpty()) record = record.with("check" to JsonPrimitive(serverCheck))
        val alternates = try { ConnectionInfo.alternates(authed.get("/api/connection").asObject(), base) } catch (_: Exception) { emptyList() }
        if (alternates.isNotEmpty()) record = record.with("addresses" to toJsonElement(alternates))
        val shownCheck = serverCheck.ifEmpty { localCheck }
        val mismatch = serverCheck.isNotEmpty() && serverCheck != localCheck && (normalizedCert.isNotEmpty() || base.startsWith("http://"))
        return PairResult(ServerRecord(record), shownCheck, mismatch)
    }
}

object ConnectionInfo {
    /** /api/connection 的 addresses 里除主地址外、通过 Origin 校验的备选地址（保序去重）。 */
    fun alternates(conn: JsonObject?, primary: String): List<String> {
        if (conn == null) return emptyList()
        val out = LinkedHashSet<String>()
        for (a in conn.strings("addresses")) {
            val v = try { Origins.validate(a) } catch (_: Exception) { continue }
            // 电脑上的回环地址对手机没有意义（除非主地址本身就是回环，例如 adb reverse）
            if (isLoopback(v) && !isLoopback(primary)) continue
            if (v != primary) out.add(v)
        }
        return out.toList()
    }

    private fun isLoopback(origin: String): Boolean {
        val host = try { URI(origin).host ?: "" } catch (_: Exception) { "" }
        return host == "localhost" || host.startsWith("127.") || host == "[::1]" || host == "::1"
    }
}
