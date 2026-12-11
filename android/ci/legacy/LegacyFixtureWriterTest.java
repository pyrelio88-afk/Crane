package ai.crane.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assume.assumeTrue;

import android.os.Bundle;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * 迁移第三层（真升级）的前半段：CI 把这个文件拷进 5270903 的老版工程，随老版 APK 一起构建安装。
 * 用老版自己的 SecureStore（同包、真 Keystore）写入：一台真实配对到 CI Core 的电脑（令牌可用），
 * 外加一台带「未来字段」的合成电脑。之后 CI 用 adb install -r 装上新版，新版的 UpgradeVerifyTest 读它。
 */
@RunWith(AndroidJUnit4.class)
public class LegacyFixtureWriterTest {
    @Test public void writeFixtureWithLegacyStore() throws Exception {
        Bundle args = InstrumentationRegistry.getArguments();
        String core = args.getString("craneCore");
        String code = args.getString("cranePairCode");
        assumeTrue(core != null && code != null);
        HttpURLConnection c = (HttpURLConnection) new URL(core + "/api/pair").openConnection();
        c.setRequestMethod("POST");
        byte[] body = new JSONObject().put("code", code).put("name", "老版 APK").toString().getBytes(StandardCharsets.UTF_8);
        c.setDoOutput(true);
        c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
        c.setFixedLengthStreamingMode(body.length);
        try (OutputStream o = c.getOutputStream()) { o.write(body); }
        assertEquals(200, c.getResponseCode());
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (InputStream in = c.getInputStream()) { byte[] buf = new byte[4096]; int n; while ((n = in.read(buf)) >= 0) out.write(buf, 0, n); }
        JSONObject paired = new JSONObject(out.toString("UTF-8"));
        String origin = core.endsWith("/") ? core : core + "/";
        JSONArray servers = new JSONArray()
                .put(new JSONObject().put("origin", origin).put("token", paired.getString("token")).put("deviceId", paired.getString("deviceId"))
                        .put("cert256", "").put("name", "CI 老版配对").put("check", paired.optString("check", "")))
                .put(new JSONObject().put("origin", "http://192.168.77.7:7788/").put("token", "crd_SYNTHETICupgradeFixture").put("deviceId", "fx000001")
                        .put("cert256", "").put("name", "合成电脑").put("futureField", new JSONObject().put("keep", "me")));
        new SecureStore(InstrumentationRegistry.getInstrumentation().getTargetContext()).write(servers);
        assertEquals(2, new SecureStore(InstrumentationRegistry.getInstrumentation().getTargetContext()).read().length());
    }
}
