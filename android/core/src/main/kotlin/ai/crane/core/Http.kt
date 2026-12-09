package ai.crane.core

import java.io.ByteArrayOutputStream
import java.io.Closeable
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager
import kotlinx.serialization.json.JsonElement

class HttpRequest(
    val url: String,
    val method: String,
    val headers: Map<String, String>,
    val body: ByteArray?,
    val connectTimeoutMs: Int = 8_000,
    val readTimeoutMs: Int = 20_000,
)

/** 一次响应；body 必须关闭（close 同时断开连接，另一个线程调用 close 可中断阻塞中的读取）。 */
class HttpResponse(val status: Int, val contentType: String?, val body: InputStream, private val onClose: () -> Unit) : Closeable {
    override fun close() { try { body.close() } catch (_: Exception) {} ; onClose() }
}

/** 连不上（还没把请求发出去）——只有这种失败才换下一个地址重试，POST 也不会被重复执行。 */
class ConnectFailure(cause: Throwable) : IOException(cause.message ?: cause.javaClass.simpleName, cause)

/** Core 返回的非 2xx；error/code 取自 Core 的 JSON 错误体。 */
class ApiError(val status: Int, val error: String?, val code: String?, val payload: JsonElement?) : IOException(error ?: "Crane returned HTTP $status") {
    val unauthorized: Boolean get() = status == 401
    val cursorReset: Boolean get() = (status == 409 || status == 400) && error == "cursor_reset"
}

fun interface HttpTransport {
    fun execute(req: HttpRequest): HttpResponse
}

/** java.net 实现（Android 与 JVM 通用）。cert256 非空时按叶子证书 SHA-256 钉扎，并以指纹比对代替主机名校验。 */
class UrlConnectionTransport(private val cert256: String?) : HttpTransport {
    private val pinned = Origins.normalizeHex(cert256)

    override fun execute(req: HttpRequest): HttpResponse {
        val c = URL(req.url).openConnection() as HttpURLConnection
        if (c is HttpsURLConnection && pinned.isNotEmpty()) pin(c, pinned)
        c.requestMethod = req.method
        c.connectTimeout = req.connectTimeoutMs
        c.readTimeout = req.readTimeoutMs
        c.instanceFollowRedirects = false
        c.useCaches = false
        for ((k, v) in req.headers) c.setRequestProperty(k, v)
        if (req.body != null) {
            c.doOutput = true
            c.setFixedLengthStreamingMode(req.body.size)
        }
        try { c.connect() } catch (e: IOException) { c.disconnect(); throw ConnectFailure(e) }
        try {
            if (req.body != null) c.outputStream.use { it.write(req.body) }
            val status = c.responseCode
            val stream = (if (status >= 400) c.errorStream else c.inputStream) ?: java.io.ByteArrayInputStream(ByteArray(0))
            return HttpResponse(status, c.contentType, stream) { c.disconnect() }
        } catch (e: IOException) { c.disconnect(); throw e }
    }

    private fun pin(https: HttpsURLConnection, expectedHex: String) {
        val ctx = SSLContext.getInstance("TLS")
        ctx.init(null, arrayOf<TrustManager>(object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {}
            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                if (chain == null || chain.isEmpty()) throw CertificateException("Empty certificate chain")
                val got = try { Origins.certSha256(chain[0].encoded) } catch (e: Exception) { throw CertificateException("TLS pin verification failed", e) }
                if (!java.security.MessageDigest.isEqual(got.toByteArray(Charsets.US_ASCII), expectedHex.toByteArray(Charsets.US_ASCII)))
                    throw CertificateException("Pinned TLS SHA-256 fingerprint mismatch")
            }
            override fun getAcceptedIssuers(): Array<X509Certificate> = arrayOf()
        }), null)
        https.sslSocketFactory = ctx.socketFactory
        https.hostnameVerifier = javax.net.ssl.HostnameVerifier { _, session ->
            try {
                val certs = session.peerCertificates
                certs.isNotEmpty() && certs[0] is X509Certificate && Origins.certSha256(certs[0].encoded) == expectedHex
            } catch (_: Exception) { false }
        }
    }
}


fun InputStream.readLimited(max: Int): ByteArray {
    val out = ByteArrayOutputStream()
    val buf = ByteArray(16 * 1024)
    while (true) {
        val n = read(buf)
        if (n < 0) break
        if (out.size() + n > max) throw IOException("Server response is too large")
        out.write(buf, 0, n)
    }
    return out.toByteArray()
}
