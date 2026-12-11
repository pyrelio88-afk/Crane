package ai.crane.android

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import java.net.HttpURLConnection
import java.net.URL
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 验证「每种代理配置一个独立进程」：两个进程槽各自 ProxyController.setProxyOverride 到不同代理（B 需要 Basic 认证），
 * 同时存活时各走各的代理；第三个槽清掉覆盖后直连。代理是 CI runner 上的 android/ci/test-proxies.mjs。
 */
@RunWith(AndroidJUnit4::class)
class WebBotProxyTest {
    private val host = "10.0.2.2"
    private fun stats(port: Int): JSONObject {
        val c = URL("http://$host:$port/__stats").openConnection() as HttpURLConnection
        c.connectTimeout = 3000; c.readTimeout = 3000
        return try { JSONObject(c.inputStream.bufferedReader().readText()) } finally { c.disconnect() }
    }

    private fun proxiesUp(): Boolean = try { stats(18081); true } catch (_: Exception) { false }

    @Test fun eachProcessSlotUsesItsOwnProxy() {
        assumeTrue("CI 没有起测试代理，跳过", InstrumentationRegistry.getArguments().getString("craneProxies") == "1" || proxiesUp())
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
        val a0 = stats(18081).getInt("proxied"); val b0 = stats(18082).getInt("proxied")

        // 槽 1 → 代理 A（无认证）
        ctx.startActivity(BotWebActivity.intent(ctx, 1, "http://bot-a.crane.test/", "http://$host:18081", null, null, "A"))
        assertTrue("槽 1 应经代理 A 打开页面", device.wait(Until.hasObject(By.textContains("slot=1 loaded:PROXY-A-OK host=bot-a.crane.test")), 30_000))
        // 槽 2 → 代理 B（Basic 认证，凭据只给这一槽）
        ctx.startActivity(BotWebActivity.intent(ctx, 2, "http://bot-b.crane.test/", "http://$host:18082", "crane-ci", "synthetic-proxy-pass", "B"))
        assertTrue("槽 2 应经代理 B（含 407 认证）打开页面", device.wait(Until.hasObject(By.textContains("slot=2 loaded:PROXY-B-OK host=bot-b.crane.test")), 30_000))
        // 槽 1 在槽 2 设好代理之后再加载一次，仍走 A（进程间互不影响）
        ctx.startActivity(BotWebActivity.intent(ctx, 1, "http://bot-a2.crane.test/", "http://$host:18081", null, null, "A2"))
        assertTrue("槽 1 再次加载仍走代理 A", device.wait(Until.hasObject(By.textContains("slot=1 loaded:PROXY-A-OK host=bot-a2.crane.test")), 30_000))
        // 槽 3：不设代理，直连
        ctx.startActivity(BotWebActivity.intent(ctx, 3, "http://$host:18083/direct-check", null, null, null, "D"))
        assertTrue("槽 3 不走代理，直连", device.wait(Until.hasObject(By.textContains("slot=3 loaded:DIRECT-OK path=/direct-check")), 30_000))

        val a = stats(18081); val b = stats(18082)
        assertTrue("代理 A 收到槽 1 的两次请求", a.getInt("proxied") - a0 >= 2)
        assertTrue("代理 B 收到槽 2 的请求", b.getInt("proxied") - b0 >= 1)
        assertTrue("代理 B 先回过 407", b.getInt("rejected407") >= 1)
        assertTrue("A 的请求只来自槽 1", (0 until a.getJSONArray("hosts").length()).map { a.getJSONArray("hosts").getString(it) }.none { it.startsWith("bot-b") })
        assertTrue("B 的请求只来自槽 2", (0 until b.getJSONArray("hosts").length()).map { b.getJSONArray("hosts").getString(it) }.none { it.startsWith("bot-a") })
        // 四个槽确实是不同进程
        val ps = device.executeShellCommand("ps -A -o NAME")
        for (slot in listOf(1, 2, 3)) assertTrue("进程 :web$slot 应存在\n$ps", ps.contains("ai.crane.android:web$slot"))
        assertEquals(true, true)
    }
}
