package ai.crane.core

import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * 迁移第一层：容器编解码。老版 SecureStore.write()/read() 的逐行移植（同算法、同布局，只把 AndroidKeyStore 换成普通 AES 密钥，
 * android.util.Base64.NO_WRAP 换成等价的 java.util.Base64）写入，新版读取器读出；新版写回后老版读取器仍能读、未知字段原样保留。
 */
class SecureStoreFormatTest {
    private val key: SecretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    /** 老版 SecureStore.write 的移植。 */
    private fun legacyWrite(servers: JSONArray): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key)
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(servers.toString().toByteArray(Charsets.UTF_8))
        val all = ByteArray(iv.size + ciphertext.size)
        System.arraycopy(iv, 0, all, 0, iv.size)
        System.arraycopy(ciphertext, 0, all, iv.size, ciphertext.size)
        return Base64.getEncoder().encodeToString(all)
    }

    /** 老版 SecureStore.read 的移植。 */
    private fun legacyRead(encoded: String): JSONArray {
        val all = Base64.getDecoder().decode(encoded)
        check(all.size >= 29) { "Encrypted server list is incomplete" }
        val iv = all.copyOfRange(0, 12)
        val ct = all.copyOfRange(12, all.size)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, javax.crypto.spec.GCMParameterSpec(128, iv))
        return JSONArray(String(cipher.doFinal(ct), Charsets.UTF_8))
    }

    private fun fixture(): JSONArray = JSONArray()
        .put(JSONObject().put("origin", "http://192.168.1.5:7788/").put("token", "crd_SYNTHETICplaceholderTOKEN000000000000000000").put("deviceId", "a1b2c3d4").put("cert256", "").put("name", "书房电脑").put("check", "62DF-A132"))
        .put(JSONObject().put("origin", "https://crane.example.com/").put("token", "crd_SYNTHETICplaceholderTOKEN111111111111111111").put("deviceId", "0f0f0f0f").put("cert256", "AABBCC").put("name", "Server")
            .put("futureField", JSONObject().put("nested", JSONArray().put(1).put("x"))))

    @Test fun legacyBlobReadsWithIdenticalFields() {
        val blob = legacyWrite(fixture())
        val list = ServerList.decode(SecureStoreFormat.open(key, blob))
        assertEquals(2, list.records.size)
        val a = list.records[0]; val b = list.records[1]
        assertEquals("http://192.168.1.5:7788/", a.origin)
        assertEquals("crd_SYNTHETICplaceholderTOKEN000000000000000000", a.token)
        assertEquals("a1b2c3d4", a.deviceId)
        assertEquals("", a.cert256)
        assertEquals("书房电脑", a.name)
        assertEquals("62DF-A132", a.check)
        assertEquals("AABBCC", b.cert256)
        assertEquals("""{"nested":[1,"x"]}""", b.raw["futureField"].toString())
    }

    @Test fun androidOrgJsonEscapedSlashesAreRead() {
        // Android 的 org.json 把 / 写成 \/；新版必须照读
        val plain = """[{"origin":"http:\/\/10.0.2.2:7788\/","token":"crd_x","deviceId":"d1","cert256":"","name":"CI"}]"""
        val c = Cipher.getInstance("AES/GCM/NoPadding"); c.init(Cipher.ENCRYPT_MODE, key)
        val all = c.iv + c.doFinal(plain.toByteArray())
        val list = ServerList.decode(SecureStoreFormat.open(key, Base64.getEncoder().encodeToString(all)))
        assertEquals("http://10.0.2.2:7788/", list.records.single().origin)
    }

    @Test fun newWritesStayReadableByLegacyAndKeepUnknownFields() {
        val list = ServerList.decode(SecureStoreFormat.open(key, legacyWrite(fixture())))
        val updated = list.update("a1b2c3d4") { it.withAddresses(listOf("http://100.80.1.1:7788/")) }
        val blob = SecureStoreFormat.seal(key, updated.encode().toByteArray())
        val back = legacyRead(blob)
        assertEquals(2, back.length())
        assertEquals("crd_SYNTHETICplaceholderTOKEN000000000000000000", back.getJSONObject(0).getString("token"))
        assertEquals("http://100.80.1.1:7788/", back.getJSONObject(0).getJSONArray("addresses").getString(0))
        assertEquals("x", back.getJSONObject(1).getJSONObject("futureField").getJSONArray("nested").getString(1))
        // 原顺序、原字段一个不少
        for (i in 0 until 2) for (k in fixture().getJSONObject(i).keys()) assertTrue(k, back.getJSONObject(i).has(k))
    }

    @Test fun nonObjectEntriesArePreservedVerbatim() {
        val list = ServerList.decode("""[42,{"origin":"http://192.168.1.5:7788/","deviceId":"d"},"x"]""")
        assertEquals(1, list.records.size)
        assertEquals("""[42,{"origin":"http://192.168.1.5:7788/","deviceId":"d"},"x"]""", list.encode())
        assertEquals("""[42,"x"]""", list.remove("d").encode())
    }

    @Test fun upsertAndRemoveMatchLegacySemantics() {
        val list = ServerList.decode(SecureStoreFormat.open(key, legacyWrite(fixture())))
        val replaced = list.upsert(ServerRecord(json("origin" to "http://192.168.1.5:7788/", "token" to "crd_new", "deviceId" to "eeee")))
        assertEquals(listOf("0f0f0f0f", "eeee"), replaced.records.map { it.deviceId })
        assertEquals(listOf("eeee"), replaced.remove("0f0f0f0f").records.map { it.deviceId })
    }

    @Test fun damagedContainersAreRefusedNotRepaired() {
        val blob = legacyWrite(fixture())
        val bytes = Base64.getDecoder().decode(blob)
        // 截断
        assertEquals("too_short", assertThrows(StoreUnreadable::class.java) { SecureStoreFormat.open(key, Base64.getEncoder().encodeToString(bytes.copyOf(20))) }.reason)
        // 篡改 tag
        val tampered = bytes.copyOf(); tampered[tampered.size - 1] = (tampered[tampered.size - 1].toInt() xor 1).toByte()
        assertEquals("decrypt", assertThrows(StoreUnreadable::class.java) { SecureStoreFormat.open(key, Base64.getEncoder().encodeToString(tampered)) }.reason)
        // 错误密钥
        val other = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        assertEquals("decrypt", assertThrows(StoreUnreadable::class.java) { SecureStoreFormat.open(other, blob) }.reason)
        // 不是 base64
        assertEquals("bad_base64", assertThrows(StoreUnreadable::class.java) { SecureStoreFormat.open(key, "!!!not base64!!!") }.reason)
        // 解得开但不是 JSON 数组
        assertEquals("not_json", assertThrows(StoreUnreadable::class.java) { ServerList.decode("{oops") }.reason)
        assertEquals("not_array", assertThrows(StoreUnreadable::class.java) { ServerList.decode("{}") }.reason)
    }

    @Test fun sealRoundTripsAndUsesFreshIv() {
        val a = SecureStoreFormat.seal(key, "[]".toByteArray()); val b = SecureStoreFormat.seal(key, "[]".toByteArray())
        assertTrue(a != b)
        assertArrayEquals("[]".toByteArray(), SecureStoreFormat.open(key, a))
        assertEquals(12 + 2 + 16, Base64.getDecoder().decode(a).size)
    }
}
