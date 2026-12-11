package ai.crane.android

import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.widget.MediaController
import android.widget.VideoView
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import ai.crane.core.bool
import ai.crane.core.long
import ai.crane.core.obj
import ai.crane.core.objects
import ai.crane.core.str
import ai.crane.core.string
import ai.crane.core.strings
import java.io.File
import kotlinx.serialization.json.JsonObject

// ---------------- 视频工作室 ----------------

@Composable
fun VideoStudioScreen(model: AppModel, s: Screen.Video) {
    val rid = s.director.string("id")
    var projects by remember { mutableStateOf<List<JsonObject>?>(null) }
    var brief by remember { mutableStateOf("") }
    var planning by remember { mutableStateOf(false) }
    LaunchedEffect(rid) { model.exec({ it.videoProjects(rid) }) { projects = it } }
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        ScreenHeader(tr("视频工作室", "Video Studio"), tr("一句话规划、自动化剪辑优化与成片终审", "Planning, auto-edit & final review"), onBack = { model.back() })
        OutlinedTextField(brief, { brief = it }, Modifier.fillMaxWidth().testTag("video_brief"), placeholder = { Text(tr("输入一句话视频创意（如：15秒抖音暖色桌面台灯种草短片）", "One-sentence brief (e.g. 15s cozy desk lamp TikTok video)")) })
        Button(enabled = !planning, onClick = {
            val b = brief.trim()
            if (b.isEmpty()) { model.message = tr("请先输入一句话视频创意。", "Enter a one-sentence brief first."); return@Button }
            planning = true
            model.exec({ it.createVideoProject(rid, b) }) { p -> planning = false; brief = ""; model.push(Screen.VideoProject(s.director, p)) }
        }, modifier = Modifier.fillMaxWidth().padding(top = 6.dp).testTag("video_plan")) { Text(tr("一句话生成分镜企划", "Plan storyboard")) }
        SmallButton(tr("刷新项目", "Refresh"), Modifier.padding(top = 6.dp)) { model.exec({ it.videoProjects(rid) }) { projects = it } }
        val l = projects
        if (l == null) Muted(tr("正在读取项目…", "Loading projects…"))
        else if (l.isEmpty()) Muted(tr("暂无视频项目。可在上方直接一句话企划。", "No projects yet. Create one above with one sentence."))
        LazyColumn(Modifier.weight(1f)) {
            items(l ?: emptyList(), key = { it.string("id") }) { p ->
                val detail = p.string("status") + " · " + p.objects("shots").size + tr(" 镜头 · ", " shot(s) · ") + p.objects("assets").size + tr(" 素材", " asset(s)") + (p.obj("review")?.let { " · " + it.string("status") } ?: "")
                ListCard(p.string("title").ifEmpty { "Video project" }, detail, trailing = tr("剪辑 / 审片", "Edit / Review")) { model.push(Screen.VideoProject(s.director, p)) }
            }
        }
    }
}

@Composable
fun VideoProjectScreen(model: AppModel, s: Screen.VideoProject) {
    val rid = s.director.string("id")
    var project by remember { mutableStateOf(s.project) }
    val pid = project.string("id")
    var notes by remember { mutableStateOf(project.obj("review")?.string("notes") ?: "") }
    var working by remember { mutableStateOf(false) }
    val runAction = { action: String ->
        working = true
        model.message = tr("正在电脑上处理视频…", "Processing video on computer…")
        model.exec({ it.videoAction(rid, pid, action) }) { project = it; working = false }
    }
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp).verticalScroll(rememberScrollState())) {
        ScreenHeader(project.string("title").ifEmpty { "Video project" }, tr("远程触发自动剪辑、优化成片、观看预览并完成人工最终批准。", "Trigger auto-editing, optimization, watch & approve export."), onBack = { model.back() })
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SmallButton(tr("刷新", "Refresh")) { model.exec({ it.videoProject(rid, pid) }) { project = it } }
            SmallButton(tr("自动剪辑渲染", "Auto-Edit & Render"), enabled = !working) { runAction("edit") }
            SmallButton(tr("成片智能优化", "Auto-Optimize"), enabled = !working) { runAction("optimize") }
        }
        Muted(project.string("brief"), Modifier.padding(top = 6.dp), size = 14)
        project.obj("style")?.let { st -> Muted(listOf("platform", "aspectRatio", "preset", "resolution").joinToString(" · ") { st.string(it) }, size = 12) }
        project.obj("diagnostics")?.let { d -> Muted(tr("成片诊断：", "Diagnostics: ") + d.string("assetId") + (d.strings("recommendations").firstOrNull()?.let { " · $it" } ?: ""), size = 12) }
        project.obj("review")?.let { r -> Muted(tr("审核状态：", "Review: ") + r.string("status") + (r.str("notes")?.takeIf { it.isNotEmpty() }?.let { " · $it" } ?: ""), size = 13) }
        OutlinedTextField(notes, { notes = it }, Modifier.fillMaxWidth().padding(vertical = 6.dp), placeholder = { Text(tr("审片备注 / 修改意见（可选）", "Review notes (optional)")) })
        val assets = project.objects("assets").filter { it.str("kind") == "video" || it.str("kind") == "image" }
        if (assets.isEmpty()) Muted(tr("尚无可播放资产。请先运行自动剪辑或让导演生成素材。", "No generated assets yet."))
        for (a in assets) {
            val aid = a.string("id")
            val isVideo = a.str("kind") == "video"
            Column(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
                Text((if (isVideo) tr("视频 · ", "Video · ") else tr("图片 · ", "Image · ")) + aid + " · " + a.string("role") + " · " + ((a.long("size") ?: 0) / 1024) + " KB", fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                val endpoint = model.api?.videoAssetPath(rid, pid, aid) ?: ""
                if (isVideo) {
                    VideoAsset(model, aid, endpoint)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        SmallButton(tr("已完整观看并批准导出", "Watched · approve export")) { model.exec({ it.videoReview(rid, pid, aid, true, notes) }) { project = it } }
                        SmallButton(tr("需要修改", "Request changes")) { model.exec({ it.videoReview(rid, pid, aid, false, notes) }) { project = it } }
                    }
                } else ImageAsset(model, endpoint)
            }
        }
        if (assets.none { it.str("kind") == "video" }) Muted(tr("至少生成或剪辑出一个视频片段后才能批准导出。", "Render or generate at least one video clip before approving export."), size = 13)
        Gap(24)
    }
}

/** 视频播放：带 Bearer 头直连；钉扎证书时 MediaPlayer 不走我们的 TLS 校验，先下载到缓存再播。 */
@Composable
private fun VideoAsset(model: AppModel, aid: String, endpoint: String) {
    val context = LocalContext.current
    val server = model.server ?: return
    var local by remember(endpoint) { mutableStateOf<File?>(null) }
    LaunchedEffect(endpoint) {
        if (server.cert256.isNotEmpty()) model.exec({ api ->
            val bytes = api.client.bytes(endpoint, 80 * 1024 * 1024)
            File(context.cacheDir, aid.replace(Regex("[^a-zA-Z0-9_-]"), "") + ".mp4").also { it.writeBytes(bytes) }
        }) { local = it }
    }
    AndroidView(factory = { ctx ->
        VideoView(ctx).apply { val mc = MediaController(ctx); mc.setAnchorView(this); setMediaController(mc) }
    }, update = { v ->
        val f = local
        if (server.cert256.isEmpty()) {
            val origin = model.api?.client?.activeOrigin ?: server.origin
            v.setVideoURI(Uri.parse(origin.trimEnd('/') + endpoint), mapOf("Authorization" to "Bearer " + server.token))
        } else if (f != null) v.setVideoPath(f.absolutePath)
    }, modifier = Modifier.fillMaxWidth().height(240.dp))
}

@Composable
private fun ImageAsset(model: AppModel, endpoint: String) {
    var img by remember(endpoint) { mutableStateOf<ImageBitmap?>(null) }
    LaunchedEffect(endpoint) { model.exec({ api -> val b = api.client.bytes(endpoint, 30 * 1024 * 1024); BitmapFactory.decodeByteArray(b, 0, b.size)?.asImageBitmap() }) { img = it } }
    img?.let { Image(it, contentDescription = null, contentScale = ContentScale.Fit, modifier = Modifier.fillMaxWidth().height(220.dp)) }
}

// ---------------- 群聊房间 ----------------

@Composable
fun RoomScreen(model: AppModel, s: Screen.Room) {
    var entries by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var running by remember { mutableStateOf(false) }
    var draft by remember { mutableStateOf("") }
    var tick by remember { mutableIntStateOf(0) }
    val listState = rememberLazyListState()
    LaunchedEffect(s.id, tick, model.threadsTick) { model.exec({ it.roomEntries(s.id) }) { r -> entries = r.objects("entries"); running = r.bool("running") } }
    Column(Modifier.fillMaxSize()) {
        ScreenHeader(s.title.ifEmpty { tr("群聊", "Room") }, if (running) tr("有成员正在发言…", "A member is speaking…") else null, onBack = { model.back() })
        LazyColumn(Modifier.weight(1f).padding(horizontal = 12.dp), state = listState, reverseLayout = true) {
            items(entries.reversed(), key = { (it.long("id") ?: it.hashCode().toLong()).toString() + it.string("from") }) { e ->
                Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                    Muted(e.string("from"), size = 12)
                    Text(e.string("text"), fontSize = 15.sp)
                }
            }
        }
        Row(Modifier.fillMaxWidth().padding(8.dp)) {
            OutlinedTextField(draft, { draft = it }, Modifier.weight(1f).testTag("room_composer"), placeholder = { Text(tr("在群里说点什么…（@成员 可点名）", "Say something… (@member to address)")) })
            Column(Modifier.padding(start = 6.dp)) {
                Button(onClick = { val t = draft.trim(); if (t.isNotEmpty()) { draft = ""; model.exec({ it.postRoom(s.id, t) }) { tick++ } } }, modifier = Modifier.testTag("room_send")) { Text(tr("发送", "Send")) }
                if (running) SmallButton(tr("停止", "Stop")) { model.exec({ it.cancelRoom(s.id) }) { tick++ } }
            }
        }
    }
}

// ---------------- 网页 Bot ----------------

/**
 * 网页 Bot 的页面本身就是网页，只有这里用 WebView，并且放在独立进程里（每种代理配置一个进程槽，见 BotWebActivity）。
 * 带专用代理的 Bot：Core 目前只把代理配置给桌面壳（/desktop-proxy 对手机回 403），为了不直连泄露，手机端不打开（fail-closed）。
 */
@Composable
fun WebBotScreen(model: AppModel, s: Screen.WebBot) {
    val context = LocalContext.current
    val bot = s.bot
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp)) {
        ScreenHeader(bot.string("name").ifEmpty { bot.string("id") }, bot.string("url"), onBack = { model.back() })
        val proxied = bot.bool("hasProxy") || bot.bool("proxyProtected")
        if (proxied) {
            Text(tr("这个 Bot 走专用代理。电脑上的 Crane 目前只把代理配置交给桌面客户端，手机拿不到；为避免绕过代理直连，这里不打开。", "This bot uses a dedicated proxy. Crane only hands proxy settings to the desktop app today, so the phone can't get them; to avoid connecting around the proxy, it won't open here."), color = MaterialTheme.colorScheme.error)
        } else {
            Button(onClick = {
                context.startActivity(BotWebActivity.intent(context, slot = 0, url = bot.string("url"), proxyRule = null, user = null, pass = null, title = bot.string("name")))
            }, modifier = Modifier.fillMaxWidth().testTag("webbot_open")) { Text(tr("打开 Bot 网页", "Open bot page")) }
        }
    }
}

@Composable
fun BotsSection(model: AppModel) {
    var bots by remember { mutableStateOf<List<JsonObject>?>(null) }
    LaunchedEffect(Unit) { model.exec({ it.bots() }) { bots = it } }
    SectionTitle(tr("Bot", "Bots"))
    val l = bots
    if (l == null) Muted(tr("正在读取…", "Loading…"))
    else if (l.isEmpty()) Muted(tr("还没有 Bot。", "No bots yet."))
    else l.forEach { b -> ListCard(b.string("name").ifEmpty { b.string("id") }, (b.str("transport") ?: "") + (if (b.bool("hasProxy")) tr(" · 专用代理", " · dedicated proxy") else "")) {
        if (b.str("transport") == "webview") model.push(Screen.WebBot(b)) else model.message = tr("这个 Bot 在群聊里使用。", "Use this bot from a room.")
    } }
}

@Suppress("unused") private fun openExternal(context: android.content.Context, url: String) = context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))

@Suppress("unused") @Composable private fun KeepImports() { DisposableEffect(Unit) { onDispose { } } }
