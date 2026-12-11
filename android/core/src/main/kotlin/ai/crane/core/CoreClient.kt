package ai.crane.core

import java.io.IOException
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

/**
 * 一台电脑的 HTTP 客户端：`Authorization: Bearer crd_…`，不发 Origin（Core 按 CLI 处理，同样要令牌）。
 * 多地址备选：主地址连不上（[ConnectFailure]，请求还没发出）就依次试 record.addresses，记住最后能用的那个。
 * 已经发出的请求失败不换地址重发，避免重复执行。
 */
class CoreClient(
    val record: ServerRecord,
    private val transportFor: (String) -> HttpTransport = { UrlConnectionTransport(it) },
) {
    private val transport: HttpTransport by lazy { transportFor(record.cert256) }

    @Volatile var activeOrigin: String = record.origin
        private set

    /** 本客户端实际尝试的地址顺序：上次能用的在前。 */
    fun candidates(): List<String> {
        val all = record.candidates.mapNotNull { try { Origins.validate(it) } catch (_: Exception) { null } }
        val active = activeOrigin
        return if (active in all) listOf(active) + (all - active) else all
    }

    fun open(method: String, path: String, body: JsonElement? = null, readTimeoutMs: Int = 20_000, accept: String = "application/json, text/event-stream", extraHeaders: Map<String, String> = emptyMap()): HttpResponse {
        val bytes = body?.toString()?.toByteArray(Charsets.UTF_8)
        val headers = LinkedHashMap<String, String>()
        if (record.token.isNotEmpty()) headers["Authorization"] = "Bearer " + record.token
        headers["Accept"] = accept
        if (bytes != null) headers["Content-Type"] = "application/json; charset=utf-8"
        headers.putAll(extraHeaders)
        var last: IOException? = null
        for (origin in candidates()) {
            val url = origin.trimEnd('/') + (if (path.startsWith("/")) path else "/$path")
            val res = try {
                transport.execute(HttpRequest(url, method, headers, bytes, readTimeoutMs = readTimeoutMs))
            } catch (e: ConnectFailure) { last = e; continue }
            activeOrigin = origin
            if (res.status !in 200..299) {
                val err = res.use { r -> try { parseJson(String(r.body.readLimited(256 * 1024), Charsets.UTF_8)) } catch (_: Exception) { null } }
                val o = err as? JsonObject
                throw ApiError(res.status, o?.str("error"), o?.str("code"), err)
            }
            return res
        }
        throw last ?: IOException("no usable address")
    }

    fun call(method: String, path: String, body: JsonElement? = null, maxBytes: Int = 64 * 1024 * 1024, readTimeoutMs: Int = 20_000): JsonElement =
        open(method, path, body, readTimeoutMs, accept = "application/json").use { r -> parseJson(String(r.body.readLimited(maxBytes), Charsets.UTF_8)) }

    fun get(path: String): JsonElement = call("GET", path)
    fun post(path: String, body: JsonElement = JsonObject(emptyMap())): JsonElement = call("POST", path, body)
    fun patch(path: String, body: JsonElement): JsonElement = call("PATCH", path, body)
    fun delete(path: String): JsonElement = call("DELETE", path)

    /** 发出一个返回 SSE 的 POST（如发送消息），确认 2xx 后立即断开；Core 端这一轮照常继续（取消要走 /cancel）。 */
    fun postAndRelease(path: String, body: JsonElement) { open("POST", path, body).close() }

    fun bytes(path: String, max: Int): ByteArray = open("GET", path, accept = "*/*").use { it.body.readLimited(max) }
}
