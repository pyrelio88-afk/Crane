package ai.crane.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import ai.crane.core.ApiError
import ai.crane.core.CoreApi
import ai.crane.core.CoreClient
import ai.crane.core.EventBus
import ai.crane.core.Pairing
import ai.crane.core.SessionStream
import ai.crane.core.StreamState
import ai.crane.core.TimelineCursor
import ai.crane.core.TimelineSync
import ai.crane.core.json
import ai.crane.core.str
import ai.crane.core.string
import java.net.ServerSocket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** 连接层在 Android 上对真实 Core：PATCH（revision 乐观锁）、发送 + 会话 SSE（delta/done）、分页同步、全局总线、多地址备选。 */
@RunWith(AndroidJUnit4::class)
class ConnectionLayerDeviceTest {
    private fun api(): CoreApi { CiCore.require(); return CoreApi(CoreClient(CiCore.bootstrapRecord())) }

    @Test fun settingsPatchUsesRevision() {
        val a = api()
        val s = a.settings()
        val next = a.patchSettings(s.revision, json("serverName" to "CI-Core-Android"))
        assertEquals("CI-Core-Android", next.value("serverName"))
        assertTrue(next.revision > s.revision)
        val stale = assertThrows(ApiError::class.java) { a.patchSettings(s.revision, json("serverName" to "stale")) }
        assertEquals(409, stale.status)
    }

    @Test fun sendStreamsDeltasThenDoneAndPagesSync() {
        val a = api()
        val sid = a.createSession("coder").string("id")
        val path = SessionStream.sessionPath("coder", sid)
        val (cur, _) = TimelineSync.open(a.client, path) { _, _, _ -> }
        val types = CopyOnWriteArrayList<String>()
        val done = CountDownLatch(1)
        val stream = SessionStream(a.client, "coder", sid, cur.id, cur.epoch, object : SessionStream.Listener {
            override fun onEvent(event: JsonObject) { types.add(event.string("type")); if (event.string("type") == "done") done.countDown() }
        }).start()
        a.send("coder", sid, "E2E-SLOW:5", "act")
        assertTrue("一轮应在 60 秒内结束", done.await(60, TimeUnit.SECONDS))
        stream.close()
        assertTrue(types.toString(), types.contains("user") && types.contains("delta") && types.contains("assistant"))
        // 分页：每页 2 条也能完整同步且 id 递增
        val ids = ArrayList<Long>()
        var c = TimelineCursor(0)
        while (true) {
            val page = TimelineSync.page(a.client, path, c, limit = 2)
            page.events.forEach { ids.add(it["id"].toString().toLong()) }
            c = TimelineCursor(ids.lastOrNull() ?: 0, page.epoch)
            if (!page.hasMore) break
        }
        assertEquals(ids.sorted(), ids)
        assertTrue(ids.size >= 5)
    }

    @Test fun globalBusDeliversReadyAndThreadUpdates() {
        val a = api()
        val got = CopyOnWriteArrayList<String>()
        val ready = CountDownLatch(1); val upd = CountDownLatch(1)
        val bus = EventBus(a.client, object : EventBus.Listener {
            override fun onGlobal(type: String, event: JsonObject) { got.add(type); if (type == "ready") ready.countDown(); if (type == "thread_updated") upd.countDown() }
        }).start()
        assertTrue(ready.await(15, TimeUnit.SECONDS))
        a.createSession("coder")
        assertTrue(got.toString(), upd.await(15, TimeUnit.SECONDS))
        bus.close()
    }

    @Test fun failsOverFromDeadPrimaryToAlternate() {
        CiCore.require()
        val boot = CiCore.bootstrapRecord()
        val deadPort = ServerSocket(0).use { it.localPort }
        // 主地址是模拟器本机一个没人监听的端口（立即拒绝连接），备选地址才是 CI Core
        val rec = ai.crane.core.ServerRecord(boot.raw).let { ai.crane.core.ServerRecord(it.raw.toMutableMap().apply { put("origin", kotlinx.serialization.json.JsonPrimitive("http://127.0.0.1:$deadPort/")) }.let { m -> JsonObject(m) }) }
            .withAddresses(listOf(CiCore.origin()))
        val client = CoreClient(rec)
        client.get("/api/roles")
        assertEquals(CiCore.origin(), client.activeOrigin)
    }

    @Test fun pairStoresAlternateAddressesFromConnection() {
        CiCore.require()
        val r = Pairing.pair(CiCore.base!!, CiCore.newPairCode(), "", "CI 地址")
        // CI Core 只监听 127.0.0.1，/api/connection 给的回环地址对手机无用，不应存进备选
        assertTrue(r.record.addresses.none { it.contains("127.0.0.1") })
        CoreClient(r.record).delete("/api/devices/" + r.record.deviceId)
        @Suppress("UNUSED_VARIABLE") val unused = StreamState.Open
        assertTrue(r.record.raw.str("token")!!.startsWith("crd_"))
    }
}
