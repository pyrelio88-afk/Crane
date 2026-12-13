package ai.crane.core

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.JsonObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** 连接层对一个本地假 Core（JDK HttpServer）：鉴权头、错误体、多地址备选、分页同步与 cursor_reset、SSE 续传、401 停止。 */
class ClientTest {
    private val servers = ArrayList<HttpServer>()
    @After fun stop() { servers.forEach { it.stop(0) } }

    private fun server(handler: (HttpExchange) -> Unit): String {
        val s = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        s.createContext("/") { ex -> try { handler(ex) } catch (e: Exception) { e.printStackTrace() } finally { ex.close() } }
        s.executor = java.util.concurrent.Executors.newCachedThreadPool()
        s.start(); servers.add(s)
        return "http://127.0.0.1:${s.address.port}/"
    }

    private fun HttpExchange.reply(status: Int, body: String, type: String = "application/json") {
        responseHeaders.add("content-type", type)
        val b = body.toByteArray(); sendResponseHeaders(status, b.size.toLong()); responseBody.write(b)
    }

    private fun deadOrigin(): String { val s = ServerSocket(0); val p = s.localPort; s.close(); return "http://127.0.0.1:$p/" }

    private fun record(origin: String, vararg alt: String) = ServerRecord(json("origin" to origin, "token" to "crd_SYNTHETIC", "deviceId" to "d1", "cert256" to "", "addresses" to alt.toList()))

    @Test fun localImportRetriesReadAndOnlyPostsTheCurrentEligibleSelection() {
        val calls = CopyOnWriteArrayList<String>()
        val bodies = CopyOnWriteArrayList<String>()
        val base = server { ex ->
            calls.add(ex.requestMethod + " " + ex.requestURI.path)
            when (calls.size) {
                1 -> ex.reply(503, """{"error":"busy"}""")
                2 -> ex.reply(200, """{"candidates":[]}""")
                3 -> ex.reply(200, """{"candidates":[{"id":"ok","importable":true},{"id":"old","importable":true,"duplicate":true}]}""")
                else -> {
                    bodies.add(ex.requestBody.bufferedReader().readText())
                    ex.reply(200, """{"imported":[],"skipped":[{"id":"ok","reason":"changed"}]}""")
                }
            }
        }
        val api = CoreApi(CoreClient(record(base)))
        assertEquals(503, assertThrows(ApiError::class.java) { api.localConfigs() }.status)
        val empty = LocalImportPreview(api.localConfigs())
        assertThrows(IllegalArgumentException::class.java) { api.importLocalConfigs(empty.selectedIds(listOf("stale"))) }
        assertThrows(IllegalArgumentException::class.java) { api.importLocalConfigs(listOf(" ")) }
        val next = LocalImportPreview(api.localConfigs())
        val reply = api.importLocalConfigs(next.selectedIds(listOf("ok", "old", "stale", "ok")))
        assertEquals("changed", reply.objects("skipped").single().str("reason"))
        val path = "/api/import/local-configs"
        assertEquals(listOf("GET $path", "GET $path", "GET $path", "POST $path"), calls)
        assertEquals(json("ids" to listOf("ok")), parseJson(bodies.single()))
    }

    @Test fun sendsBearerNoOriginAndParsesErrors() {
        val seen = CopyOnWriteArrayList<String>()
        val base = server { ex ->
            seen.add((ex.requestHeaders.getFirst("Authorization") ?: "-") + "|" + (ex.requestHeaders.getFirst("Origin") ?: "-"))
            if (ex.requestURI.path == "/api/roles") ex.reply(200, """[{"id":"coder","avatar":"","tags":[]}]""")
            else ex.reply(409, """{"error":"purpose_locked","code":"purpose_locked"}""")
        }
        val api = CoreApi(CoreClient(record(base)))
        assertEquals("coder", api.roles().single().str("id"))
        assertTrue(isBlankCard(api.roles().single()))
        // JVM 的 HttpURLConnection 不支持 PATCH（Android 的实现支持），PATCH 在模拟器上对真实 Core 测
        val err = assertThrows(ApiError::class.java) { api.client.post("/api/pool/x", json("name" to "n")) }
        assertEquals(409, err.status); assertEquals("purpose_locked", err.error)
        assertEquals("Bearer crd_SYNTHETIC|-", seen.first())
        assertThrows(IllegalArgumentException::class.java) { api.patchChannel("x", json("purpose" to "bot")) }
        assertThrows(IllegalArgumentException::class.java) { ChannelSpec("n", "", null, null) }
    }

    @Test fun failsOverToAlternateAddressAndRemembersIt() {
        val good = server { ex -> ex.reply(200, """{"ok":true}""") }
        val client = CoreClient(record(deadOrigin(), good))
        assertEquals(true, (client.get("/api/ping") as JsonObject).bool("ok"))
        assertEquals(good, client.activeOrigin)
        assertEquals(good, client.candidates().first())
    }

    @Test fun apiErrorsDoNotFailOver() {
        val hits = CopyOnWriteArrayList<String>()
        val a = server { ex -> hits.add("a"); ex.reply(401, """{"error":"bad or missing device token"}""") }
        val b = server { ex -> hits.add("b"); ex.reply(200, "{}") }
        val err = assertThrows(ApiError::class.java) { CoreClient(record(a, b)).post("/api/roles/r/sessions/s/messages", json("text" to "x")) }
        assertTrue(err.unauthorized)
        assertEquals(listOf("a"), hits)
    }

    @Test fun timelineSyncPagesAndResetsOnce() {
        var resets = 0
        val base = server { ex ->
            val q = ex.requestURI.query ?: ""
            val since = Regex("since=(\\d+)").find(q)!!.groupValues[1].toLong()
            when {
                !q.contains("limit") -> ex.reply(200, """{"running":false,"events":[{"id":1,"type":"session_start"},{"id":2,"type":"user","text":"a"}]}""")
                q.contains("epoch=old") -> { resets++; ex.reply(409, """{"error":"cursor_reset","lastEventId":3}""") }
                since < 3 -> ex.reply(200, """{"running":true,"epoch":"E1","hasMore":true,"events":[{"id":${since + 1},"type":"user","text":"x"}]}""")
                else -> ex.reply(200, """{"running":true,"epoch":"E1","hasMore":false,"events":[]}""")
            }
        }
        val client = CoreClient(record(base))
        val applied = ArrayList<String>()
        val (cur, running) = TimelineSync.open(client, "/api/roles/r/sessions/s") { evs, c, replace -> applied.add("${evs.size}@${c.id}${if (replace) "R" else ""}") }
        assertEquals(TimelineCursor(3, "E1"), cur); assertTrue(running)
        assertEquals(listOf("2@2R", "1@3", "0@3"), applied)
        applied.clear()
        TimelineSync.sync(client, "/api/roles/r/sessions/s", TimelineCursor(3, "old")) { evs, c, replace -> applied.add("${evs.size}@${c.id}${if (replace) "R" else ""}") }
        assertEquals(1, resets)
        assertEquals("1@1R", applied.first())
    }

    @Test fun sessionStreamResumesFromCursorAndStopsOn401() {
        val sinces = CopyOnWriteArrayList<String>()
        var n = 0
        val base = server { ex ->
            val since = Regex("since=(\\d+)").find(ex.requestURI.query)!!.groupValues[1]
            sinces.add(since)
            n++
            if (n >= 3) { ex.reply(401, """{"error":"bad or missing device token"}"""); return@server }
            ex.responseHeaders.add("content-type", "text/event-stream"); ex.sendResponseHeaders(200, 0)
            val id = since.toLong() + 1
            ex.responseBody.write(": crane\n\nid: $id\ndata: {\"type\":\"user\",\"id\":$id,\"text\":\"m$id\"}\n\ndata: {\"type\":\"delta\",\"text\":\"d\"}\n\n".toByteArray())
            ex.responseBody.flush()
        }
        val events = CopyOnWriteArrayList<String>()
        val states = CopyOnWriteArrayList<StreamState>()
        val done = CountDownLatch(1)
        val s = SessionStream(CoreClient(record(base)), "r", "s", 5, null, object : SessionStream.Listener {
            override fun onEvent(event: JsonObject) { events.add(event.string("type") + event.long("id")) }
            override fun onState(state: StreamState) { states.add(state); if (state == StreamState.Closed) done.countDown() }
        }).start()
        assertTrue(done.await(15, TimeUnit.SECONDS)); s.close()
        assertEquals(listOf("5", "6", "7"), sinces)
        assertEquals(listOf("user6", "deltanull", "user7", "deltanull"), events)
        assertTrue(states.contains(StreamState.Unauthorized))
    }

    @Test fun sessionStreamReportsCursorReset() {
        val base = server { ex -> ex.reply(409, """{"error":"cursor_reset","lastEventId":42}""") }
        val got = CountDownLatch(1); var last = -1L
        SessionStream(CoreClient(record(base)), "r", "s", 99, "E", object : SessionStream.Listener {
            override fun onEvent(event: JsonObject) {}
            override fun onCursorReset(lastEventId: Long) { last = lastEventId; got.countDown() }
        }).start()
        assertTrue(got.await(10, TimeUnit.SECONDS)); assertEquals(42, last)
    }

    @Test fun eventBusDeliversGlobalEvents() {
        val base = server { ex ->
            ex.responseHeaders.add("content-type", "text/event-stream"); ex.sendResponseHeaders(200, 0)
            ex.responseBody.write("data: {\"type\":\"ready\",\"pendingApprovals\":2}\n\n: ping\n\ndata: {\"type\":\"mode_changed\",\"mode\":\"plan\"}\n\n".toByteArray())
        }
        val got = CopyOnWriteArrayList<String>(); val latch = CountDownLatch(2)
        val bus = EventBus(CoreClient(record(base)), object : EventBus.Listener {
            override fun onGlobal(type: String, event: JsonObject) { got.add(type); latch.countDown() }
        }).start()
        assertTrue(latch.await(10, TimeUnit.SECONDS)); bus.close()
        assertEquals(listOf("ready", "mode_changed"), got.take(2))
    }
}
