package ai.crane.android;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeTrue;

import android.os.Bundle;

import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;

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
 * 在设备上按配对协议走一遍真实 Core（CI 在 runner 上起 Core，模拟器经 10.0.2.2 访问）：
 * 一次性码换令牌、核对码与 Core 一致、令牌鉴权、码不能复用、吊销后令牌失效。
 * 本机手动跑而没有传 craneCore 参数时跳过；CI 一定会传。
 */
@RunWith(AndroidJUnit4.class)
public class PairingProtocolTest {
    private static final class Reply { int status; String body; }

    private static Reply call(String method, String url, String token, String json) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setRequestMethod(method);
        c.setConnectTimeout(8000);
        c.setReadTimeout(20000);
        if (token != null) c.setRequestProperty("Authorization", "Bearer " + token);
        if (json != null) {
            byte[] b = json.getBytes(StandardCharsets.UTF_8);
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            c.setFixedLengthStreamingMode(b.length);
            try (OutputStream o = c.getOutputStream()) { o.write(b); }
        }
        Reply r = new Reply();
        r.status = c.getResponseCode();
        InputStream in = r.status >= 400 ? c.getErrorStream() : c.getInputStream();
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        if (in != null) try (InputStream i = in) { byte[] buf = new byte[8192]; int n; while ((n = i.read(buf)) >= 0) out.write(buf, 0, n); }
        r.body = out.toString("UTF-8");
        c.disconnect();
        return r;
    }

    @Test public void pairAuthenticateReuseAndRevoke() throws Exception {
        Bundle args = InstrumentationRegistry.getArguments();
        String core = args.getString("craneCore");
        String code = args.getString("cranePairCode");
        assumeTrue("没有传 craneCore / cranePairCode，跳过（CI 会传）", core != null && code != null);

        assertEquals(200, call("GET", core + "/api/ping", null, null).status);
        assertEquals("无令牌访问受保护接口应 401", 401, call("GET", core + "/api/roles", null, null).status);

        Reply paired = call("POST", core + "/api/pair", null, new JSONObject().put("code", code).put("name", "CI 模拟器").toString());
        assertEquals(paired.body, 200, paired.status);
        JSONObject p = new JSONObject(paired.body);
        String token = p.getString("token");
        String deviceId = p.getString("deviceId");
        assertTrue("设备令牌格式", token.startsWith("crd_"));
        assertEquals("核对码与手机端算法一致", MainActivity.pairCheckCode(code, ""), p.getString("check"));

        assertEquals(200, call("GET", core + "/api/roles", token, null).status);
        assertEquals(200, call("GET", core + "/api/threads", token, null).status);
        assertEquals("一次性码不能复用", 401, call("POST", core + "/api/pair", null, new JSONObject().put("code", code).toString()).status);

        assertEquals(200, call("DELETE", core + "/api/devices/" + deviceId, token, null).status);
        assertEquals("吊销后令牌失效", 401, call("GET", core + "/api/roles", token, null).status);
    }
}
