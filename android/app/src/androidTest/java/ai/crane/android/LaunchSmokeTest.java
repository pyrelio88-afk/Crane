package ai.crane.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.content.Intent;

import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import androidx.test.uiautomator.By;
import androidx.test.uiautomator.UiDevice;
import androidx.test.uiautomator.Until;

import org.junit.Test;
import org.junit.runner.RunWith;

/** CI 骨架的冒烟测试：真机/模拟器上冷启动进到首屏，不崩、不弹「安全存储不可用」。界面框架定下后换成正式的 UI 测试。 */
@RunWith(AndroidJUnit4.class)
public class LaunchSmokeTest {
    private static final String PKG = "ai.crane.android";

    @Test public void coldStartReachesFirstScreen() {
        UiDevice device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation());
        Context context = ApplicationProvider.getApplicationContext();
        assertEquals(PKG, context.getPackageName());
        Intent launch = context.getPackageManager().getLaunchIntentForPackage(PKG);
        assertNotNull(launch);
        launch.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TASK | Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(launch);
        assertTrue("首屏 10 秒内没有出现", device.wait(Until.hasObject(By.pkg(PKG).depth(0)), 10_000));
        assertTrue("首屏应显示应用名 Crane", device.wait(Until.hasObject(By.text("Crane")), 10_000));
        assertTrue("不应出现安全存储错误", !device.hasObject(By.textContains("Secure storage is unavailable"))
                && !device.hasObject(By.textContains("无法打开安全存储")));
    }
}
