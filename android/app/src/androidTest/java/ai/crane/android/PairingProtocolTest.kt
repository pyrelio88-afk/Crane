package ai.crane.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import ai.crane.core.ApiError
import ai.crane.core.CoreClient
import ai.crane.core.Pairing
import ai.crane.core.ServerRecord
import ai.crane.core.json
import ai.crane.core.str
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 在设备上用新连接层按配对协议走一遍真实 Core：ping、无令牌 401、一次性码换令牌、核对码与 Core 一致、
 * 令牌可用、码不能复用、吊销后令牌失效。
 */
@RunWith(AndroidJUnit4::class)
class PairingProtocolTest {
    @Test fun pairAuthenticateReuseAndRevoke() {
        CiCore.require()
        val origin = CiCore.origin()
        val anon = CoreClient(ServerRecord(json("origin" to origin, "token" to "", "cert256" to "")))
        assertEquals(true, (anon.get("/api/ping") as? JsonObject) != null)
        assertEquals("无令牌访问受保护接口应 401", 401, assertThrows(ApiError::class.java) { anon.get("/api/roles") }.status)

        val code = CiCore.newPairCode()
        val result = Pairing.pair(origin, code, "", "CI 模拟器")
        val rec = result.record
        assertTrue("设备令牌格式", rec.token.startsWith("crd_"))
        assertEquals("核对码与手机端算法一致", Pairing.pairCheckCode(code, ""), result.shownCheck)
        assertFalse(result.mismatch)
        assertEquals(result.shownCheck, rec.check)

        val client = CoreClient(rec)
        client.get("/api/roles"); client.get("/api/threads")
        assertEquals("一次性码不能复用", 401, assertThrows(ApiError::class.java) { anon.post("/api/pair", json("code" to code)) }.status)

        client.delete("/api/devices/" + rec.deviceId)
        assertEquals("吊销后令牌失效", 401, assertThrows(ApiError::class.java) { client.get("/api/roles") }.status)
    }
}
