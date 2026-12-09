package ai.crane.android

import android.content.Context
import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** 冷启动进到首屏，不崩、不出现「安全存储读不开」（老版文案与新版恢复页文案都不应出现）。 */
@RunWith(AndroidJUnit4::class)
class LaunchSmokeTest {
    private val pkg = "ai.crane.android"

    @Before fun clean() { TestStore.wipe() }

    @Test fun coldStartReachesFirstScreen() {
        val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
        val context = ApplicationProvider.getApplicationContext<Context>()
        assertEquals(pkg, context.packageName)
        val launch = context.packageManager.getLaunchIntentForPackage(pkg)
        assertNotNull(launch)
        launch!!.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK or Intent.FLAG_ACTIVITY_NEW_TASK)
        context.startActivity(launch)
        assertTrue("首屏 10 秒内没有出现", device.wait(Until.hasObject(By.pkg(pkg).depth(0)), 10_000))
        assertTrue("首屏应显示应用名 Crane", device.wait(Until.hasObject(By.text("Crane")), 10_000))
        assertTrue("首屏应有配对入口", device.wait(Until.hasObject(By.res("pair_open")), 10_000))
        for (t in listOf("Secure storage is unavailable", "无法打开安全存储", "Secure storage can't be read", "安全存储无法读取"))
            assertTrue("不应出现安全存储错误：$t", !device.hasObject(By.textContains(t)))
    }
}
