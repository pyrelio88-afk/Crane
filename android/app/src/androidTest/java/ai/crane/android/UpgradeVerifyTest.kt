package ai.crane.android

import android.content.Intent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import ai.crane.core.CoreClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 迁移第三层（真升级）的后半段：CI 先装老版 APK 并用老版 SecureStore 写入（LegacyFixtureWriterTest），
 * 再 `adb install -r` 装新版（同一 debug 签名），然后只跑这个测试。只有传了 craneUpgrade=verify 才执行。
 */
@RunWith(AndroidJUnit4::class)
class UpgradeVerifyTest {
    @Test fun upgradedAppReadsLegacyDataWithoutWritingAndTokenWorks() {
        assumeTrue(InstrumentationRegistry.getArguments().getString("craneUpgrade") == "verify")
        val before = TestStore.fileDigest()
        val blob = TestStore.rawBlob()
        assertTrue("老版写入的容器应在", blob != null)

        val list = SecureStore(TestStore.context).read()
        assertEquals(2, list.records.size)
        val real = list.records[0]
        assertEquals("CI 老版配对", real.name)
        assertTrue(real.token.startsWith("crd_"))
        assertEquals("合成电脑", list.records[1].name)
        assertEquals("""{"keep":"me"}""", list.records[1].raw["futureField"].toString())
        // 老版写的令牌在新连接层上照常可用
        CoreClient(real).get("/api/roles")

        // 升级后第一次启动：进已配对电脑列表（不是恢复页），且零写入
        val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
        val ctx = TestStore.context
        ctx.startActivity(ctx.packageManager.getLaunchIntentForPackage(ctx.packageName)!!.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TASK))
        assertTrue("应列出老版配对的电脑", device.wait(Until.hasObject(By.res("server_" + real.deviceId)), 20_000))
        assertTrue(device.hasObject(By.res("server_fx000001")))
        assertFalse(device.hasObject(By.res("recovery")))
        Thread.sleep(2000)
        assertEquals("升级后首次启动不得写入安全存储", before, TestStore.fileDigest())
        assertEquals(blob, TestStore.rawBlob())
    }
}
