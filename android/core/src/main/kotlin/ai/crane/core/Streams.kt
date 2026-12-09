package ai.crane.core

import java.net.URLEncoder
import java.util.concurrent.atomic.AtomicLong
import kotlinx.serialization.json.JsonObject

enum class StreamState { Connecting, Open, Reconnecting, Unauthorized, Closed }

/** 指数退避：初值、倍率、上限（毫秒）。 */
class Backoff(private val initialMs: Long, private val factor: Double, private val maxMs: Long) {
    private var next = initialMs
    fun reset() { next = initialMs }
    fun nextDelay(): Long { val d = next; next = minOf(maxMs, (next * factor).toLong()); return d }
}

/**
 * 会话实时流：`GET /api/roles/:rid/sessions/:sid/events?since=N[&epoch=E]`（SSE，回放 + 实时）。
 * 持久事件带 id 推进游标；断线按游标续传（900 ms 起退避，≤5 s）；409/400 cursor_reset 交给上层从 0 重来；401 停止。
 */
class SessionStream(
    private val client: CoreClient,
    private val rid: String,
    private val sid: String,
    since: Long,
    private val epoch: String?,
    private val listener: Listener,
) {
    interface Listener {
        fun onEvent(event: JsonObject)
        fun onState(state: StreamState) {}
        fun onCursorReset(lastEventId: Long) {}
    }

    val cursor = AtomicLong(since)
    @Volatile private var active = true
    @Volatile private var current: HttpResponse? = null
    private val backoff = Backoff(900, 1.6, 5_000)
    private val thread = Thread({ run() }, "crane-session-$sid").apply { isDaemon = true }

    fun start(): SessionStream { thread.start(); return this }

    fun close() { active = false; current?.close(); thread.interrupt() }

    private fun run() {
        while (active) {
            try {
                listener.onState(StreamState.Connecting)
                val q = StringBuilder("?since=").append(cursor.get())
                if (epoch != null) q.append("&epoch=").append(URLEncoder.encode(epoch, "UTF-8"))
                val res = client.open("GET", sessionPath(rid, sid) + "/events" + q, readTimeoutMs = 35_000, accept = "text/event-stream")
                current = res
                if (!active) { res.close(); break }
                listener.onState(StreamState.Open)
                backoff.reset()
                val parser = SseParser { f -> handle(f) }
                res.use { SseReader.pump(it.body, parser) { active } }
            } catch (e: ApiError) {
                if (!active) break
                if (e.unauthorized) { active = false; listener.onState(StreamState.Unauthorized); break }
                if (e.cursorReset) {
                    active = false
                    val last = (e.payload as? JsonObject)?.long("lastEventId") ?: 0L
                    listener.onCursorReset(last)
                    break
                }
            } catch (e: Exception) {
                if (!active) break
            } finally {
                current = null
            }
            if (!active) break
            listener.onState(StreamState.Reconnecting)
            try { Thread.sleep(backoff.nextDelay()) } catch (_: InterruptedException) { break }
        }
        listener.onState(StreamState.Closed)
    }

    private fun handle(f: SseFrame) {
        val ev = try { parseJson(f.data) as? JsonObject } catch (_: Exception) { null } ?: return
        val id = f.id?.toLongOrNull() ?: ev.long("id")
        if (id != null) {
            if (id <= cursor.get() && f.id != null) return // 重连回放的重复事件
            cursor.accumulateAndGet(id) { a, b -> maxOf(a, b) }
        }
        listener.onEvent(ev)
    }

    companion object {
        fun sessionPath(rid: String, sid: String) = "/api/roles/" + enc(rid) + "/sessions/" + enc(sid)
        fun enc(s: String): String = URLEncoder.encode(s, "UTF-8").replace("+", "%20")
    }
}

/**
 * 全局事件总线 `GET /api/events`（SSE）：首帧 ready（含 pendingApprovals），15 秒 `: ping` 心跳；
 * 原生端直接带 Bearer 头，不需要网页那套一次性 ticket。断线 1 s ×1.6 ≤10 s 退避；401（令牌被吊销）停止。
 */
class EventBus(private val client: CoreClient, private val listener: Listener) {
    interface Listener {
        fun onGlobal(type: String, event: JsonObject)
        fun onState(state: StreamState) {}
    }

    @Volatile private var active = true
    @Volatile private var current: HttpResponse? = null
    private val backoff = Backoff(1_000, 1.6, 10_000)
    private val thread = Thread({ run() }, "crane-events").apply { isDaemon = true }

    fun start(): EventBus { thread.start(); return this }
    fun close() { active = false; current?.close(); thread.interrupt() }

    private fun run() {
        while (active) {
            try {
                listener.onState(StreamState.Connecting)
                val res = client.open("GET", "/api/events", readTimeoutMs = 35_000, accept = "text/event-stream")
                current = res
                if (!active) { res.close(); break }
                listener.onState(StreamState.Open)
                backoff.reset()
                val parser = SseParser { f ->
                    val ev = try { parseJson(f.data) as? JsonObject } catch (_: Exception) { null }
                    if (ev != null) listener.onGlobal(ev.string("type"), ev)
                }
                res.use { SseReader.pump(it.body, parser) { active } }
            } catch (e: ApiError) {
                if (!active) break
                if (e.unauthorized) { active = false; listener.onState(StreamState.Unauthorized); break }
            } catch (e: Exception) {
                if (!active) break
            } finally { current = null }
            if (!active) break
            listener.onState(StreamState.Reconnecting)
            try { Thread.sleep(backoff.nextDelay()) } catch (_: InterruptedException) { break }
        }
        listener.onState(StreamState.Closed)
    }
}
