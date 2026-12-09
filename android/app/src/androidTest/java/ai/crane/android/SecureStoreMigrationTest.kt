package ai.crane.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import ai.crane.android.legacy.LegacySecureStore
import ai.crane.core.ServerRecord
import ai.crane.core.StoreUnreadable
import ai.crane.core.json
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 迁移第二层（模拟器，真 Android Keystore）：老版 SecureStore 原文写 → 新版读；新版读取零写入；
 * 新版追加字段写回 → 老版仍能读、未知字段原样保留；读不开时新版报 StoreUnreadable 且不动原数据。
 */
@RunWith(AndroidJUnit4::class)
class SecureStoreMigrationTest {
    @Before fun clean() = TestStore.wipe()

    private fun fixture() = JSONArray()
        .put(JSONObject().put("origin", "http://192.168.1.5:7788/").put("token", "crd_SYNTHETICplaceholder000").put("deviceId", "a1b2c3d4").put("cert256", "").put("name", "书房电脑").put("check", "62DF-A132"))
        .put(JSONObject().put("origin", "http://100.80.1.2:7788/").put("token", "crd_SYNTHETICplaceholder111").put("deviceId", "0f0f0f0f").put("cert256", "AABB").put("name", "Tailscale 电脑")
            .put("futureField", JSONObject().put("x", JSONArray().put(1))))

    @Test fun legacyWritesNewReadsWithoutWriting() {
        LegacySecureStore(TestStore.context).write(fixture())
        val before = TestStore.fileDigest()
        val blobBefore = TestStore.rawBlob()
        Thread.sleep(1100) // 让 mtime 有机会变化
        val list = SecureStore(TestStore.context).read()
        assertEquals(before, TestStore.fileDigest())
        assertEquals(blobBefore, TestStore.rawBlob())
        assertEquals(listOf("a1b2c3d4", "0f0f0f0f"), list.records.map { it.deviceId })
        val a = list.records[0]
        assertEquals("http://192.168.1.5:7788/", a.origin); assertEquals("crd_SYNTHETICplaceholder000", a.token)
        assertEquals("书房电脑", a.name); assertEquals("62DF-A132", a.check); assertEquals("", a.cert256)
        assertEquals("AABB", list.records[1].cert256)
        assertEquals("""{"x":[1]}""", list.records[1].raw["futureField"].toString())
    }

    @Test fun newWritesStayReadableByLegacy() {
        LegacySecureStore(TestStore.context).write(fixture())
        val store = SecureStore(TestStore.context)
        val updated = store.read()
            .update("a1b2c3d4") { it.withAddresses(listOf("http://100.64.0.9:7788/")) }
            .upsert(ServerRecord(json("origin" to "http://10.0.0.9:7788/", "token" to "crd_SYNTHETICnew", "deviceId" to "eeeeeeee", "cert256" to "", "name" to "新电脑")))
        store.write(updated)
        val back = LegacySecureStore(TestStore.context).read()
        assertEquals(3, back.length())
        assertEquals("crd_SYNTHETICplaceholder000", back.getJSONObject(0).getString("token"))
        assertEquals("http://100.64.0.9:7788/", back.getJSONObject(0).getJSONArray("addresses").getString(0))
        assertEquals(1, back.getJSONObject(1).getJSONObject("futureField").getJSONArray("x").getInt(0))
        assertEquals("eeeeeeee", back.getJSONObject(2).getString("deviceId"))
        // 遗忘：删掉对应项后整体重写，令牌不留副本
        store.write(store.read().remove("a1b2c3d4"))
        val after = LegacySecureStore(TestStore.context).read()
        assertEquals(2, after.length())
        assertTrue(!after.toString().contains("crd_SYNTHETICplaceholder000"))
    }

    @Test fun unreadableIsReportedAndNeverOverwritten() {
        LegacySecureStore(TestStore.context).write(fixture()) // 确保密钥存在
        for (bad in listOf("AAAA", "not*base64", android.util.Base64.encodeToString(ByteArray(64) { it.toByte() }, android.util.Base64.NO_WRAP))) {
            TestStore.putRaw(bad)
            val before = TestStore.fileDigest()
            assertThrows(StoreUnreadable::class.java) { SecureStore(TestStore.context).read() }
            assertEquals(before, TestStore.fileDigest())
            assertEquals(bad, TestStore.rawBlob())
        }
    }

    @Test fun emptyStoreReadsEmptyWithoutCreatingAnything() {
        val before = TestStore.fileDigest()
        assertEquals(0, SecureStore(TestStore.context).read().records.size)
        assertEquals(before, TestStore.fileDigest())
    }
}
