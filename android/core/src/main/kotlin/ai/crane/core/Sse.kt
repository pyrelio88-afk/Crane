package ai.crane.core

import java.io.InputStream
import java.io.InputStreamReader

/** 一帧 SSE。id 只在这一帧带了 `id:` 行时非空（Core 只给持久事件带 id，delta/thought/status 不带）。 */
data class SseFrame(val id: String?, val event: String?, val data: String)

/**
 * 增量 SSE 解析，规则与 ui/src/lib/api.ts 一致：行尾 CRLF / LF / CR 都认，块末尾的 CR 等下一块再判断是不是 CRLF；
 * `:` 开头是注释（心跳 `: ping`、首帧 `: crane`）；`data:` 去掉一个前导空格、多行用 \n 连接；空行派发。
 */
class SseParser(private val maxFrameChars: Int = 8 * 1024 * 1024, private val onFrame: (SseFrame) -> Unit) {
    private val line = StringBuilder()
    private val data = StringBuilder()
    private var hasData = false
    private var frameId: String? = null
    private var event: String? = null
    private var pendingCR = false
    private var overflow = false

    fun feed(text: CharSequence) = feed(text, 0, text.length)

    fun feed(chars: CharSequence, start: Int, end: Int) {
        for (i in start until end) {
            val c = chars[i]
            if (pendingCR) { pendingCR = false; if (c == '\n') continue }
            when (c) {
                '\r' -> { endLine(); pendingCR = true }
                '\n' -> endLine()
                else -> if (line.length < maxFrameChars) line.append(c) else overflow = true
            }
        }
    }

    /** 流结束：按规范，未以空行结束的最后一帧丢弃。 */
    fun finish() { line.setLength(0); reset() }

    private fun endLine() {
        val l = line.toString()
        line.setLength(0)
        if (l.isEmpty()) { dispatch(); return }
        if (l[0] == ':') return
        val colon = l.indexOf(':')
        val field = if (colon < 0) l else l.substring(0, colon)
        var value = if (colon < 0) "" else l.substring(colon + 1)
        if (value.startsWith(" ")) value = value.substring(1)
        when (field) {
            "data" -> {
                if (data.length + value.length > maxFrameChars) overflow = true
                else { if (hasData) data.append('\n'); data.append(value) }
                hasData = true
            }
            "id" -> if (value.indexOf('\u0000') < 0) frameId = value
            "event" -> event = value
        }
    }

    private fun dispatch() {
        if (hasData && !overflow) onFrame(SseFrame(frameId, event, data.toString()))
        reset()
    }

    private fun reset() { data.setLength(0); hasData = false; frameId = null; event = null; overflow = false }
}

object SseReader {
    /** 读到流结束或 [active] 变 false；返回是否因流结束而退出。 */
    fun pump(input: InputStream, parser: SseParser, active: () -> Boolean): Boolean {
        val reader = InputStreamReader(input, Charsets.UTF_8)
        val buf = CharArray(8192)
        while (active()) {
            val n = reader.read(buf)
            if (n < 0) { parser.finish(); return true }
            parser.feed(java.nio.CharBuffer.wrap(buf, 0, n), 0, n)
        }
        return false
    }
}
