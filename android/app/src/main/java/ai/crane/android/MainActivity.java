package ai.crane.android;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.BitmapFactory;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.inputmethod.InputMethodManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.MediaController;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import android.widget.VideoView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/** Native Android companion for a Crane Core running on the user's computer or server. */
public final class MainActivity extends Activity {
    private boolean darkMode;
    private boolean langZh;

    private int cBg() { return darkMode ? 0xFF1C1C1C : 0xFFFFFFFF; }
    private int cBgSub() { return darkMode ? 0xFF242424 : 0xFFF5F5F5; }
    private int cSurface() { return darkMode ? 0xFF222222 : 0xFFFFFFFF; }
    private int cInk() { return darkMode ? 0xFFECECEC : 0xFF1A1A1A; }
    private int cMuted() { return darkMode ? 0xFF8E8E8E : 0xFF737373; }
    private int cAccent() { return darkMode ? 0xFFE5553B : 0xFFD9381E; }
    private int cBorder() { return darkMode ? 0xFF2E2E2E : 0xFFE7E7E7; }
    private int cOk() { return darkMode ? 0xFF5BB27F : 0xFF2F7D4F; }

    private String tr(String zh, String en) { return langZh ? zh : en; }

    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newCachedThreadPool();
    private final AtomicLong eventCursor = new AtomicLong(0);
    private SecureStore secureStore;
    private JSONArray savedServers = new JSONArray();
    private JSONObject server;
    private JSONObject selectedRole;
    private JSONObject selectedSession;
    private LinearLayout root;
    private LinearLayout content;
    private LinearLayout approvalBanner;
    private TextView approvalBannerText;
    private ScrollView chatScroll;
    private LinearLayout chatMessages;
    private LinearLayout todoBox;
    private LinearLayout modeBar;
    private String currentMode = "act";
    private EditText composer;
    private Button sendButton;
    private TextView statusLine;
    private volatile boolean streamActive;
    private volatile boolean globalEventsActive;
    private volatile HttpURLConnection liveStream;
    private volatile HttpURLConnection globalStream;
    private volatile long screenGeneration;
    private long draftVersion;
    private LinearLayout currentAssistantBubble;
    private TextView currentAssistantText;
    private final Map<String, View> approvalCards = new HashMap<>();

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        darkMode = (getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES;
        langZh = Locale.getDefault().getLanguage().toLowerCase(Locale.ROOT).startsWith("zh");
        applyWindowBars();
        try {
            secureStore = new SecureStore(this);
            savedServers = secureStore.read();
        } catch (Exception e) {
            showFatal(tr("无法打开安全存储，请清除应用数据后重新配对。\n\n", "Secure storage is unavailable. Remove the app's data and pair again.\n\n") + e.getMessage());
            return;
        }
        boolean openedPairing = handlePairIntent(getIntent());
        if (openedPairing) setIntent(new Intent(this, MainActivity.class));
        else if (server == null) showServers();
    }

    private void applyWindowBars() {
        getWindow().setStatusBarColor(cBg());
        getWindow().setNavigationBarColor(cBg());
        View decor = getWindow().getDecorView();
        int vis = decor.getSystemUiVisibility();
        if (darkMode) vis &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        else vis |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
        decor.setSystemUiVisibility(vis);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (handlePairIntent(intent)) setIntent(new Intent(this, MainActivity.class));
        else if (server == null) showServers();
    }

    @Override protected void onDestroy() {
        stopGlobalEvents();
        stopStream();
        super.onDestroy();
    }

    @Override public void onBackPressed() {
        if (selectedSession != null) { stopStream(); selectedSession = null; showSessions(); }
        else if (selectedRole != null) { selectedRole = null; showRoles(); }
        else if (server != null) { stopGlobalEvents(); server = null; showServers(); }
        else super.onBackPressed();
    }

    private boolean handlePairIntent(Intent intent) {
        Uri data = intent == null ? null : intent.getData();
        if (data == null || !"crane".equals(data.getScheme()) || !"pair".equals(data.getHost())) return false;
        String origin = data.getQueryParameter("server");
        String code = data.getQueryParameter("code");
        String cert256 = data.getQueryParameter("cert256");
        if (origin == null || code == null) {
            showPairForm(null, null, null, tr("配对二维码缺少服务器地址或一次性配对码。", "The QR link is missing its server or one-time code."));
            return true;
        }
        showPairForm(origin, code, cert256, null);
        return true;
    }

    private void showServers() {
        stopGlobalEvents();
        stopStream();
        selectedRole = null; selectedSession = null;
        beginScreen("Crane", tr("连接属于你的电脑与工作流", "Your own computers & agent workspace"), true);
        LinearLayout topTools = new LinearLayout(this);
        topTools.setOrientation(LinearLayout.HORIZONTAL);
        Button langBtn = button(tr("English", "中文"), false);
        langBtn.setOnClickListener(v -> { langZh = !langZh; showServers(); });
        Button themeBtn = button(darkMode ? tr("浅色", "Light") : tr("深色", "Dark"), false);
        themeBtn.setOnClickListener(v -> { darkMode = !darkMode; applyWindowBars(); showServers(); });
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, -2, 1f);
        lp.rightMargin = dp(8);
        topTools.addView(langBtn, lp);
        topTools.addView(themeBtn, new LinearLayout.LayoutParams(0, -2, 1f));
        content.addView(topTools, spaced());

        addText(content, tr("在电脑端的 Crane 客户端或命令行开启手机接入后，扫码或输入配对码即可向电脑下达任务、实时同步对话与控制视频制作。", "Pair with your computer over LAN, Tailscale VPN, or HTTPS to dispatch commands, monitor runs live, and review videos."), 14, cMuted(), false);
        addButton(content, tr("扫码 / 输入配对码连接电脑", "Pair with QR / code"), () -> showPairForm(null, null, null, null), true);
        if (savedServers.length() == 0) {
            addText(content, tr("还没有已配对电脑。请在电脑端打开「设置 › 设备与局域网接入」生成二维码并用手机相机扫描。", "No paired computers yet. Open Settings -> 设备与局域网接入 (Devices & LAN access) on your computer and scan the pairing QR."), 14, cMuted(), false);
        }
        for (int i = 0; i < savedServers.length(); i++) {
            JSONObject item = savedServers.optJSONObject(i);
            if (item == null) continue;
            final JSONObject selected = item;
            String sub = text(item, "origin", "");
            if (!item.optString("cert256").isEmpty()) sub += " · TLS Pinned";
            addCard(content, text(item, "name", "Crane computer"), sub, tr("连接电脑", "Connect"), () -> connect(selected));
        }
    }

    private void showPairForm(String initialOrigin, String initialCode, String initialCert256, String error) {
        beginScreen(tr("连接电脑", "Connect your computer"), tr("一次性配对码 2 分钟内有效；令牌将加密保存在 Android Keystore。", "Pairing code expires in two minutes; the token stays encrypted in Android Keystore."));
        EditText origin = field(tr("服务器地址，如 http://192.168.x.x:7788 或 Tailscale 100.x", "http://192.168.x.x:7788, http://100.x.x.x:7788, or https://..."), initialOrigin);
        EditText code = field(tr("一次性配对码", "One-time pairing code"), initialCode);
        EditText certInput = field(tr("TLS SHA-256 指纹（可选，使用 --tls 时填）", "TLS SHA-256 fingerprint (optional, for --tls)"), initialCert256);
        EditText name = field(tr("设备名称（可选）", "Phone name (optional)"), "Android phone");
        content.addView(origin); content.addView(code); content.addView(certInput); content.addView(name);
        if (error != null) addText(content, error, 14, cAccent(), false);
        addButton(content, tr("配对并连接", "Pair this phone"), () -> {
            String rawOrigin = origin.getText().toString().trim();
            String rawCode = code.getText().toString().trim();
            String rawCert = certInput.getText().toString().trim();
            String deviceName = name.getText().toString().trim();
            hideKeyboard(origin);
            if (rawOrigin.isEmpty() || rawCode.isEmpty()) { toast(tr("请输入服务器地址和配对码。", "Enter the server URL and one-time code.")); return; }
            showBusy(tr("正在安全配对…", "Pairing securely…"));
            final long generation = screenGeneration;
            io.execute(() -> {
                try {
                    String base = validateOrigin(rawOrigin);
                    String normalizedCert = normalizeHex(rawCert);
                    JSONObject probeTarget = new JSONObject().put("origin", base).put("token", "").put("cert256", normalizedCert);
                    JSONObject result = post(probeTarget, "/api/pair", new JSONObject().put("code", rawCode).put("name", deviceName.isEmpty() ? "Android phone" : deviceName));
                    JSONObject paired = new JSONObject()
                            .put("origin", base)
                            .put("token", result.getString("token"))
                            .put("deviceId", result.getString("deviceId"))
                            .put("cert256", normalizedCert);
                    try {
                        JSONObject values = get(paired, "/api/settings").optJSONObject("values");
                        paired.put("name", values == null ? base : values.optString("serverName", base));
                    } catch (Exception ignored) { paired.put("name", base); }
                    // 核对码: the computer shows the same XXXX-XXXX under the pairing code; the phone also derives it itself
                    String serverCheck = result.optString("check", "");
                    String localCheck = pairCheckCode(rawCode, normalizedCert);
                    if (!serverCheck.isEmpty()) paired.put("check", serverCheck);
                    upsertServer(paired);
                    final String shownCheck = serverCheck.isEmpty() ? localCheck : serverCheck;
                    final boolean mismatch = !serverCheck.isEmpty() && !serverCheck.equals(localCheck) && (!normalizedCert.isEmpty() || base.startsWith("http://"));
                    ui.post(() -> { if (generation == screenGeneration) { server = paired; startGlobalEvents(); showRoles(); showPairCheck(shownCheck, mismatch); } });
                } catch (Exception e) { ui.post(() -> { if (generation == screenGeneration) showPairForm(rawOrigin, rawCode, rawCert, safeMessage(e)); }); }
            });
        }, true);
        addButton(content, tr("返回", "Back"), this::showServers, false);
    }

    private void connect(JSONObject candidate) {
        showBusy(tr("正在连接电脑…", "Connecting…"));
        final long generation = screenGeneration;
        io.execute(() -> {
            try {
                validateOrigin(candidate.getString("origin"));
                get(candidate, "/api/roles");
                ui.post(() -> { if (generation == screenGeneration) { server = candidate; startGlobalEvents(); showRoles(); } });
            } catch (Exception e) {
                ui.post(() -> {
                    if (generation == screenGeneration) {
                        showPairForm(candidate.optString("origin"), null, candidate.optString("cert256"),
                                safeMessage(e) + tr(" 如果权限已被吊销，请重新配对。", " Pair this phone again if access was revoked."));
                    }
                });
            }
        });
    }

    private void attachPendingBanner(LinearLayout container) {
        approvalBanner = new LinearLayout(this);
        approvalBanner.setOrientation(LinearLayout.HORIZONTAL);
        approvalBanner.setPadding(dp(12), dp(10), dp(12), dp(10));
        approvalBanner.setBackground(roundRect(cBgSub(), cAccent()));
        approvalBanner.setVisibility(View.GONE);
        approvalBannerText = textView("", 13, cAccent(), true);
        approvalBanner.addView(approvalBannerText, new LinearLayout.LayoutParams(0, -2, 1f));
        Button handleBtn = button(tr("立即查看", "Review"), true);
        handleBtn.setOnClickListener(v -> openPendingApprovalsDialog());
        approvalBanner.addView(handleBtn);
        container.addView(approvalBanner, spaced());
        refreshPendingApprovalsCount();
    }

    private void refreshPendingApprovalsCount() {
        if (server == null) return;
        final long generation = screenGeneration;
        io.execute(() -> {
            try {
                JSONArray list = get(server, "/api/approvals").getJSONArray("_array");
                ui.post(() -> {
                    if (generation != screenGeneration || approvalBanner == null) return;
                    if (list.length() == 0) approvalBanner.setVisibility(View.GONE);
                    else {
                        approvalBanner.setVisibility(View.VISIBLE);
                        approvalBannerText.setText(tr(list.length() + " 项待你批准", list.length() + " pending approval(s)"));
                    }
                });
            } catch (Exception ignored) {}
        });
    }

    private void openPendingApprovalsDialog() {
        if (server == null) return;
        io.execute(() -> {
            try {
                JSONArray list = get(server, "/api/approvals").getJSONArray("_array");
                ui.post(() -> {
                    if (list.length() == 0) { toast(tr("当前没有待批准请求。", "No pending approvals.")); return; }
                    LinearLayout box = new LinearLayout(this);
                    box.setOrientation(LinearLayout.VERTICAL);
                    box.setPadding(dp(16), dp(12), dp(16), dp(12));
                    AlertDialog dialog = new AlertDialog.Builder(this)
                            .setTitle(tr("待你批准 (" + list.length() + ")", "Needs your approval (" + list.length() + ")"))
                            .setView(wrapScroll(box))
                            .setNegativeButton(tr("关闭", "Close"), null)
                            .create();
                    for (int i = 0; i < list.length(); i++) {
                        JSONObject p = list.optJSONObject(i);
                        if (p == null) continue;
                        String reqId = p.optString("requestId", p.optString("id"));
                        JSONObject call = p.optJSONObject("call");
                        String kind = p.optString("kind", "tool");
                        String title = p.optString("roleId", "role") + " · " + ("plan".equals(kind) ? tr("执行计划", "Plan") : (call == null ? "Tool" : call.optString("name", "Tool")));
                        LinearLayout card = new LinearLayout(this);
                        card.setOrientation(LinearLayout.VERTICAL);
                        card.setPadding(dp(10), dp(10), dp(10), dp(10));
                        card.setBackground(roundRect(cSurface(), cBorder()));
                        card.addView(textView(title, 14, cAccent(), true));
                        if (call != null && call.optJSONObject("args") != null) card.addView(textView(call.optJSONObject("args").toString(), 12, cInk(), false));
                        LinearLayout row = new LinearLayout(this);
                        row.setOrientation(LinearLayout.HORIZONTAL);
                        Button deny = button(tr("拒绝", "Deny"), false);
                        deny.setOnClickListener(v -> { decideApprovalScope(reqId, false, "once", null, null, card); dialog.dismiss(); });
                        Button once = button(tr("仅此次", "Once"), true);
                        once.setOnClickListener(v -> { decideApprovalScope(reqId, true, "once", "plan".equals(kind) ? "act" : null, null, card); dialog.dismiss(); });
                        row.addView(deny); row.addView(once);
                        card.addView(row);
                        box.addView(card, spaced());
                    }
                    dialog.show();
                });
            } catch (Exception e) { ui.post(() -> toast(safeMessage(e))); }
        });
    }

    private void showRoles() {
        selectedRole = null; selectedSession = null; stopStream();
        beginScreen(text(server, "name", "Crane"), text(server, "origin", ""));
        attachPendingBanner(content);
        LinearLayout quick = new LinearLayout(this);
        quick.setOrientation(LinearLayout.HORIZONTAL);
        Button refreshBtn = button(tr("刷新角色", "Refresh"), false);
        refreshBtn.setOnClickListener(v -> loadRoles());
        Button videoBtn = button(tr("视频工作室", "Video Studio"), true);
        videoBtn.setOnClickListener(v -> openVideoStudio());
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, -2, 1f); lp.rightMargin = dp(8);
        quick.addView(refreshBtn, lp);
        quick.addView(videoBtn, new LinearLayout.LayoutParams(0, -2, 1f));
        content.addView(quick, spaced());

        LinearLayout manage = new LinearLayout(this);
        manage.setOrientation(LinearLayout.HORIZONTAL);
        Button swBtn = button(tr("切换电脑", "Switch PC"), false); swBtn.setOnClickListener(v -> showServers());
        Button fgBtn = button(tr("遗忘本机", "Forget"), false); fgBtn.setOnClickListener(v -> forgetServer());
        Button rvBtn = button(tr("吊销令牌", "Revoke"), false); rvBtn.setOnClickListener(v -> revokeServer());
        LinearLayout.LayoutParams lp3 = new LinearLayout.LayoutParams(0, -2, 1f); lp3.rightMargin = dp(6);
        manage.addView(swBtn, lp3);
        manage.addView(fgBtn, lp3);
        manage.addView(rvBtn, new LinearLayout.LayoutParams(0, -2, 1f));
        content.addView(manage, spaced());

        // Fast one-tap remote command dispatcher: directly sends a command to the primary agent role
        addText(content, tr("快捷向电脑下达指令", "Quick command to computer"), 13, cMuted(), true);
        EditText quickCmd = field(tr("例如：帮我检查当前仓库状态，或一句话拍一段 15 秒短视频…", "e.g. Check workspace git status, or create a 15s Douyin video…"), null);
        content.addView(quickCmd);
        Button dispatchBtn = button(tr("发送给电脑执行", "Dispatch Command"), true);
        dispatchBtn.setOnClickListener(v -> dispatchQuickCommand(quickCmd));
        content.addView(dispatchBtn, spaced());

        loadRoles();
    }

    private void dispatchQuickCommand(EditText quickCmd) {
        String cmdText = quickCmd.getText().toString().trim();
        if (cmdText.isEmpty()) { toast(tr("请先输入要下达给电脑的指令。", "Enter a command to send first.")); return; }
        hideKeyboard(quickCmd);
        final long generation = screenGeneration;
        showBusy(tr("正在创建会话并派发指令…", "Creating session and dispatching command…"));
        io.execute(() -> {
            try {
                JSONArray roles = get(server, "/api/roles").getJSONArray("_array");
                if (roles.length() == 0) throw new IllegalStateException("No roles configured");
                JSONObject chosen = roles.optJSONObject(0);
                boolean wantsVideo = cmdText.contains("视频") || cmdText.toLowerCase(Locale.ROOT).contains("video") || cmdText.contains("短片");
                for (int i = 0; i < roles.length(); i++) {
                    JSONObject r = roles.optJSONObject(i);
                    if (r == null) continue;
                    if (wantsVideo && "video-director".equals(r.optString("id"))) { chosen = r; break; }
                    if (!wantsVideo && "agent".equals(r.optString("runtime")) && !"video-director".equals(r.optString("id"))) { chosen = r; break; }
                }
                final JSONObject targetRole = chosen;
                JSONObject sess = post(server, "/api/roles/" + targetRole.optString("id") + "/sessions", new JSONObject());
                final JSONObject sessionObj = new JSONObject().put("id", sess.getString("id")).put("title", cmdText.length() > 28 ? cmdText.substring(0, 28) + "…" : cmdText);
                postStreamStart(server, "/api/roles/" + targetRole.optString("id") + "/sessions/" + sessionObj.getString("id") + "/messages", new JSONObject().put("text", cmdText));
                ui.post(() -> {
                    if (generation != screenGeneration) return;
                    selectedRole = targetRole;
                    openSession(sessionObj);
                });
            } catch (Exception e) { ui.post(() -> { showRoles(); toast(safeMessage(e)); }); }
        });
    }

    private boolean isBlankCard(JSONObject role) {
        String avatar = role.optString("avatar", "");
        if (avatar.isEmpty()) return true;
        JSONArray tags = role.optJSONArray("tags");
        if (tags != null) for (int i = 0; i < tags.length(); i++) if ("card-placeholder".equals(tags.optString(i))) return true;
        return false;
    }

    private void loadRoles() {
        if (server == null) return;
        final int headerViews = 6;
        addText(content, tr("正在加载角色列表…", "Loading roles…"), 14, cMuted(), false);
        final long generation = screenGeneration;
        io.execute(() -> {
            try {
                JSONArray roles = get(server, "/api/roles").getJSONArray("_array");
                ui.post(() -> {
                    if (generation != screenGeneration) return;
                    while (content.getChildCount() > headerViews) content.removeViewAt(headerViews);
                    if (roles.length() == 0) addText(content, tr("这台电脑上还没有配置角色。", "No roles are configured on this computer yet."), 14, cMuted(), false);
                    for (int i = 0; i < roles.length(); i++) {
                        JSONObject role = roles.optJSONObject(i); if (role == null) continue;
                        String title = text(role, "name", role.optString("id"));
                        String desc = role.optString("description", tr("Crane 智能角色", "Crane role"));
                        if (isBlankCard(role)) title += tr(" · 角色卡留空", " · Blank card");
                        addCard(content, title, desc, tr("打开", "Open"), () -> openRole(role));
                    }
                });
            } catch (Exception e) { ui.post(() -> { if (generation == screenGeneration) addText(content, safeMessage(e), 14, cAccent(), false); }); }
        });
    }

    private void openVideoStudio() {
        if (server == null) return;
        showBusy(tr("正在打开视频工作室…", "Loading video projects…"));
        final long generation = screenGeneration;
        io.execute(() -> {
            try {
                JSONArray roles = get(server, "/api/roles").getJSONArray("_array");
                JSONObject director = null;
                for (int i = 0; i < roles.length(); i++) {
                    JSONObject candidate = roles.optJSONObject(i);
                    JSONArray tools = candidate == null ? null : candidate.optJSONArray("tools");
                    if (tools == null) continue;
                    for (int j = 0; j < tools.length(); j++) {
                        String tName = tools.optJSONObject(j) == null ? "" : tools.optJSONObject(j).optString("name");
                        if ("video_project".equals(tName)) { director = candidate; break; }
                    }
                    if (director != null) break;
                }
                final JSONObject found = director;
                ui.post(() -> {
                    if (generation != screenGeneration) return;
                    if (found == null) {
                        beginScreen(tr("视频工作室", "Video Studio"), tr("未安装视频导演角色", "No Video Director role is installed"));
                        addText(content, tr("请重启电脑端 Crane 同步内置视频导演角色后重试。", "Restart Crane desktop once to receive video-director, then refresh."), 14, cAccent(), false);
                        addButton(content, tr("返回", "Back"), this::showRoles, false);
                    } else showVideoProjects(found);
                });
            } catch (Exception e) {
                ui.post(() -> {
                    if (generation == screenGeneration) {
                        beginScreen(tr("视频工作室", "Video Studio"), tr("读取失败", "Could not load projects"));
                        addText(content, safeMessage(e), 14, cAccent(), false);
                        addButton(content, tr("返回", "Back"), this::showRoles, false);
                    }
                });
            }
        });
    }

    private void showVideoProjects(JSONObject director) {
        selectedRole = director; selectedSession = null; stopStream();
        beginScreen(tr("视频工作室", "Video Studio"), tr("一句话规划、自动化剪辑优化与成片终审 · ", "InkoAI Planning, Auto-Edit & Final Review · ") + text(server, "name", "Crane"));
        attachPendingBanner(content);

        // One-sentence InkoAI remote project creation
        EditText briefInput = field(tr("输入一句话视频创意（如：15秒抖音暖色桌面台灯种草短片）", "One-sentence brief (e.g. 15s cozy desk lamp TikTok video)"), null);
        content.addView(briefInput);
        Button planBtn = button(tr("一句话生成分镜企划", "Plan Storyboard (InkoAI)"), true);
        planBtn.setOnClickListener(v -> {
            String brief = briefInput.getText().toString().trim();
            if (brief.isEmpty()) { toast(tr("请先输入一句话视频创意。", "Enter a one-sentence brief first.")); return; }
            hideKeyboard(briefInput);
            planBtn.setEnabled(false);
            io.execute(() -> {
                try {
                    JSONObject created = post(server, "/api/roles/" + director.optString("id") + "/video/projects", new JSONObject().put("brief", brief));
                    ui.post(() -> { planBtn.setEnabled(true); showVideoProject(director, created); });
                } catch (Exception e) { ui.post(() -> { planBtn.setEnabled(true); toast(safeMessage(e)); }); }
            });
        });
        content.addView(planBtn, spaced());

        LinearLayout nav = new LinearLayout(this); nav.setOrientation(LinearLayout.HORIZONTAL);
        Button refBtn = button(tr("刷新项目", "Refresh"), false); refBtn.setOnClickListener(v -> loadVideoProjects(director));
        Button backBtn = button(tr("返回角色", "Back to roles"), false); backBtn.setOnClickListener(v -> showRoles());
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, -2, 1f); lp.rightMargin = dp(8);
        nav.addView(refBtn, lp); nav.addView(backBtn, new LinearLayout.LayoutParams(0, -2, 1f));
        content.addView(nav, spaced());
        loadVideoProjects(director);
    }

    private void loadVideoProjects(JSONObject director) {
        final long generation = screenGeneration;
        final int fixedCount = content.getChildCount();
        addText(content, tr("正在读取项目…", "Loading projects…"), 14, cMuted(), false);
        io.execute(() -> {
            try {
                String rid = director.optString("id");
                JSONArray projects = get(server, "/api/roles/" + rid + "/video/projects").getJSONArray("_array");
                ui.post(() -> {
                    if (generation != screenGeneration) return;
                    while (content.getChildCount() > fixedCount) content.removeViewAt(fixedCount);
                    if (projects.length() == 0) addText(content, tr("暂无视频项目。可在上方直接一句话企划。", "No projects yet. Create one above with one sentence."), 14, cMuted(), false);
                    for (int i = 0; i < projects.length(); i++) {
                        JSONObject project = projects.optJSONObject(i); if (project == null) continue;
                        JSONArray assets = project.optJSONArray("assets");
                        JSONArray shotsArr = project.optJSONArray("shots");
                        JSONObject review = project.optJSONObject("review");
                        String detail = project.optString("status") + " · " + (shotsArr == null ? 0 : shotsArr.length()) + tr(" 镜头 · ", " shot(s) · ")
                                + (assets == null ? 0 : assets.length()) + tr(" 素材", " asset(s)") + (review == null ? "" : " · " + review.optString("status"));
                        addCard(content, project.optString("title", "Video project"), detail, tr("剪辑 / 审片", "Edit / Watch & Review"), () -> showVideoProject(director, project));
                    }
                });
            } catch (Exception e) {
                ui.post(() -> {
                    if (generation == screenGeneration) {
                        while (content.getChildCount() > fixedCount) content.removeViewAt(fixedCount);
                        addText(content, safeMessage(e), 14, cAccent(), false);
                    }
                });
            }
        });
    }

    private void showVideoProject(JSONObject director, JSONObject project) {
        stopStream(); selectedRole = director; selectedSession = null;
        String rid = director.optString("id"), pid = project.optString("id");
        beginScreen(project.optString("title", "Video project"), tr("手机端可远程触发自动剪辑、优化成片、观看预览并完成人工最终批准。", "Trigger auto-editing, optimization, watch & approve export from your phone."));
        LinearLayout topBtns = new LinearLayout(this); topBtns.setOrientation(LinearLayout.HORIZONTAL);
        Button refBtn = button(tr("刷新", "Refresh"), false); refBtn.setOnClickListener(v -> refreshVideoProject(director, pid));
        Button backBtn = button(tr("返回项目列表", "Back"), false); backBtn.setOnClickListener(v -> showVideoProjects(director));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, -2, 1f); lp.rightMargin = dp(8);
        topBtns.addView(refBtn, lp); topBtns.addView(backBtn, new LinearLayout.LayoutParams(0, -2, 1f));
        content.addView(topBtns, spaced());

        // Remote NLE Editing & Auto-Optimization bar
        LinearLayout nleRow = new LinearLayout(this); nleRow.setOrientation(LinearLayout.HORIZONTAL);
        Button editBtn = button(tr("自动剪辑渲染", "Auto-Edit & Render"), false);
        editBtn.setOnClickListener(v -> runRemoteVideoAction(director, pid, "edit", jsonObj("action", "render")));
        Button optBtn = button(tr("成片智能优化", "Auto-Optimize"), true);
        optBtn.setOnClickListener(v -> runRemoteVideoAction(director, pid, "optimize", jsonObj("action", "optimize")));
        nleRow.addView(editBtn, lp); nleRow.addView(optBtn, new LinearLayout.LayoutParams(0, -2, 1f));
        content.addView(nleRow, spaced());

        addText(content, project.optString("brief", ""), 14, cMuted(), false);
        JSONObject style = project.optJSONObject("style");
        if (style != null) addText(content, style.optString("platform") + " · " + style.optString("aspectRatio") + " · " + style.optString("preset") + " · " + style.optString("resolution"), 12, cMuted(), true);
        JSONObject diag = project.optJSONObject("diagnostics");
        if (diag != null) {
            JSONArray recs = diag.optJSONArray("recommendations");
            String recText = recs != null && recs.length() > 0 ? recs.optString(0) : "";
            addText(content, tr("成片诊断：", "Diagnostics: ") + diag.optString("assetId") + (recText.isEmpty() ? "" : " · " + recText), 12, cMuted(), false);
        }

        JSONObject review = project.optJSONObject("review");
        if (review != null) addText(content, tr("审核状态：", "Review: ") + review.optString("status") + (review.optString("notes").isEmpty() ? "" : " · " + review.optString("notes")), 13, cMuted(), false);
        EditText notes = field(tr("审片备注 / 修改意见（可选）", "Review notes (optional)"), review == null ? "" : review.optString("notes", ""));
        content.addView(notes);

        JSONArray assets = project.optJSONArray("assets");
        boolean hasVideo = false;
        if (assets == null || assets.length() == 0) addText(content, tr("尚无可播放资产。请先运行自动剪辑或让导演生成素材。", "No generated assets yet."), 14, cMuted(), false);
        if (assets != null) for (int i = 0; i < assets.length(); i++) {
            JSONObject asset = assets.optJSONObject(i); if (asset == null) continue;
            final String aid = asset.optString("id"), kind = asset.optString("kind");
            if (!"video".equals(kind) && !"image".equals(kind)) continue;
            LinearLayout card = new LinearLayout(this); card.setOrientation(LinearLayout.VERTICAL); card.setPadding(dp(12), dp(10), dp(12), dp(10)); card.setBackground(roundRect(cSurface(), cBorder()));
            card.addView(textView(("video".equals(kind) ? tr("视频 · ", "Video · ") : tr("图片 · ", "Image · ")) + aid + " · " + asset.optString("role", "") + " · " + asset.optLong("size") / 1024 + " KB", 13, cInk(), true));
            String endpoint = "/api/roles/" + rid + "/video/projects/" + pid + "/assets/" + aid;
            if ("video".equals(kind)) {
                hasVideo = true;
                VideoView video = new VideoView(this);
                LinearLayout.LayoutParams vp = new LinearLayout.LayoutParams(-1, dp(240)); vp.topMargin = dp(8); vp.bottomMargin = dp(8);
                card.addView(video, vp);
                MediaController controls = new MediaController(this); controls.setAnchorView(video); video.setMediaController(controls);
                Map<String, String> headers = new HashMap<>(); headers.put("Authorization", "Bearer " + token(server));
                if (!server.optString("cert256", "").isEmpty()) {
                    loadPinnedVideo(video, aid, endpoint, screenGeneration);
                } else {
                    try { video.setVideoURI(Uri.parse(origin(server) + path(endpoint)), headers); }
                    catch (Exception e) { card.addView(textView(tr("预览失败：", "Preview failed: ") + safeMessage(e), 13, cAccent(), false)); }
                }
                addButton(card, tr("已完整观看此视频并批准导出", "Watch Complete & Approve Export"), () -> submitVideoReview(director, pid, aid, true, notes.getText().toString()), true);
                addButton(card, tr("此视频需要修改", "Request Changes"), () -> submitVideoReview(director, pid, aid, false, notes.getText().toString()), false);
            } else {
                ImageView image = new ImageView(this); image.setAdjustViewBounds(true); image.setScaleType(ImageView.ScaleType.FIT_CENTER);
                LinearLayout.LayoutParams ip = new LinearLayout.LayoutParams(-1, dp(220)); card.addView(image, ip);
                loadVideoImage(image, endpoint, screenGeneration);
            }
            content.addView(card, spaced());
        }
        if (!hasVideo) addText(content, tr("至少生成或剪辑出一个视频片段后才能批准导出。", "Render or generate at least one video clip before approving export."), 13, cMuted(), false);
    }

    private void runRemoteVideoAction(JSONObject director, String projectId, String actionPath, JSONObject body) {
        final long generation = screenGeneration;
        toast(tr("正在电脑上处理视频…", "Processing video on computer…"));
        io.execute(() -> {
            try {
                JSONObject updated = post(server, "/api/roles/" + director.optString("id") + "/video/projects/" + projectId + "/" + actionPath, body);
                ui.post(() -> { if (generation == screenGeneration) showVideoProject(director, updated); });
            } catch (Exception e) { ui.post(() -> toast(safeMessage(e))); }
        });
    }

    private static JSONObject jsonObj(String k, String v) {
        try { return new JSONObject().put(k, v); }
        catch (Exception e) { throw new RuntimeException(e); }
    }

    private void loadPinnedVideo(VideoView video, String aid, String endpoint, long generation) {
        io.execute(() -> {
            try {
                byte[] bytes = getAssetBytes(server, endpoint, 80 * 1024 * 1024);
                java.io.File out = new java.io.File(getCacheDir(), aid.replaceAll("[^a-zA-Z0-9_-]", "") + ".mp4");
                try (java.io.FileOutputStream fos = new java.io.FileOutputStream(out)) { fos.write(bytes); }
                ui.post(() -> { if (generation == screenGeneration) video.setVideoPath(out.getAbsolutePath()); });
            } catch (Exception e) { ui.post(() -> toast(safeMessage(e))); }
        });
    }

    private void loadVideoImage(ImageView image, String endpoint, long generation) {
        io.execute(() -> {
            try {
                byte[] bytes = getAssetBytes(server, endpoint, 30 * 1024 * 1024);
                android.graphics.Bitmap bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                ui.post(() -> { if (generation == screenGeneration && bitmap != null) image.setImageBitmap(bitmap); });
            } catch (Exception e) { ui.post(() -> { if (generation == screenGeneration) image.setContentDescription("Image preview failed: " + safeMessage(e)); }); }
        });
    }

    private byte[] getAssetBytes(JSONObject target, String endpoint, int maximum) throws Exception {
        HttpURLConnection connection = openConnection(target, endpoint);
        try {
            configure(connection, target, "GET", null);
            int status = connection.getResponseCode(); if (status < 200 || status >= 300) throw responseError(connection, status);
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            try (InputStream in = connection.getInputStream()) {
                byte[] buffer = new byte[8192]; int n;
                while ((n = in.read(buffer)) >= 0) { if (out.size() + n > maximum) throw new java.io.IOException("Asset exceeds preview limit"); out.write(buffer, 0, n); }
            }
            return out.toByteArray();
        } finally { connection.disconnect(); }
    }

    private void refreshVideoProject(JSONObject director, String projectId) {
        final long generation = screenGeneration;
        io.execute(() -> {
            try {
                JSONObject project = get(server, "/api/roles/" + director.optString("id") + "/video/projects/" + projectId);
                ui.post(() -> { if (generation == screenGeneration) showVideoProject(director, project); });
            } catch (Exception e) { ui.post(() -> { if (generation == screenGeneration) toast(safeMessage(e)); }); }
        });
    }

    private void submitVideoReview(JSONObject director, String projectId, String assetId, boolean approved, String notes) {
        final long generation = screenGeneration;
        io.execute(() -> {
            try {
                JSONObject body = new JSONObject().put("approved", approved).put("assetId", assetId).put("notes", notes == null ? "" : notes);
                JSONObject project = post(server, "/api/roles/" + director.optString("id") + "/video/projects/" + projectId + "/review", body);
                ui.post(() -> { if (generation == screenGeneration) showVideoProject(director, project); });
            } catch (Exception e) { ui.post(() -> { if (generation == screenGeneration) toast(safeMessage(e)); }); }
        });
    }

    private void openRole(JSONObject role) {
        selectedRole = role;
        showSessions();
    }

    private void showSessions() {
        stopStream(); selectedSession = null;
        beginScreen(text(selectedRole, "name", "Role"), tr("与电脑端实时同步的对话列表", "Conversations synced live with your PC"));
        attachPendingBanner(content);
        addButton(content, tr("新建对话", "New conversation"), this::createSession, true);
        LinearLayout row = new LinearLayout(this); row.setOrientation(LinearLayout.HORIZONTAL);
        Button refBtn = button(tr("刷新", "Refresh"), false); refBtn.setOnClickListener(v -> loadSessions());
        Button backBtn = button(tr("返回角色", "Back"), false); backBtn.setOnClickListener(v -> showRoles());
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, -2, 1f); lp.rightMargin = dp(8);
        row.addView(refBtn, lp); row.addView(backBtn, new LinearLayout.LayoutParams(0, -2, 1f));
        content.addView(row, spaced());
        loadSessions();
    }

    private void loadSessions() {
        if (selectedRole == null) return;
        final int fixedCount = content.getChildCount();
        addText(content, tr("正在加载对话…", "Loading conversations…"), 14, cMuted(), false);
        final long generation = screenGeneration;
        io.execute(() -> {
            try {
                JSONArray sessions = get(server, path("/api/roles/" + selectedRole.optString("id") + "/sessions")).getJSONArray("_array");
                ui.post(() -> {
                    if (generation != screenGeneration) return;
                    while (content.getChildCount() > fixedCount) content.removeViewAt(fixedCount);
                    for (int i = 0; i < sessions.length(); i++) {
                        JSONObject s = sessions.optJSONObject(i); if (s == null) continue;
                        String title = text(s, "title", s.optString("id"));
                        String detail = (s.optBoolean("running") ? tr("执行中 · ", "Running · ") : "") + s.optInt("pendingApprovals") + tr(" 项待批准", " pending");
                        addCard(content, title, detail, tr("进入对话", "Open"), () -> openSession(s));
                    }
                    if (sessions.length() == 0) addText(content, tr("还没有历史对话，点击上方新建即可。", "No conversations yet. Start one above."), 14, cMuted(), false);
                });
            } catch (Exception e) { ui.post(() -> { if (generation == screenGeneration) addText(content, safeMessage(e), 14, cAccent(), false); }); }
        });
    }

    private void createSession() {
        showBusy(tr("正在新建对话…", "Starting a conversation…"));
        final long generation = screenGeneration;
        io.execute(() -> {
            try {
                JSONObject result = post(server, path("/api/roles/" + selectedRole.optString("id") + "/sessions"), new JSONObject());
                JSONObject session = new JSONObject().put("id", result.getString("id")).put("title", tr("新对话", "New conversation"));
                ui.post(() -> { if (generation == screenGeneration) openSession(session); });
            } catch (Exception e) { ui.post(() -> { if (generation == screenGeneration) { showSessions(); toast(safeMessage(e)); } }); }
        });
    }

    private void openSession(JSONObject session) {
        stopStream();
        selectedSession = session;
        eventCursor.set(0);
        currentMode = "act";
        currentAssistantBubble = null; currentAssistantText = null; approvalCards.clear();
        beginScreen(text(selectedRole, "name", "Role"), text(session, "title", "Conversation"), false);

        // Controls row: Stop, Checkpoints, Back
        LinearLayout topActions = new LinearLayout(this); topActions.setOrientation(LinearLayout.HORIZONTAL);
        Button stopBtn = button(tr("停止", "Stop"), false); stopBtn.setOnClickListener(v -> cancelTurn());
        Button cpBtn = button(tr("检查点", "Checkpoints"), false); cpBtn.setOnClickListener(v -> openCheckpointsDialog());
        Button backBtn = button(tr("返回", "Back"), false); backBtn.setOnClickListener(v -> showSessions());
        LinearLayout.LayoutParams lp3 = new LinearLayout.LayoutParams(0, -2, 1f); lp3.rightMargin = dp(6);
        topActions.addView(stopBtn, lp3); topActions.addView(cpBtn, lp3); topActions.addView(backBtn, new LinearLayout.LayoutParams(0, -2, 1f));
        content.addView(topActions, spaced());

        // Mode bar: plan / ask / act
        modeBar = new LinearLayout(this); modeBar.setOrientation(LinearLayout.HORIZONTAL);
        renderModeBar();
        content.addView(modeBar, spaced());

        // Live Todo box
        todoBox = new LinearLayout(this); todoBox.setOrientation(LinearLayout.VERTICAL);
        todoBox.setPadding(dp(10), dp(8), dp(10), dp(8));
        todoBox.setBackground(roundRect(cBgSub(), cBorder()));
        todoBox.setVisibility(View.GONE);
        content.addView(todoBox, spaced());

        statusLine = addText(content, tr("正在同步历史消息…", "Loading conversation…"), 13, cMuted(), false);
        chatScroll = new ScrollView(this);
        chatMessages = new LinearLayout(this); chatMessages.setOrientation(LinearLayout.VERTICAL); chatMessages.setPadding(dp(6), dp(6), dp(6), dp(12));
        chatScroll.addView(chatMessages);
        content.addView(chatScroll, new LinearLayout.LayoutParams(-1, 0, 1f));

        LinearLayout composerRow = new LinearLayout(this); composerRow.setOrientation(LinearLayout.HORIZONTAL); composerRow.setGravity(Gravity.CENTER_VERTICAL);
        composer = field(tr("向电脑发送消息或指令…", "Send message or command to computer…"), null);
        composer.setMinLines(1); composer.setMaxLines(5);
        draftVersion++;
        composer.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) { draftVersion++; }
        });
        LinearLayout.LayoutParams inputParams = new LinearLayout.LayoutParams(0, -2, 1f); inputParams.rightMargin = dp(8);
        composerRow.addView(composer, inputParams);
        sendButton = button(tr("发送", "Send"), true); sendButton.setOnClickListener(v -> sendMessage());
        composerRow.addView(sendButton);
        content.addView(composerRow);
        startSessionStream();
    }

    private void renderModeBar() {
        if (modeBar == null) return;
        modeBar.removeAllViews();
        String[][] modes = {{"plan", tr("规划 Plan", "Plan")}, {"ask", tr("询问 Ask", "Ask")}, {"act", tr("执行 Act", "Act")}};
        for (int i = 0; i < modes.length; i++) {
            final String mId = modes[i][0];
            Button b = button(modes[i][1], mId.equals(currentMode));
            b.setOnClickListener(v -> switchMode(mId));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, -2, 1f);
            if (i < modes.length - 1) lp.rightMargin = dp(6);
            modeBar.addView(b, lp);
        }
    }

    private void switchMode(String nextMode) {
        if (selectedRole == null || selectedSession == null) return;
        final String rid = selectedRole.optString("id"), sid = selectedSession.optString("id");
        io.execute(() -> {
            try {
                JSONObject res = post(server, "/api/roles/" + rid + "/sessions/" + sid + "/mode", new JSONObject().put("mode", nextMode));
                String actual = res.optString("mode", nextMode);
                ui.post(() -> { currentMode = actual; renderModeBar(); });
            } catch (Exception e) { ui.post(() -> toast(safeMessage(e))); }
        });
    }

    private void renderTodoItems(JSONArray items) {
        if (todoBox == null) return;
        todoBox.removeAllViews();
        if (items == null || items.length() == 0) { todoBox.setVisibility(View.GONE); return; }
        todoBox.setVisibility(View.VISIBLE);
        int done = 0;
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i);
            if (it != null && "done".equals(it.optString("status"))) done++;
        }
        todoBox.addView(textView(tr("当前待办 ", "Tasks ") + done + "/" + items.length(), 12, cInk(), true));
        for (int i = 0; i < items.length(); i++) {
            JSONObject it = items.optJSONObject(i); if (it == null) continue;
            String st = it.optString("status", "pending");
            String mark = "done".equals(st) ? "● " : "in_progress".equals(st) ? "◐ " : "○ ";
            int color = "done".equals(st) ? cOk() : "in_progress".equals(st) ? cAccent() : cMuted();
            todoBox.addView(textView(mark + it.optString("text"), 12, color, "in_progress".equals(st)));
        }
    }

    private void openCheckpointsDialog() {
        if (selectedRole == null || selectedSession == null) return;
        String rid = selectedRole.optString("id"), sid = selectedSession.optString("id");
        io.execute(() -> {
            try {
                JSONObject data = get(server, "/api/roles/" + rid + "/checkpoints?session=" + Uri.encode(sid));
                JSONArray cps = data.optJSONArray("checkpoints");
                ui.post(() -> {
                    LinearLayout box = new LinearLayout(this); box.setOrientation(LinearLayout.VERTICAL); box.setPadding(dp(16), dp(12), dp(16), dp(12));
                    if (cps == null || cps.length() == 0) box.addView(textView(tr("该对话暂无工作区检查点。", "No checkpoints recorded for this session yet."), 13, cMuted(), false));
                    AlertDialog dialog = new AlertDialog.Builder(this)
                            .setTitle(tr("工作区检查点与回退", "Checkpoints & Rewind"))
                            .setView(wrapScroll(box))
                            .setNegativeButton(tr("关闭", "Close"), null)
                            .create();
                    if (cps != null) for (int i = 0; i < cps.length(); i++) {
                        JSONObject cp = cps.optJSONObject(i); if (cp == null) continue;
                        String cid = cp.optString("id");
                        String label = (cid.length() > 8 ? cid.substring(0, 8) : cid) + " · " + cp.optString("label", "");
                        LinearLayout card = new LinearLayout(this); card.setOrientation(LinearLayout.VERTICAL); card.setPadding(dp(10), dp(8), dp(10), dp(8)); card.setBackground(roundRect(cSurface(), cBorder()));
                        card.addView(textView(label, 13, cInk(), true));
                        LinearLayout actions = new LinearLayout(this); actions.setOrientation(LinearLayout.HORIZONTAL);
                        Button diffBtn = button(tr("查看差异", "Diff"), false);
                        diffBtn.setOnClickListener(v -> showCheckpointDiff(rid, cid));
                        Button restoreBtn = button(tr("回退至此", "Rewind"), true);
                        restoreBtn.setOnClickListener(v -> { dialog.dismiss(); restoreCheckpoint(rid, cid, sid); });
                        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, -2, 1f); lp.rightMargin = dp(6);
                        actions.addView(diffBtn, lp); actions.addView(restoreBtn, new LinearLayout.LayoutParams(0, -2, 1f));
                        card.addView(actions);
                        box.addView(card, spaced());
                    }
                    dialog.show();
                });
            } catch (Exception e) { ui.post(() -> toast(safeMessage(e))); }
        });
    }

    private void showCheckpointDiff(String rid, String cid) {
        io.execute(() -> {
            try {
                JSONObject diff = get(server, "/api/roles/" + rid + "/checkpoints/" + cid + "/diff");
                String patch = diff.optString("patch", tr("（与当前工作区一致，无改动）", "(No changes from current workspace)"));
                ui.post(() -> new AlertDialog.Builder(this)
                        .setTitle("Diff " + (cid.length() > 8 ? cid.substring(0, 8) : cid))
                        .setMessage(patch.isEmpty() ? tr("无文件变更。", "No file changes.") : patch)
                        .setPositiveButton(tr("关闭", "Close"), null)
                        .show());
            } catch (Exception e) { ui.post(() -> toast(safeMessage(e))); }
        });
    }

    private void restoreCheckpoint(String rid, String cid, String sid) {
        io.execute(() -> {
            try {
                JSONObject res = post(server, "/api/roles/" + rid + "/checkpoints/" + cid + "/restore", new JSONObject().put("session", sid));
                JSONArray files = res.optJSONArray("files");
                int n = files == null ? 0 : files.length();
                ui.post(() -> toast(tr("工作区已回退（影响 " + n + " 个文件）。", "Workspace rewound (" + n + " file(s)).")));
            } catch (Exception e) { ui.post(() -> toast(safeMessage(e))); }
        });
    }

    private void startGlobalEvents() {
        stopGlobalEvents();
        if (server == null) return;
        final JSONObject target = server;
        globalEventsActive = true;
        io.execute(() -> {
            while (globalEventsActive && server == target) {
                HttpURLConnection conn = null;
                try {
                    conn = openConnection(target, "/api/events");
                    globalStream = conn;
                    configure(conn, target, "GET", null);
                    conn.setReadTimeout(35_000);
                    int status = conn.getResponseCode();
                    if (status == 401) {
                        globalEventsActive = false;
                        break;
                    }
                    if (status != 200) throw responseError(conn, status);
                    BufferedReader r = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8));
                    String line;
                    StringBuilder data = new StringBuilder();
                    while (globalEventsActive && server == target && (line = r.readLine()) != null) {
                        if (line.startsWith("data: ")) data.append(line.substring(6));
                        else if (line.isEmpty() && data.length() > 0) {
                            JSONObject ev = new JSONObject(data.toString());
                            data.setLength(0);
                            String type = ev.optString("type", "");
                            ui.post(() -> handleGlobalEvent(type, ev));
                        }
                    }
                } catch (Exception ignored) {
                    try { Thread.sleep(1200); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); break; }
                } finally {
                    if (conn != null) conn.disconnect();
                    if (globalStream == conn) globalStream = null;
                }
            }
        });
    }

    private void handleGlobalEvent(String type, JSONObject ev) {
        if ("approval_updated".equals(type) || "ready".equals(type)) refreshPendingApprovalsCount();
        else if ("mode_changed".equals(type) && selectedRole != null && selectedSession != null
                && selectedRole.optString("id").equals(ev.optString("roleId"))
                && selectedSession.optString("id").equals(ev.optString("sessionId"))) {
            currentMode = ev.optString("mode", currentMode);
            renderModeBar();
        }
    }

    private void stopGlobalEvents() {
        globalEventsActive = false;
        HttpURLConnection c = globalStream; globalStream = null;
        if (c != null) c.disconnect();
    }

    private void startSessionStream() {
        final long generation = screenGeneration;
        final String rid = selectedRole.optString("id"), sid = selectedSession.optString("id");
        streamActive = true;
        io.execute(() -> {
            try {
                JSONObject initial = get(server, path("/api/roles/" + rid + "/sessions/" + sid + "/events?since=0&stream=0"));
                JSONArray events = initial.optJSONArray("events");
                if (events != null) for (int i = 0; i < events.length(); i++) {
                    JSONObject event = events.optJSONObject(i); if (event != null) consumeEvent(event, false, generation);
                }
                ui.post(() -> { if (generation == screenGeneration) showStatus(initial.optBoolean("running") ? tr("电脑正在执行…", "Working…") : tr("就绪", "Ready"), false); });
            } catch (Exception e) { ui.post(() -> { if (generation == screenGeneration) showStatus(safeMessage(e), true); }); }
            while (streamActive && generation == screenGeneration) {
                HttpURLConnection connection = null;
                try {
                    long since = eventCursor.get();
                    connection = openConnection(server, "/api/roles/" + rid + "/sessions/" + sid + "/events?since=" + since);
                    liveStream = connection;
                    configure(connection, server, "GET", null);
                    connection.setReadTimeout(35_000);
                    int status = connection.getResponseCode();
                    if (status != 200) throw responseError(connection, status);
                    readSse(connection.getInputStream(), generation);
                } catch (Exception e) {
                    if (streamActive && generation == screenGeneration) {
                        if (e.getMessage() != null && e.getMessage().contains("bad or missing device token")) {
                            streamActive = false;
                            ui.post(() -> { if (generation == screenGeneration) showStatus(tr("此手机授权已失效，请重新配对。", "This phone was revoked. Pair it again to reconnect."), true); });
                            break;
                        }
                        ui.post(() -> { if (generation == screenGeneration) showStatus(tr("重连中…", "Reconnecting…"), false); });
                        try { Thread.sleep(900); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); return; }
                    }
                } finally { if (connection != null) connection.disconnect(); if (liveStream == connection) liveStream = null; }
            }
        });
    }

    private void readSse(InputStream input, long generation) throws Exception {
        BufferedReader reader = new BufferedReader(new InputStreamReader(input, StandardCharsets.UTF_8));
        String line; StringBuilder data = new StringBuilder();
        long pendingId = -1;
        while (streamActive && generation == screenGeneration && (line = reader.readLine()) != null) {
            if (line.startsWith("id: ")) { try { pendingId = Long.parseLong(line.substring(4).trim()); } catch (Exception ignored) {} }
            else if (line.startsWith("data: ")) { if (data.length() < 1_000_000) data.append(line.substring(6)); }
            else if (line.isEmpty()) {
                if (data.length() > 0) {
                    JSONObject event = new JSONObject(data.toString());
                    if (pendingId >= 0) eventCursor.accumulateAndGet(pendingId, Math::max);
                    else if (event.has("id")) eventCursor.accumulateAndGet(event.optLong("id"), Math::max);
                    consumeEvent(event, true, generation);
                }
                data.setLength(0); pendingId = -1;
            }
        }
    }

    private void consumeEvent(JSONObject event, boolean streaming, long generation) {
        long id = event.optLong("id", -1);
        if (id >= 0) eventCursor.accumulateAndGet(id, Math::max);
        String type = event.optString("type", "");
        ui.post(() -> {
            if (generation != screenGeneration || selectedSession == null || chatMessages == null) return;
            if ("mode".equals(type)) { currentMode = event.optString("mode", currentMode); renderModeBar(); }
            else if ("todo".equals(type)) renderTodoItems(event.optJSONArray("items"));
            else if ("user".equals(type)) { addBubble(tr("你", "You"), event.optString("text"), true); }
            else if ("assistant".equals(type)) {
                String text = event.optString("text", "");
                if (currentAssistantText != null) { currentAssistantText.setText(text); currentAssistantBubble = null; currentAssistantText = null; }
                else if (!text.isEmpty()) addBubble(text(selectedRole, "name", "Crane"), text, false);
            } else if ("delta".equals(type)) {
                ensureAssistantBubble();
                if (event.optBoolean("snapshot")) currentAssistantText.setText(event.optString("text"));
                else currentAssistantText.append(event.optString("text"));
                scrollChat();
            } else if ("approval".equals(type)) renderApproval(event);
            else if ("approval_decision".equals(type)) removeApproval(event.optString("requestId"));
            else if ("tool_call".equals(type)) addBubble(tr("工具调用", "Action"), event.optJSONObject("call") == null ? "" : event.optJSONObject("call").optString("name"), false);
            else if ("tool_result".equals(type)) addBubble(tr("结果", "Result"), event.optString("output"), false);
            else if ("error".equals(type)) addBubble(tr("错误", "Error"), event.optString("text"), false);
            else if ("done".equals(type)) { currentAssistantBubble = null; currentAssistantText = null; if (sendButton != null) sendButton.setEnabled(true); showStatus(tr("就绪", "Ready"), false); }
            else if ("status".equals(type)) showStatus(event.optString("text"), false);
        });
    }

    private void sendMessage() {
        if (composer == null || selectedRole == null || selectedSession == null || server == null) return;
        String sentText = composer.getText().toString().trim();
        if (sentText.isEmpty()) return;
        final JSONObject targetServer = server;
        final String targetRoleId = selectedRole.optString("id");
        final String targetSessionId = selectedSession.optString("id");
        final String targetMode = currentMode;
        final long generation = screenGeneration;
        composer.setText("");
        final long clearedDraftVersion = draftVersion;
        if (sendButton != null) sendButton.setEnabled(false);
        showStatus(tr("电脑执行中…", "Working…"), false);
        io.execute(() -> {
            try {
                postStreamStart(
                        targetServer,
                        "/api/roles/" + targetRoleId + "/sessions/" + targetSessionId + "/messages",
                        new JSONObject().put("text", sentText).put("mode", targetMode)
                );
            } catch (Exception e) {
                ui.post(() -> {
                    boolean sameTarget = generation == screenGeneration
                            && server == targetServer
                            && selectedRole != null && targetRoleId.equals(selectedRole.optString("id"))
                            && selectedSession != null && targetSessionId.equals(selectedSession.optString("id"));
                    if (sameTarget) {
                        if (sendButton != null) sendButton.setEnabled(true);
                        if (composer != null && draftVersion == clearedDraftVersion && composer.getText().toString().isEmpty()) {
                            composer.setText(sentText);
                        }
                        showStatus(safeMessage(e), true);
                    }
                });
            }
        });
    }

    private void postStreamStart(JSONObject target, String endpoint, JSONObject body) throws Exception {
        HttpURLConnection connection = null;
        try {
            connection = openConnection(target, endpoint);
            configure(connection, target, "POST", body);
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) throw responseError(connection, status);
        } finally { if (connection != null) connection.disconnect(); }
    }

    private void cancelTurn() {
        if (selectedSession == null) return;
        final JSONObject target = server; final String rid = selectedRole.optString("id"), sid = selectedSession.optString("id");
        io.execute(() -> { try { post(target, "/api/roles/" + rid + "/sessions/" + sid + "/cancel", new JSONObject()); }
            catch (Exception e) { ui.post(() -> showStatus(safeMessage(e), true)); } });
    }

    private void renderApproval(JSONObject event) {
        String requestId = event.optString("requestId");
        if (requestId.isEmpty() || approvalCards.containsKey(requestId)) return;
        String kind = event.optString("kind", "tool");
        JSONObject call = event.optJSONObject("call");
        String tool = "plan".equals(kind) ? tr("提交计划等待审阅", "Plan ready for approval") : (call == null ? "Action" : call.optString("name", "Action"));
        String args = call == null ? "" : call.optJSONObject("args") == null ? "" : call.optJSONObject("args").toString();
        String planText = event.optString("plan", "");

        LinearLayout card = new LinearLayout(this); card.setOrientation(LinearLayout.VERTICAL); card.setPadding(dp(12), dp(10), dp(12), dp(10));
        card.setBackground(roundRect(cSurface(), cAccent()));
        card.addView(textView(tr("需要批准 · ", "Approval · ") + tool, 14, cAccent(), true));
        if (!planText.isEmpty()) card.addView(textView(planText, 13, cInk(), false));
        else if (!args.isEmpty()) card.addView(textView(args, 12, cInk(), false));

        if ("plan".equals(kind)) {
            EditText fb = field(tr("修改意见（如需调整）", "Revision feedback (optional)"), null);
            card.addView(fb);
            LinearLayout row = new LinearLayout(this); row.setOrientation(LinearLayout.HORIZONTAL);
            Button actBtn = button(tr("批准 → 执行", "Approve -> Act"), true);
            actBtn.setOnClickListener(v -> decideApprovalScope(requestId, true, "once", "act", null, card));
            Button askBtn = button(tr("批准 → 边做边问", "Approve -> Ask"), false);
            askBtn.setOnClickListener(v -> decideApprovalScope(requestId, true, "once", "ask", null, card));
            Button revBtn = button(tr("退回修改", "Revise"), false);
            revBtn.setOnClickListener(v -> decideApprovalScope(requestId, false, "once", null, fb.getText().toString(), card));
            row.addView(actBtn); row.addView(askBtn); row.addView(revBtn);
            card.addView(row);
        } else {
            LinearLayout row = new LinearLayout(this); row.setOrientation(LinearLayout.HORIZONTAL);
            Button deny = button(tr("拒绝", "Deny"), false); deny.setOnClickListener(v -> decideApprovalScope(requestId, false, "once", null, null, card));
            Button once = button(tr("仅此次", "Once"), true); once.setOnClickListener(v -> decideApprovalScope(requestId, true, "once", null, null, card));
            Button sess = button(tr("本会话", "Session"), false); sess.setOnClickListener(v -> decideApprovalScope(requestId, true, "session", null, null, card));
            Button always = button(tr("始终", "Always"), false); always.setOnClickListener(v -> decideApprovalScope(requestId, true, "always", null, null, card));
            row.addView(deny); row.addView(once); row.addView(sess); row.addView(always);
            card.addView(row);
        }
        chatMessages.addView(card, spaced()); approvalCards.put(requestId, card); scrollChat();
    }

    private void decideApprovalScope(String requestId, boolean allow, String scope, String mode, String feedback, View card) {
        card.setEnabled(false);
        io.execute(() -> {
            try {
                JSONObject body = new JSONObject().put("allow", allow).put("scope", scope);
                if (mode != null) body.put("mode", mode);
                if (feedback != null && !feedback.trim().isEmpty()) body.put("feedback", feedback.trim());
                post(server, "/api/approvals/" + requestId, body);
                ui.post(this::refreshPendingApprovalsCount);
            } catch (Exception e) { ui.post(() -> showStatus(safeMessage(e), true)); }
        });
    }

    private void removeApproval(String requestId) {
        View card = approvalCards.remove(requestId);
        if (card != null && card.getParent() == chatMessages) chatMessages.removeView(card);
        refreshPendingApprovalsCount();
    }

    private void ensureAssistantBubble() {
        if (currentAssistantText != null) return;
        LinearLayout bubble = bubbleContainer(false);
        bubble.addView(textView(text(selectedRole, "name", "Crane"), 12, cMuted(), true));
        currentAssistantText = textView("", 15, cInk(), false);
        bubble.addView(currentAssistantText); chatMessages.addView(bubble, spaced());
        currentAssistantBubble = bubble;
    }

    private void addBubble(String who, String message, boolean user) {
        LinearLayout bubble = bubbleContainer(user);
        bubble.addView(textView(who, 12, user ? 0xFFFFFFFF : cMuted(), true));
        bubble.addView(textView(message == null ? "" : message, 15, user ? 0xFFFFFFFF : cInk(), false));
        chatMessages.addView(bubble, spaced()); scrollChat();
    }

    private LinearLayout bubbleContainer(boolean user) {
        LinearLayout bubble = new LinearLayout(this); bubble.setOrientation(LinearLayout.VERTICAL); bubble.setPadding(dp(12), dp(9), dp(12), dp(9));
        bubble.setBackground(roundRect(user ? cAccent() : cSurface(), user ? cAccent() : cBorder()));
        return bubble;
    }

    private void forgetServer() {
        if (server == null) return;
        new AlertDialog.Builder(this).setTitle(tr("遗忘这台电脑？", "Forget this computer?"))
                .setMessage(tr("仅移除手机端保存的令牌；如需彻底停用请使用「吊销」。", "Removes the saved token from this phone only."))
                .setNegativeButton(tr("取消", "Cancel"), null)
                .setPositiveButton(tr("仅遗忘", "Forget"), (d, w) -> forgetLocally(server.optString("deviceId"))).show();
    }

    private void revokeServer() {
        if (server == null) return;
        final JSONObject target = server;
        new AlertDialog.Builder(this).setTitle(tr("吊销此手机授权？", "Revoke this phone?"))
                .setMessage(tr("Crane 将立刻在电脑端失效该令牌并清空手机记录。", "Revokes this device token on the computer and removes it locally."))
                .setNegativeButton(tr("取消", "Cancel"), null)
                .setPositiveButton(tr("吊销并遗忘", "Revoke & forget"), (d, w) -> {
                    showBusy(tr("正在吊销…", "Revoking this phone…"));
                    io.execute(() -> {
                        try {
                            HttpURLConnection connection = openConnection(target, "/api/devices/" + target.optString("deviceId"));
                            try {
                                configure(connection, target, "DELETE", null);
                                int status = connection.getResponseCode();
                                if (status < 200 || status >= 300) throw responseError(connection, status);
                            } finally { connection.disconnect(); }
                            ui.post(() -> forgetLocally(target.optString("deviceId")));
                        } catch (Exception e) { ui.post(() -> { server = target; showRoles(); toast(safeMessage(e)); }); }
                    });
                }).show();
    }

    private void forgetLocally(String id) {
        stopGlobalEvents();
        for (int i = savedServers.length() - 1; i >= 0; i--) {
            JSONObject item = savedServers.optJSONObject(i);
            if (item != null && id.equals(item.optString("deviceId"))) savedServers.remove(i);
        }
        try { secureStore.write(savedServers); }
        catch (Exception e) { toast(safeMessage(e)); }
        server = null; showServers();
    }

    private void upsertServer(JSONObject item) throws Exception {
        String orig = item.getString("origin");
        for (int i = savedServers.length() - 1; i >= 0; i--) if (orig.equals(savedServers.optJSONObject(i).optString("origin"))) savedServers.remove(i);
        savedServers.put(item); secureStore.write(savedServers);
    }

    private JSONObject get(JSONObject target, String endpoint) throws Exception {
        HttpURLConnection connection = openConnection(target, endpoint);
        try { configure(connection, target, "GET", null); int status = connection.getResponseCode(); if (status < 200 || status >= 300) throw responseError(connection, status); return parseJson(connection.getInputStream()); }
        finally { connection.disconnect(); }
    }

    private JSONObject post(JSONObject target, String endpoint, JSONObject body) throws Exception {
        HttpURLConnection connection = openConnection(target, endpoint);
        try { configure(connection, target, "POST", body); int status = connection.getResponseCode(); if (status < 200 || status >= 300) throw responseError(connection, status); return parseJson(connection.getInputStream()); }
        finally { connection.disconnect(); }
    }

    private HttpURLConnection openConnection(JSONObject target, String endpoint) throws Exception {
        URL url = new URL(origin(target) + path(endpoint));
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        configureSslIfPinned(connection, target);
        return connection;
    }

    private void configureSslIfPinned(HttpURLConnection connection, JSONObject target) throws Exception {
        if (!(connection instanceof HttpsURLConnection)) return;
        String pinned = normalizeHex(target.optString("cert256", ""));
        if (pinned.isEmpty()) return;
        final String expectedHex = pinned;
        SSLContext ctx = SSLContext.getInstance("TLS");
        ctx.init(null, new TrustManager[]{new X509TrustManager() {
            @Override public void checkClientTrusted(X509Certificate[] chain, String authType) {}
            @Override public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                if (chain == null || chain.length == 0) throw new CertificateException("Empty certificate chain");
                try {
                    byte[] digest = MessageDigest.getInstance("SHA-256").digest(chain[0].getEncoded());
                    String gotHex = toHex(digest);
                    if (!MessageDigest.isEqual(gotHex.getBytes(StandardCharsets.US_ASCII), expectedHex.getBytes(StandardCharsets.US_ASCII))) {
                        throw new CertificateException("Pinned TLS SHA-256 fingerprint mismatch");
                    }
                } catch (CertificateException ce) {
                    throw ce;
                } catch (Exception e) {
                    throw new CertificateException("TLS pin verification failed", e);
                }
            }
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
        }}, null);
        HttpsURLConnection https = (HttpsURLConnection) connection;
        SSLSocketFactory factory = ctx.getSocketFactory();
        https.setSSLSocketFactory(factory);
        HostnameVerifier verifier = (hostname, session) -> {
            try {
                java.security.cert.Certificate[] certs = session.getPeerCertificates();
                if (certs.length > 0 && certs[0] instanceof X509Certificate) {
                    byte[] digest = MessageDigest.getInstance("SHA-256").digest(certs[0].getEncoded());
                    return expectedHex.equals(toHex(digest));
                }
            } catch (Exception ignored) {}
            return false;
        };
        https.setHostnameVerifier(verifier);
    }

    /**
     * Pairing check code (核对码), the same derivation as src/auth.ts pairCheckCode: SHA-256 of
     * "crane-pair-check|CODE|CERT" (code letters and digits only, certificate hex only, both upper case),
     * first eight hex digits as XXXX-XXXX. Not a secret.
     */
    static String pairCheckCode(String code, String cert256) {
        try {
            String norm = (code == null ? "" : code).replaceAll("[^0-9A-Za-z]", "").toUpperCase(Locale.ROOT);
            String tls = (cert256 == null ? "" : cert256).replaceAll("[^0-9A-Fa-f]", "").toUpperCase(Locale.ROOT);
            byte[] h = MessageDigest.getInstance("SHA-256").digest(("crane-pair-check|" + norm + "|" + tls).getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (int i = 0; i < 4; i++) hex.append(String.format(Locale.ROOT, "%02X", h[i] & 0xff));
            return hex.substring(0, 4) + "-" + hex.substring(4, 8);
        } catch (Exception e) {
            return "";
        }
    }

    /** After pairing: show the check code to compare with the computer; a mismatch says so plainly. */
    private void showPairCheck(String check, boolean mismatch) {
        if (check == null || check.isEmpty()) return;
        String body = mismatch
                ? tr("核对码 " + check + "\n\n手机算出的核对码与电脑返回的不一致。请在电脑「设置 › 设备与局域网接入」里吊销这台手机，再重新配对。", "Check code " + check + "\n\nThe code this phone derived does not match the one the computer sent. Revoke this phone in Settings -> 设备与局域网接入 (Devices & LAN access) on the computer, then pair again.")
                : tr("核对码 " + check + "\n\n应与电脑上配对码下方显示的一致。不一致就在电脑上吊销这台手机。", "Check code " + check + "\n\nIt should match the one under the pairing code on your computer. If it does not, revoke this phone on the computer.");
        new AlertDialog.Builder(this)
                .setTitle(mismatch ? tr("核对码不一致", "Check codes differ") : tr("已配对", "Paired"))
                .setMessage(body)
                .setPositiveButton(mismatch ? tr("知道了", "OK") : tr("一致", "They match"), null)
                .show();
    }

    private static String normalizeHex(String raw) {
        if (raw == null) return "";
        return raw.replace(":", "").replace(" ", "").trim().toUpperCase(Locale.ROOT);
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format(Locale.ROOT, "%02X", b));
        return sb.toString();
    }

    private void configure(HttpURLConnection connection, JSONObject target, String method, JSONObject body) throws Exception {
        connection.setRequestMethod(method); connection.setConnectTimeout(8000); connection.setReadTimeout(20_000);
        connection.setInstanceFollowRedirects(false); connection.setUseCaches(false);
        String auth = token(target); if (auth != null && !auth.isEmpty()) connection.setRequestProperty("Authorization", "Bearer " + auth);
        connection.setRequestProperty("Accept", "application/json, text/event-stream");
        if (body != null) {
            byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
            connection.setDoOutput(true); connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            connection.setFixedLengthStreamingMode(bytes.length);
            try (OutputStream out = connection.getOutputStream()) { out.write(bytes); }
        }
    }

    private JSONObject parseJson(InputStream input) throws Exception {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (InputStream in = input) { byte[] buffer = new byte[8192]; int n; while ((n = in.read(buffer)) >= 0) { if (out.size() + n > 3_000_000) throw new java.io.IOException("Server response is too large"); out.write(buffer, 0, n); } }
        String text = out.toString("UTF-8");
        if (text.startsWith("[")) return new JSONObject().put("_array", new JSONArray(text));
        return new JSONObject(text.isEmpty() ? "{}" : text);
    }

    private Exception responseError(HttpURLConnection connection, int status) {
        try { JSONObject e = parseJson(connection.getErrorStream()); return new java.io.IOException(e.optString("error", "Crane returned HTTP " + status)); }
        catch (Exception ignored) { return new java.io.IOException("Crane returned HTTP " + status); }
    }

    private String validateOrigin(String raw) throws Exception {
        URI uri = new URI(raw.trim()).normalize();
        if (uri.getUserInfo() != null || uri.getQuery() != null || uri.getFragment() != null || uri.getPath() != null && !uri.getPath().isEmpty() && !"/".equals(uri.getPath()))
            throw new IllegalArgumentException(tr("请仅填写服务器 Origin（不要附带路径、账号或参数）。", "Enter a server origin only, without a path, credentials, query, or fragment."));
        String scheme = uri.getScheme(); String host = uri.getHost();
        if (host == null || !("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)))
            throw new IllegalArgumentException(tr("地址必须以 http:// 或 https:// 开头。", "Server URL must start with http:// or https://."));
        if ("http".equalsIgnoreCase(scheme)) {
            boolean local = "localhost".equalsIgnoreCase(host);
            String addressHost = host.startsWith("[") && host.endsWith("]") ? host.substring(1, host.length() - 1) : host;
            boolean numeric = addressHost.indexOf(':') >= 0 || addressHost.matches("[0-9.]+");
            if (!local && !numeric) throw new IllegalArgumentException(tr("明文 HTTP 仅允许使用私网 IP（如 192.168.x.x 或 Tailscale 100.64+），公网域名请使用 HTTPS。", "For HTTP, enter a private LAN or Tailscale IP. Use HTTPS for hostnames."));
            try {
                InetAddress address = InetAddress.getByName(addressHost);
                local |= address.isLoopbackAddress() || address.isSiteLocalAddress() || address.isLinkLocalAddress();
                byte[] addrBytes = address.getAddress();
                if (addrBytes.length == 4) {
                    int b0 = addrBytes[0] & 0xFF, b1 = addrBytes[1] & 0xFF;
                    if (b0 == 100 && b1 >= 64 && b1 <= 127) local = true; // Tailscale / WireGuard CGNAT (100.64.0.0/10)
                }
                if (address.isAnyLocalAddress() || address.isMulticastAddress()) local = false;
            } catch (Exception ignored) {}
            if (!local) throw new IllegalArgumentException(tr("明文 HTTP 仅允许局域网或 Tailscale 私网地址，公网连接请使用 HTTPS。", "HTTP is restricted to private LAN or Tailscale CGNAT addresses. Use HTTPS for public servers."));
        }
        int port = uri.getPort();
        return scheme.toLowerCase(Locale.ROOT) + "://" + host + (port >= 0 ? ":" + port : "") + "/";
    }

    private String origin(JSONObject item) throws Exception { return validateOrigin(item.getString("origin")); }
    private String token(JSONObject item) { String token = item.optString("token", ""); return token.isEmpty() ? null : token; }
    private String path(String value) { return value.startsWith("/") ? value : "/" + value; }
    private String text(JSONObject obj, String key, String fallback) { String value = obj == null ? null : obj.optString(key, fallback); return value == null || value.trim().isEmpty() || "null".equals(value) ? fallback : value; }
    private String safeMessage(Exception e) { return e == null || e.getMessage() == null ? tr("连接失败，请检查地址和网络。", "Connection failed. Check the URL and your network.") : e.getMessage(); }

    private void beginScreen(String title, String subtitle) { beginScreen(title, subtitle, true); }

    private void beginScreen(String title, String subtitle, boolean scrollable) {
        screenGeneration++; stopStream();
        root = new LinearLayout(this); root.setOrientation(LinearLayout.VERTICAL); root.setBackgroundColor(cBg()); root.setPadding(dp(16), dp(18), dp(16), dp(14));
        root.addView(textView(title, 22, cInk(), true));
        if (subtitle != null && !subtitle.isEmpty()) root.addView(textView(subtitle, 13, cMuted(), false));
        content = new LinearLayout(this); content.setOrientation(LinearLayout.VERTICAL); content.setPadding(0, dp(10), 0, dp(10));
        if (scrollable) {
            ScrollView page = new ScrollView(this); page.addView(content); root.addView(page, new LinearLayout.LayoutParams(-1, 0, 1f));
        } else root.addView(content, new LinearLayout.LayoutParams(-1, 0, 1f));
        setContentView(root);
    }

    private ScrollView wrapScroll(View inner) { ScrollView sv = new ScrollView(this); sv.addView(inner); return sv; }
    private void showBusy(String message) { beginScreen("Crane", message); addText(content, message, 15, cMuted(), false); }
    private void showStatus(String message, boolean error) { if (statusLine != null) { statusLine.setText(message); statusLine.setTextColor(error ? cAccent() : cMuted()); } else if (content != null) addText(content, message, 13, error ? cAccent() : cMuted(), false); }
    private void showFatal(String message) { new AlertDialog.Builder(this).setTitle("Crane").setMessage(message).setPositiveButton(tr("关闭", "Close"), (d, w) -> finish()).show(); }

    private EditText field(String hint, String value) {
        EditText edit = new EditText(this); edit.setSingleLine(false); edit.setTextSize(14); edit.setTextColor(cInk()); edit.setHintTextColor(cMuted()); edit.setHint(hint);
        edit.setPadding(dp(10), dp(8), dp(10), dp(8)); edit.setBackground(roundRect(cSurface(), cBorder()));
        if (value != null) edit.setText(value);
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, -2); p.bottomMargin = dp(8); edit.setLayoutParams(p); return edit;
    }

    private TextView addText(LinearLayout parent, String value, int size, int color, boolean bold) {
        TextView view = textView(value, size, color, bold); view.setPadding(0, dp(4), 0, dp(4)); parent.addView(view); return view;
    }

    private TextView textView(String value, int size, int color, boolean bold) {
        TextView t = new TextView(this); t.setText(value == null ? "" : value); t.setTextSize(size); t.setTextColor(color); t.setLineSpacing(dp(2), 1f);
        if (bold) t.setTypeface(Typeface.DEFAULT, Typeface.BOLD); return t;
    }

    private void addButton(LinearLayout parent, String label, Runnable action, boolean primary) {
        Button b = button(label, primary); b.setOnClickListener(v -> action.run()); parent.addView(b, spaced());
    }

    private Button button(String label, boolean primary) {
        Button b = new Button(this); b.setText(label); b.setAllCaps(false); b.setTextSize(13); b.setTextColor(primary ? 0xFFFFFFFF : cInk());
        b.setBackground(roundRect(primary ? cAccent() : cSurface(), primary ? cAccent() : cBorder())); return b;
    }

    private void addCard(LinearLayout parent, String title, String detail, String action, Runnable click) {
        LinearLayout card = new LinearLayout(this); card.setOrientation(LinearLayout.VERTICAL); card.setPadding(dp(12), dp(10), dp(12), dp(10)); card.setBackground(roundRect(cSurface(), cBorder()));
        card.addView(textView(title, 16, cInk(), true)); if (detail != null && !detail.isEmpty()) card.addView(textView(detail, 13, cMuted(), false));
        Button b = button(action, true); b.setOnClickListener(v -> click.run()); card.addView(b); parent.addView(card, spaced());
    }

    private LinearLayout.LayoutParams spaced() { LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(-1, -2); p.bottomMargin = dp(8); return p; }
    private int dp(int value) { return (int) (value * getResources().getDisplayMetrics().density + 0.5f); }
    private android.graphics.drawable.GradientDrawable roundRect(int fill, int stroke) {
        android.graphics.drawable.GradientDrawable d = new android.graphics.drawable.GradientDrawable(); d.setColor(fill); d.setCornerRadius(dp(8)); d.setStroke(dp(1), stroke); return d;
    }
    private void scrollChat() { if (chatScroll != null) chatScroll.post(() -> chatScroll.fullScroll(View.FOCUS_DOWN)); }
    private void hideKeyboard(View view) { try { ((InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(view.getWindowToken(), 0); } catch (Exception ignored) {} }
    private void toast(String message) { Toast.makeText(this, message, Toast.LENGTH_LONG).show(); }

    private void stopStream() {
        streamActive = false;
        HttpURLConnection c = liveStream; liveStream = null;
        if (c != null) c.disconnect();
    }
}
