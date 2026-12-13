package ai.crane.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.crane.core.ServerRecord
import ai.crane.core.bool
import ai.crane.core.int
import ai.crane.core.isBlankCard
import ai.crane.core.isVideoDirector
import ai.crane.core.long
import ai.crane.core.obj
import ai.crane.core.pickQuickRole
import ai.crane.core.str
import ai.crane.core.string
import kotlinx.serialization.json.JsonObject

@Composable
fun ScreenHeader(title: String, subtitle: String? = null, onBack: (() -> Unit)? = null, actions: @Composable () -> Unit = {}) {
    Row(Modifier.fillMaxWidth().padding(start = 4.dp, end = 8.dp, top = 8.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        if (onBack != null) TextButton(onClick = onBack, modifier = Modifier.testTag("back")) { CraneGlyph(Glyph.Back); Text(tr("返回", "Back"), fontSize = 14.sp) }
        Column(Modifier.weight(1f).padding(start = if (onBack == null) 12.dp else 0.dp)) {
            Text(title, fontSize = 22.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
            if (!subtitle.isNullOrEmpty()) Muted(subtitle, size = 13)
        }
        actions()
    }
}

/** 安全存储读不开：不覆盖、不自动清空。只有「重新配对（清除旧数据）」与「退出」。 */
@Composable
fun RecoveryScreen(model: AppModel, reason: String) {
    var confirm by remember { mutableStateOf(false) }
    val activity = LocalContext.current as? android.app.Activity
    Column(Modifier.fillMaxSize().padding(20.dp).testTag("recovery")) {
        Text(tr("安全存储无法读取", "Secure storage can't be read"), fontSize = 22.sp, fontWeight = FontWeight.SemiBold)
        Gap(12)
        Text(tr("手机上保存的配对数据现在解不开（$reason）。数据没有被修改，也不会被自动清除；可能是系统的密钥库暂时出错，重启手机后再打开试试。", "The pairing data saved on this phone can't be decrypted right now ($reason). Nothing was changed or deleted; the system keystore may be temporarily failing — try again after restarting the phone."))
        Gap(8)
        Muted(tr("如果确定不要了，可以清除这份旧数据后重新配对（电脑上的旧授权请到「设置 › 设备与局域网接入」里吊销）。", "If you are sure, clear the old data and pair again (revoke the old access on the computer under Settings › Devices & LAN access)."))
        Gap(20)
        Button(onClick = { confirm = true }, modifier = Modifier.fillMaxWidth().testTag("recovery_repair")) { Text(tr("重新配对（清除旧数据）", "Pair again (clear old data)")) }
        Gap()
        OutlinedButton(onClick = { activity?.finish() }, modifier = Modifier.fillMaxWidth().testTag("recovery_exit")) { Text(tr("退出", "Exit")) }
    }
    if (confirm) AlertDialog(
        onDismissRequest = { confirm = false },
        title = { Text(tr("清除旧数据？", "Clear old data?")) },
        text = { Text(tr("会删除这台手机上保存的全部配对记录，无法恢复。", "This deletes every pairing saved on this phone and can't be undone.")) },
        confirmButton = { TextButton(onClick = { confirm = false; model.clearUnreadableStore() }, modifier = Modifier.testTag("recovery_confirm")) { Text(tr("清除旧数据", "Clear old data")) } },
        dismissButton = { TextButton(onClick = { confirm = false }) { Text(tr("取消", "Cancel")) } },
    )
}

@Composable
fun ServersScreen(model: AppModel) {
    val ctx = LocalContext.current
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        ScreenHeader("Crane", tr("连接属于你的电脑与工作流", "Your own computers & agent workspace")) {
            TextButton(onClick = { UiPrefs.zh = !UiPrefs.zh; UiPrefs.save(ctx) }, modifier = Modifier.testTag("toggle_lang")) { Text(tr("English", "中文")) }
            TextButton(onClick = { UiPrefs.dark = !(UiPrefs.dark ?: false); UiPrefs.save(ctx) }, modifier = Modifier.testTag("toggle_theme")) { Text(if (UiPrefs.dark == true) tr("浅色", "Light") else tr("深色", "Dark")) }
        }
        Muted(tr("在电脑端的 Crane 客户端或命令行开启手机接入后，扫码或输入配对码即可向电脑下达任务、实时同步对话与控制视频制作。", "Pair with your computer over LAN, Tailscale VPN, or HTTPS to dispatch commands, monitor runs live, and review videos."), size = 14)
        Gap(12)
        Button(onClick = { model.push(Screen.Pair()) }, modifier = Modifier.fillMaxWidth().testTag("pair_open")) { Text(tr("扫码 / 输入配对码连接电脑", "Pair with QR / code")) }
        Gap(12)
        val list = model.servers
        if (list.isEmpty()) Muted(tr("还没有已配对电脑。请在电脑端打开「设置 › 设备与局域网接入」生成二维码并用手机相机扫描。", "No paired computers yet. Open Settings -> 设备与局域网接入 (Devices & LAN access) on your computer and scan the pairing QR."), size = 14)
        LazyColumn(Modifier.weight(1f)) {
            items(list, key = { it.deviceId + it.origin }) { r ->
                var sub = r.origin
                if (r.cert256.isNotEmpty()) sub += " · TLS Pinned"
                if (r.addresses.isNotEmpty()) sub += tr(" · 备选地址 ${r.addresses.size} 个", " · ${r.addresses.size} fallback address(es)")
                ListCard(r.name, sub, trailing = tr("连接", "Connect"), tag = "server_" + r.deviceId) { model.connect(r) }
            }
        }
    }
}

@Composable
fun PairScreen(model: AppModel, s: Screen.Pair) {
    var origin by remember(s) { mutableStateOf(s.origin ?: "") }
    var code by remember(s) { mutableStateOf(s.code ?: "") }
    var cert by remember(s) { mutableStateOf(s.cert ?: "") }
    var name by remember(s) { mutableStateOf("Android phone") }
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp).verticalScroll(rememberScrollState())) {
        ScreenHeader(tr("连接电脑", "Connect your computer"), tr("一次性配对码 2 分钟内有效；令牌将加密保存在 Android Keystore。", "Pairing code expires in two minutes; the token stays encrypted in Android Keystore."), onBack = { model.back() })
        OutlinedTextField(origin, { origin = it }, Modifier.fillMaxWidth().testTag("pair_origin"), label = { Text(tr("服务器地址，如 http://192.168.x.x:7788 或 Tailscale 100.x", "http://192.168.x.x:7788, http://100.x.x.x:7788, or https://...")) }, singleLine = true)
        OutlinedTextField(code, { code = it }, Modifier.fillMaxWidth().testTag("pair_code"), label = { Text(tr("一次性配对码", "One-time pairing code")) }, singleLine = true)
        OutlinedTextField(cert, { cert = it }, Modifier.fillMaxWidth().testTag("pair_cert"), label = { Text(tr("TLS SHA-256 指纹（可选，使用 --tls 时填）", "TLS SHA-256 fingerprint (optional, for --tls)")) }, singleLine = true)
        OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth().testTag("pair_name"), label = { Text(tr("设备名称（可选）", "Phone name (optional)")) }, singleLine = true)
        s.error?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(vertical = 8.dp).testTag("pair_error")) }
        Gap(12)
        Button(onClick = { model.pair(origin.trim(), code.trim(), cert.trim(), name.trim()) }, modifier = Modifier.fillMaxWidth().testTag("pair_submit")) { Text(tr("配对并连接", "Pair this phone")) }
    }
}

@Composable
fun HomeScreen(model: AppModel, s: Screen.Home) {
    val server = model.server ?: return
    var tab by remember(s.tab) { mutableIntStateOf(s.tab) }
    Column(Modifier.fillMaxSize()) {
        ScreenHeader(server.name, model.api?.client?.activeOrigin ?: server.origin, onBack = { model.back() })
        if (model.revoked) Text(tr("此手机授权已失效，请重新配对。", "This phone was revoked. Pair it again to reconnect."), color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(horizontal = 16.dp))
        if (model.pendingApprovals > 0) ApprovalBanner(model)
        Column(Modifier.weight(1f).padding(horizontal = 16.dp)) {
            when (tab) {
                0 -> ThreadsTab(model) { tab = it; model.setHomeTab(it) }
                1 -> RolesTab(model)
                2 -> PoolTab(model)
                else -> SettingsTab(model, server)
            }
        }
        NavigationBar {
            val icons = listOf(Glyph.Chats, Glyph.Roles, Glyph.Pool, Glyph.Settings)
            val tabs = listOf(tr("会话", "Chats"), tr("角色", "Roles"), tr("号池", "Pool"), tr("设置", "Settings"))
            tabs.forEachIndexed { i, label ->
                NavigationBarItem(selected = tab == i, onClick = { tab = i; model.setHomeTab(i) }, icon = { CraneGlyph(icons[i], side = 22) }, label = { Text(label) }, modifier = Modifier.testTag("tab_$i"))
            }
        }
    }
}

@Composable
private fun ApprovalBanner(model: AppModel) {
    var open by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).testTag("approval_banner"), verticalAlignment = Alignment.CenterVertically) {
        Text(tr("${model.pendingApprovals} 项待你批准", "${model.pendingApprovals} pending approval(s)"), color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
        SmallButton(tr("立即查看", "Review")) { open = true }
    }
    if (open) PendingApprovalsDialog(model) { open = false }
}

@Composable
fun PendingApprovalsDialog(model: AppModel, onClose: () -> Unit) {
    var list by remember { mutableStateOf<List<JsonObject>?>(null) }
    LaunchedEffect(Unit) { model.exec({ it.approvals() }) { list = it } }
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(tr("待你批准", "Needs your approval") + (list?.let { " (${it.size})" } ?: "")) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                val l = list
                if (l == null) Muted(tr("正在读取…", "Loading…"))
                else if (l.isEmpty()) Muted(tr("当前没有待批准请求。", "No pending approvals."))
                else l.forEach { p ->
                    val reqId = p.str("requestId") ?: p.str("id") ?: return@forEach
                    val kind = p.str("kind") ?: "tool"
                    val call = p.obj("call")
                    Text((p.str("roleId") ?: "role") + " · " + (if (kind == "plan") tr("执行计划", "Plan") else call?.str("name") ?: "Tool"), color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.SemiBold)
                    call?.obj("args")?.let { Text(it.toString(), fontSize = 12.sp, maxLines = 4) }
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        SmallButton(tr("拒绝", "Deny")) { model.exec({ it.decide(reqId, false, "once") }) { model.refreshApprovals(); onClose() } }
                        SmallButton(tr("仅此次", "Once")) { model.exec({ it.decide(reqId, true, "once", if (kind == "plan") "act" else null) }) { model.refreshApprovals(); onClose() } }
                    }
                    Gap()
                }
            }
        },
        confirmButton = { TextButton(onClick = onClose) { Text(tr("关闭", "Close")) } },
    )
}

/** 统一会话列表（/api/threads）：dm + 群聊，置顶在前；搜索、置顶、已处理。 */
@Composable
private fun ThreadsTab(model: AppModel, goTab: (Int) -> Unit) {
    var list by remember { mutableStateOf<List<JsonObject>?>(null) }
    var query by remember { mutableStateOf("") }
    var showSettled by remember { mutableStateOf(false) }
    var menu by remember { mutableStateOf<JsonObject?>(null) }
    val tick = model.threadsTick
    LaunchedEffect(tick) { model.exec({ it.threads() }) { list = it } }
    Column {
        OutlinedTextField(query, { query = it }, Modifier.fillMaxWidth().testTag("threads_search"), placeholder = { Text(tr("搜索会话", "Search conversations")) }, singleLine = true)
        Row(Modifier.padding(vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Chip(tr("显示已处理", "Show settled"), showSettled) { showSettled = !showSettled }
        }
        val l = list
        FirstRunCard(model, l, goTab)
        if (l == null) Muted(tr("正在加载…", "Loading…"))
        else {
            val q = query.trim().lowercase()
            val shown = l.filter { (showSettled || !it.bool("settled")) && (q.isEmpty() || it.string("title").lowercase().contains(q) || it.string("role").lowercase().contains(q)) }
                .sortedByDescending { if (it.bool("pinned")) 1 else 0 }
            if (shown.isEmpty()) Muted(tr("没有会话。可以在「角色」里新建。", "No conversations. Start one under Roles."))
            LazyColumn(Modifier.fillMaxSize().testTag("threads_list")) {
                items(shown, key = { it.string("key") }) { t ->
                    val room = t.str("kind") == "room"
                    val bits = ArrayList<String>()
                    if (t.bool("pinned")) bits.add(tr("置顶", "Pinned"))
                    bits.add(if (room) tr("群聊", "Room") else t.string("role"))
                    if (t.bool("running")) bits.add(tr("执行中", "Running"))
                    val pend = t.int("pendingApprovals")
                    if (pend > 0) bits.add(tr("$pend 项待批准", "$pend pending"))
                    androidx.compose.foundation.layout.Box {
                        ListCard(t.string("title").ifEmpty { t.string("id") }, bits.joinToString(" · "), actionSpace = true, tag = "thread_" + t.string("key").replace('/', '_')) {
                            if (room) model.push(Screen.Room(t.string("id"), t.string("title")))
                            else model.push(Screen.Chat(t.string("role"), t.string("id"), t.string("title").ifEmpty { t.string("id") }, t.string("role")))
                        }
                        IconButton(onClick = { menu = t }, modifier = Modifier.align(Alignment.CenterEnd)) {
                            val title = t.string("title").ifEmpty { t.string("id") }
                            CraneGlyph(Glyph.More, tr("$title 的更多操作", "More actions for $title"), side = 20)
                        }
                    }
                }
            }
        }
    }
    menu?.let { t ->
        val key = t.string("key")
        AlertDialog(
            onDismissRequest = { menu = null },
            title = { Text(t.string("title")) },
            text = {
                Column {
                    TextButton(onClick = { menu = null; model.exec({ it.setThreadFlags(key, pinned = !t.bool("pinned")) }) { model.exec({ it.threads() }) { } } }) { Text(if (t.bool("pinned")) tr("取消置顶", "Unpin") else tr("置顶", "Pin")) }
                    TextButton(onClick = { menu = null; model.exec({ it.setThreadFlags(key, settled = !t.bool("settled")) }) { } }) { Text(if (t.bool("settled")) tr("标为未处理", "Mark unsettled") else tr("标为已处理", "Mark settled")) }
                }
            },
            confirmButton = { TextButton(onClick = { menu = null }) { Text(tr("关闭", "Close")) } },
        )
    }
}

@Composable
private fun RolesTab(model: AppModel) {
    var roles by remember { mutableStateOf<List<JsonObject>?>(null) }
    var cmd by remember { mutableStateOf("") }
    LaunchedEffect(Unit) { model.exec({ it.roles() }) { roles = it } }
    LazyColumn(Modifier.fillMaxSize()) {
        item {
            SectionTitle(tr("快捷向电脑下达指令", "Quick command to computer"))
            OutlinedTextField(cmd, { cmd = it }, Modifier.fillMaxWidth().testTag("quick_cmd"), placeholder = { Text(tr("例如：帮我检查当前仓库状态，或一句话拍一段 15 秒短视频…", "e.g. Check workspace git status, or create a 15s Douyin video…")) })
            Gap(6)
            Button(onClick = {
                val text = cmd.trim()
                if (text.isEmpty()) { model.message = tr("请先输入要下达给电脑的指令。", "Enter a command to send first."); return@Button }
                model.busy = tr("正在创建会话并派发指令…", "Creating session and dispatching command…")
                model.exec({ api ->
                    val role = pickQuickRole(api.roles(), text) ?: throw IllegalStateException("No roles configured")
                    val sid = api.createSession(role.string("id")).string("id")
                    api.send(role.string("id"), sid, text, null)
                    Triple(role, sid, text)
                }) { (role, sid, t) ->
                    model.busy = null; cmd = ""
                    model.push(Screen.Chat(role.string("id"), sid, if (t.length > 28) t.take(28) + "…" else t, role.string("name").ifEmpty { role.string("id") }))
                }
            }, modifier = Modifier.fillMaxWidth().testTag("quick_send")) { Text(tr("发送给电脑执行", "Dispatch Command")) }
            Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                SmallButton(tr("视频工作室", "Video Studio"), Modifier.testTag("video_open")) {
                    val d = roles?.firstOrNull { isVideoDirector(it) }
                    if (d == null) model.message = tr("未安装视频导演角色。请重启电脑端 Crane 同步内置视频导演角色后重试。", "No Video Director role is installed. Restart Crane desktop once to receive video-director, then refresh.")
                    else model.push(Screen.Video(d))
                }
                SmallButton(tr("刷新角色", "Refresh")) { model.exec({ it.roles() }) { roles = it } }
            }
            SectionTitle(tr("角色", "Roles"))
        }
        val l = roles
        if (l == null) item { Muted(tr("正在加载角色列表…", "Loading roles…")) }
        else if (l.isEmpty()) item { Muted(tr("这台电脑上还没有配置角色。", "No roles are configured on this computer yet.")) }
        else items(l, key = { it.string("id") }) { role ->
            var title = role.string("name").ifEmpty { role.string("id") }
            if (isBlankCard(role)) title += tr(" · 角色卡留空", " · Blank card")
            ListCard(title, role.str("description") ?: tr("Crane 智能角色", "Crane role"), trailing = tr("打开", "Open"), tag = "role_" + role.string("id")) { model.push(Screen.Sessions(role)) }
        }
        item { BotsSection(model); Gap(24) }
    }
}

@Composable
fun SessionsScreen(model: AppModel, s: Screen.Sessions) {
    val rid = s.role.string("id")
    val roleName = s.role.string("name").ifEmpty { rid }
    var list by remember { mutableStateOf<List<JsonObject>?>(null) }
    var rename by remember { mutableStateOf<JsonObject?>(null) }
    val tick = model.threadsTick
    LaunchedEffect(rid, tick) { model.exec({ it.sessions(rid) }) { list = it } }
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        ScreenHeader(roleName, tr("与电脑端实时同步的对话列表", "Conversations synced live with your PC"), onBack = { model.back() })
        Button(onClick = {
            model.busy = tr("正在新建对话…", "Starting a conversation…")
            model.exec({ it.createSession(rid) }) { r -> model.busy = null; model.push(Screen.Chat(rid, r.string("id"), tr("新对话", "New conversation"), roleName)) }
        }, modifier = Modifier.fillMaxWidth().testTag("session_new")) { Text(tr("新建对话", "New conversation")) }
        Gap()
        val l = list
        if (l == null) Muted(tr("正在加载对话…", "Loading conversations…"))
        else if (l.isEmpty()) Muted(tr("还没有历史对话，点击上方新建即可。", "No conversations yet. Start one above."))
        LazyColumn(Modifier.weight(1f).testTag("sessions_list")) {
            items(l ?: emptyList(), key = { it.string("id") }) { sess ->
                val title = sess.string("title").ifEmpty { sess.string("id") }
                val detail = (if (sess.bool("running")) tr("执行中 · ", "Running · ") else "") + sess.int("pendingApprovals") + tr(" 项待批准", " pending")
                androidx.compose.foundation.layout.Box {
                    ListCard(title, detail, actionSpace = true, tag = "session_" + sess.string("id")) { model.push(Screen.Chat(rid, sess.string("id"), title, roleName)) }
                    IconButton(onClick = { rename = sess }, modifier = Modifier.align(Alignment.CenterEnd)) {
                        CraneGlyph(Glyph.More, tr("$title 的更多操作", "More actions for $title"), side = 20)
                    }
                }
            }
        }
    }
    rename?.let { sess ->
        var t by remember(sess) { mutableStateOf(sess.string("title")) }
        AlertDialog(
            onDismissRequest = { rename = null },
            title = { Text(tr("会话", "Conversation")) },
            text = { OutlinedTextField(t, { t = it }, label = { Text(tr("标题", "Title")) }) },
            confirmButton = { TextButton(onClick = { val sid = sess.string("id"); rename = null; model.exec({ it.renameSession(rid, sid, t.trim()) }) { model.exec({ it.sessions(rid) }) { list = it } } }) { Text(tr("重命名", "Rename")) } },
            dismissButton = { TextButton(onClick = { val sid = sess.string("id"); rename = null; model.exec({ it.deleteSession(rid, sid) }) { model.exec({ it.sessions(rid) }) { list = it } } }) { Text(tr("删除", "Delete"), color = MaterialTheme.colorScheme.error) } },
        )
    }
}

/** 设置：服务器名（revision 乐观锁）、设备列表、连接信息、遗忘 / 吊销。 */
@Composable
private fun SettingsTab(model: AppModel, server: ServerRecord) {
    var settings by remember { mutableStateOf<ai.crane.core.Settings?>(null) }
    var devices by remember { mutableStateOf<List<JsonObject>?>(null) }
    var conn by remember { mutableStateOf<JsonObject?>(null) }
    var serverName by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf<String?>(null) }
    val tick = model.settingsTick
    LaunchedEffect(tick) {
        model.exec({ it.settings() }) { settings = it; serverName = it.value("serverName") ?: "" }
        model.exec({ it.devices() }) { devices = it }
        model.exec({ it.connection() }) { conn = it }
    }
    val ctx = LocalContext.current
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
        SectionTitle(tr("外观", "Appearance"))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Chip("中文", UiPrefs.zh) { UiPrefs.zh = true; UiPrefs.save(ctx) }
            Chip("English", !UiPrefs.zh) { UiPrefs.zh = false; UiPrefs.save(ctx) }
            Chip(tr("深色", "Dark"), UiPrefs.dark == true) { UiPrefs.dark = !(UiPrefs.dark ?: false); UiPrefs.save(ctx) }
        }
        SectionTitle(tr("电脑名称", "Computer name"))
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(serverName, { serverName = it }, Modifier.weight(1f).testTag("settings_server_name"), singleLine = true)
            SmallButton(tr("保存", "Save"), Modifier.padding(start = 6.dp).testTag("settings_save")) {
                val s = settings ?: return@SmallButton
                model.exec({ it.patchSettings(s.revision, kotlinx.serialization.json.JsonObject(mapOf("serverName" to kotlinx.serialization.json.JsonPrimitive(serverName.trim())))) }) { settings = it; model.message = tr("已保存", "Saved") }
            }
        }
        SectionTitle(tr("连接信息", "Connection"))
        conn?.let { c ->
            Text((c.str("serverName") ?: "") + " · " + (if (c.bool("tls")) "HTTPS" else "HTTP") + (if (c.bool("lan")) tr(" · 局域网", " · LAN") else ""), fontSize = 14.sp)
            for (a in (c["addresses"] as? kotlinx.serialization.json.JsonArray) ?: kotlinx.serialization.json.JsonArray(emptyList())) Muted(a.toString().trim('"'))
            c.str("tlsFingerprint256")?.let { Muted("SHA-256 " + it, size = 11) }
        }
        Muted(tr("本机在用：", "Using: ") + (model.api?.client?.activeOrigin ?: server.origin) + if (server.addresses.isNotEmpty()) tr("（主地址连不上时自动换备选地址）", " (falls back to the alternate addresses)") else "", size = 12)
        SectionTitle(tr("已配对设备", "Paired devices"))
        for (d in devices ?: emptyList()) {
            Row(Modifier.fillMaxWidth().padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(d.string("name") + if (d.bool("current")) tr("（本机）", " (this phone)") else "", Modifier.weight(1f), fontSize = 14.sp)
                if (!d.bool("current")) TextButton(onClick = { val id = d.string("id"); model.exec({ it.revokeDevice(id) }) { model.exec({ it.devices() }) { devices = it } } }) { Text(tr("吊销", "Revoke"), color = MaterialTheme.colorScheme.error) }
            }
        }
        SectionTitle(tr("这台手机", "This phone"))
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SmallButton(tr("切换电脑", "Switch PC")) { model.back() }
            SmallButton(tr("遗忘本机", "Forget"), Modifier.testTag("forget")) { confirm = "forget" }
            SmallButton(tr("吊销令牌", "Revoke"), Modifier.testTag("revoke")) { confirm = "revoke" }
        }
        Gap(24)
    }
    confirm?.let { what ->
        AlertDialog(
            onDismissRequest = { confirm = null },
            title = { Text(if (what == "forget") tr("遗忘这台电脑？", "Forget this computer?") else tr("吊销此手机授权？", "Revoke this phone?")) },
            text = { Text(if (what == "forget") tr("仅移除手机端保存的令牌；如需彻底停用请使用「吊销」。", "Removes the saved token from this phone only.") else tr("Crane 将立刻在电脑端失效该令牌并清空手机记录。", "Revokes this device token on the computer and removes it locally.")) },
            confirmButton = { TextButton(onClick = { confirm = null; if (what == "forget") model.forget(server) else model.revoke(server) }, modifier = Modifier.testTag("confirm_$what")) { Text(if (what == "forget") tr("仅遗忘", "Forget") else tr("吊销并遗忘", "Revoke & forget")) } },
            dismissButton = { TextButton(onClick = { confirm = null }) { Text(tr("取消", "Cancel")) } },
        )
    }
}

@Suppress("unused") private fun JsonObject.idOf() = long("id")
