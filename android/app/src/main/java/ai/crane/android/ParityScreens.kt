package ai.crane.android

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.crane.core.Execution
import ai.crane.core.FirstRun
import ai.crane.core.GitView
import ai.crane.core.LocalImportPreview
import ai.crane.core.MAX_IMAGES
import ai.crane.core.MAX_IMAGE_BYTES
import ai.crane.core.Quotas
import ai.crane.core.bool
import ai.crane.core.int
import ai.crane.core.json
import ai.crane.core.long
import ai.crane.core.obj
import ai.crane.core.objects
import ai.crane.core.str
import ai.crane.core.string
import kotlinx.serialization.json.JsonObject

// ============================================================================================
// 图片附件：系统图片选择器 → 读字节（≤ 3.75 MB，≤ 4 张）→ 上传到电脑工作区 → 发送时按路径引用
// ============================================================================================

/** 测试钩子：设了就不打开系统选择器，直接用这里给的（文件名, 字节）。只有 instrumented 测试会设。 */
object ImagePickerHook {
    @Volatile var override: (() -> List<Pair<String, ByteArray>>)? = null
}

private val imageExt = Regex("\\.(png|jpe?g|gif|webp)$", RegexOption.IGNORE_CASE)

private fun readPicked(context: Context, uri: Uri): Pair<String, ByteArray> {
    var name = "image"
    context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c -> if (c.moveToFirst()) c.getString(0)?.let { name = it } }
    if (!imageExt.containsMatchIn(name)) {
        val ext = when (context.contentResolver.getType(uri)) { "image/png" -> "png"; "image/gif" -> "gif"; "image/webp" -> "webp"; else -> "jpg" }
        name = "$name.$ext"
    }
    val bytes = context.contentResolver.openInputStream(uri)?.use { s ->
        val out = java.io.ByteArrayOutputStream(); val buf = ByteArray(64 * 1024); var total = 0
        while (true) { val n = s.read(buf); if (n < 0) break; total += n; if (total > MAX_IMAGE_BYTES) throw IllegalArgumentException("too_large"); out.write(buf, 0, n) }
        out.toByteArray()
    } ?: throw IllegalArgumentException("unreadable")
    return name to bytes
}

/** 输入框上方的附件条与「图片」按钮；images 是已上传到电脑的相对路径。 */
class Attachments {
    val paths = androidx.compose.runtime.mutableStateListOf<String>()
    var uploading by mutableStateOf(0)
}

@Composable
fun AttachmentBar(model: AppModel, rid: String, sid: String, att: Attachments) {
    val context = LocalContext.current
    fun upload(files: List<Pair<String, ByteArray>>) {
        if (att.paths.size + att.uploading + files.size > MAX_IMAGES) { model.message = tr("每轮最多附加 $MAX_IMAGES 张图片", "Up to $MAX_IMAGES images per turn"); return }
        for ((name, bytes) in files) {
            if (!imageExt.containsMatchIn(name)) { model.message = tr("只支持 png / jpg / gif / webp", "png, jpg, gif or webp only"); continue }
            if (bytes.size > MAX_IMAGE_BYTES) { model.message = tr("图片最多 3.75 MB", "Images are limited to 3.75 MB"); continue }
            att.uploading++
            val a = model.api ?: return
            model.io.execute {
                try { val p = a.uploadImage(rid, sid, name, bytes); model.ui { att.uploading--; att.paths.add(p) } }
                catch (e: Exception) { model.ui { att.uploading--; model.message = tr("上传图片失败：", "Upload failed: ") + model.errorText(e) } }
            }
        }
    }
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        model.io.execute {
            val picked = ArrayList<Pair<String, ByteArray>>()
            var tooLarge = false
            for (u in uris) try { picked.add(readPicked(context, u)) } catch (e: IllegalArgumentException) { if (e.message == "too_large") tooLarge = true }
            model.ui { if (tooLarge) model.message = tr("图片最多 3.75 MB", "Images are limited to 3.75 MB"); upload(picked) }
        }
    }
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp).horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        SmallButton(tr("图片", "Image"), Modifier.testTag("attach_image"), enabled = att.paths.size + att.uploading < MAX_IMAGES) {
            val o = ImagePickerHook.override
            if (o != null) upload(o()) else launcher.launch("image/*")
        }
        if (att.uploading > 0) Muted(tr("正在上传 ${att.uploading} 张…", "Uploading ${att.uploading}…"), Modifier.testTag("attach_uploading"), size = 12)
        att.paths.forEachIndexed { i, p ->
            Chip(p.substringAfterLast('/'), false, Modifier.testTag("attachment_$i"), removable = true) { att.paths.remove(p) }
        }
    }
}

// ============================================================================================
// 执行方式：供应商 / 账号 / 模型（按会话切换；运行中从下一轮生效）
// ============================================================================================

@Composable
fun ExecutionChip(model: AppModel, rid: String, sid: String, running: Boolean) {
    var runtime by remember(rid, sid) { mutableStateOf<JsonObject?>(null) }
    var cli by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var open by remember { mutableStateOf(false) }
    val tick = model.poolTick
    LaunchedEffect(rid, sid, tick) {
        model.quiet({ it.threadRuntime(rid, sid) }) { runtime = it }
        model.quiet({ it.cliAccounts() }) { cli = it }
    }
    val summary = Execution.summary(runtime, cli, tr("默认配置", "Default"))
    val pending = runtime?.str("pendingRuntimeLabel")
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
        TextButton(onClick = { open = true }, modifier = Modifier.testTag("exec_picker")) {
            CraneGlyph(Glyph.Settings, tr("执行配置", "Execution settings"), Modifier.padding(end = 4.dp))
            Text(summary, fontSize = 12.sp, maxLines = 1, modifier = Modifier.testTag("exec_summary"))
        }
        if (pending != null) Muted(tr("下一轮：", "Next turn: ") + pending, Modifier.testTag("exec_pending"), size = 12)
    }
    if (open) ExecutionDialog(model, rid, sid, runtime, running, onClose = { open = false }) { runtime = it }
}

@Composable
private fun ExecutionDialog(model: AppModel, rid: String, sid: String, runtime: JsonObject?, running: Boolean, onClose: () -> Unit, onApplied: (JsonObject) -> Unit) {
    var pool by remember { mutableStateOf<List<JsonObject>?>(null) }
    var cli by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    val sel = runtime?.obj("pendingExecution") ?: runtime?.obj("execution")
    var provider by remember { mutableStateOf(when (sel?.str("kind")) { "pool" -> "pool:" + (sel?.string("providerId") ?: ""); "cli" -> "cli:"; else -> "" }) }
    var account by remember { mutableStateOf(sel?.str("accountId") ?: sel?.str("providerInstanceId") ?: "") }
    var modelName by remember { mutableStateOf(sel?.str("model") ?: runtime?.str("model") ?: "") }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        model.exec({ it.executionOptions(rid) }) { pool = it }
        model.exec({ it.cliAccounts() }) { list ->
            cli = list
            if (provider == "cli:") provider = "cli:" + (list.firstOrNull { it.str("id") == account }?.string("agent") ?: "")
        }
    }
    val providers = Execution.providers(pool ?: emptyList(), cli)
    val isCli = provider.startsWith("cli:")
    val src = provider.substringAfter(':')
    val accounts: List<Pair<String, String>> = if (isCli) cli.filter { it.bool("enabled") && it.str("agent") == src }.map { it.string("id") to (it.string("displayName", it.string("id")) + authSuffix(it.string("authStatus", "unknown"))) }
        else (pool ?: emptyList()).filter { it.str("providerId") == src }.map { it.string("accountId") to (it.string("label", it.string("accountId")) + stateSuffix(it.string("state"))) }
    val models = Execution.models(provider, account, pool ?: emptyList(), cli)
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(tr("执行设置", "Execution")) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()).testTag("exec_dialog")) {
                if (running) Muted(tr("正在运行：切换从下一轮开始生效。", "A turn is running: the change applies from the next turn."), size = 12)
                SectionTitle(tr("供应商", "Provider"))
                FlowChips {
                    Chip(tr("沿用默认", "Use default"), provider.isEmpty(), Modifier.testTag("exec_provider_default")) { provider = ""; account = ""; modelName = "" }
                    providers.forEach { p ->
                        Chip(p.label, provider == p.value, Modifier.testTag("exec_provider_" + p.value.replace(':', '_'))) {
                            provider = p.value
                            if (p.value.startsWith("cli:")) {
                                val ag = p.value.substringAfter(':')
                                val first = cli.firstOrNull { it.str("agent") == ag && it.bool("enabled") && it.string("authStatus", "unknown") in Execution.usableAuth } ?: cli.firstOrNull { it.str("agent") == ag }
                                account = first?.string("id") ?: ""; modelName = first?.str("defaultModel") ?: ""
                            } else { account = ""; modelName = Execution.models(p.value, "", pool ?: emptyList(), cli).firstOrNull() ?: "" }
                        }
                    }
                }
                if (pool == null) Muted(tr("正在读取可用账号…", "Loading accounts…"), size = 12)
                if (provider.isNotEmpty()) {
                    SectionTitle(if (isCli) tr("CLI 账号", "CLI account") else tr("账号", "Account"))
                    FlowChips {
                        if (!isCli) Chip(tr("自动轮换", "Rotate automatically"), account.isEmpty(), Modifier.testTag("exec_account_auto")) { account = "" }
                        accounts.forEach { (id, label) -> Chip(label, account == id, Modifier.testTag("exec_account_$id")) { account = id } }
                    }
                    SectionTitle(tr("模型", "Model"))
                    FlowChips { models.forEach { m -> Chip(m, modelName == m, Modifier.testTag("exec_model_$m")) { modelName = m } } }
                    OutlinedTextField(modelName, { modelName = it }, Modifier.fillMaxWidth().testTag("exec_model"), singleLine = true, label = { Text(tr("模型（可手填）", "Model (editable)")) })
                }
                error?.let { Text(it, color = MaterialTheme.colorScheme.error, fontSize = 13.sp, modifier = Modifier.testTag("exec_error")) }
            }
        },
        confirmButton = {
            TextButton(enabled = !busy, onClick = {
                val r = Execution.selection(provider, account, modelName, cli)
                val exec = r.getOrElse { e ->
                    error = when (e.message) {
                        "model_required" -> tr("请选择或填写模型。", "Pick or type a model.")
                        "cli_signed_out" -> tr("这个 CLI 账号还没登录，请先在「号池 › CLI 账号」里登录。", "This CLI account isn't signed in. Sign in under Pool › CLI accounts first.")
                        else -> tr("请选择一个 CLI 账号。", "Pick a CLI account.")
                    }
                    return@TextButton
                }
                busy = true; error = null
                val a = model.api ?: return@TextButton
                model.io.execute {
                    try {
                        val out = a.switchRuntime(rid, sid, exec, running)
                        val active = out.obj("active") ?: a.threadRuntime(rid, sid)
                        model.ui { busy = false; onApplied(active); onClose(); model.message = if (active.str("pendingRuntimeLabel") != null) tr("下一轮使用新的执行设置", "Applies from the next turn") else tr("已切换执行设置", "Execution updated") }
                    } catch (e: Exception) { model.ui { busy = false; error = model.errorText(e) } }
                }
            }, modifier = Modifier.testTag("exec_apply")) { Text(tr("应用", "Apply")) }
        },
        dismissButton = { TextButton(onClick = onClose) { Text(tr("取消", "Cancel")) } },
    )
}

private fun authSuffix(s: String) = when (s) {
    "signed_in" -> ""; "unknown" -> tr(" · 状态未知", " · unknown")
    "not_installed" -> tr(" · 未安装", " · not installed"); else -> tr(" · 未登录", " · signed out")
}
private fun stateSuffix(s: String) = when (s) { "paused" -> tr(" · 已暂停", " · paused"); "cooldown" -> tr(" · 冷却中", " · cooling down"); else -> "" }

@Composable
fun FlowChips(content: @Composable () -> Unit) {
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(vertical = 2.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) { content() }
}

// ============================================================================================
// CLI 账号与统一额度（号池页）
// ============================================================================================

val CLI_AGENTS = listOf("claude-code", "codex", "gemini-cli", "kimi-cli")

fun authLabel(s: String): String = when (s) {
    "signed_in" -> tr("已登录", "Signed in"); "signed_out" -> tr("未登录", "Signed out"); "auth_required" -> tr("需要重新登录", "Sign-in required")
    "not_installed" -> tr("电脑上未安装", "Not installed"); else -> tr("状态未知", "Unknown")
}

@Composable
fun CliAccountsSection(model: AppModel, tick: Int) {
    var list by remember { mutableStateOf<List<JsonObject>?>(null) }
    var sel by remember { mutableStateOf<JsonObject?>(null) }
    LaunchedEffect(tick) { model.exec({ it.cliAccounts() }) { list = it } }
    Column(Modifier.testTag("cli_section")) {
        Row(Modifier.fillMaxWidth().padding(top = 14.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(tr("CLI 账号", "CLI accounts"), fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            SmallButton(tr("添加", "Add"), Modifier.testTag("cli_new")) { model.push(Screen.NewCliAccount) }
        }
        val l = list
        when {
            l == null -> Muted(tr("正在读取…", "Loading…"))
            l.isEmpty() -> Muted(tr("还没有 CLI 账号。添加 Claude Code / Codex 等，在电脑上登录后即可给会话使用。", "No CLI accounts yet. Add Claude Code, Codex and others; sign in on the computer to use them."))
            else -> l.forEach { i ->
                val bits = listOf(Execution.cliName(i.string("agent")), purposeLabel(i.str("purpose") ?: "code"), authLabel(i.string("authStatus", "unknown")),
                    if (i.bool("enabled")) null else tr("已停用", "Disabled"), i.str("defaultModel"), i.str("plan"),
                    i.long("cooldownUntil")?.takeIf { it > System.currentTimeMillis() }?.let { tr("冷却中", "Cooling down") }).filterNotNull()
                ListCard(i.string("displayName", i.string("id")), bits.joinToString(" · "), disclosure = true, tag = "cli_" + i.string("id")) { sel = i }
            }
        }
    }
    sel?.let { i -> CliAccountDialog(model, i, onClose = { sel = null }) { model.exec({ it.cliAccounts() }) { list = it } } }
}

@Composable
private fun CliAccountDialog(model: AppModel, i: JsonObject, onClose: () -> Unit, changed: () -> Unit) {
    val id = i.string("id")
    var confirmDelete by remember { mutableStateOf(false) }
    var info by remember { mutableStateOf<String?>(null) }
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(i.string("displayName", id)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()).testTag("cli_dialog")) {
                Muted(Execution.cliName(i.string("agent")) + " · " + authLabel(i.string("authStatus", "unknown")), Modifier.testTag("cli_auth"))
                Muted(tr("用途：", "Purpose: ") + purposeLabel(i.str("purpose") ?: "code") + tr("（创建后锁定）", " (locked after creation)"), size = 12)
                Muted(tr("并发上限 ", "Concurrency ") + i.int("concurrencyLimit", 1) + tr(" · 进行中 ", " · active ") + i.int("activeLeases"), size = 12)
                i.str("lastError")?.let { Text(it, color = MaterialTheme.colorScheme.error, fontSize = 12.sp) }
                i.objects("quotaWindows").forEach { w -> Muted((w.str("label") ?: w.string("kind")) + "：" + (w.long("remainingPercent")?.let { "$it%" } ?: "—"), size = 12) }
                info?.let { Text(it, fontSize = 12.sp, modifier = Modifier.testTag("cli_info")) }
                Gap()
                FlowChips {
                    SmallButton(tr("检测状态", "Check status"), Modifier.testTag("cli_probe")) { info = tr("正在检测…", "Checking…"); model.exec({ it.probeCliAccount(id) }) { r -> info = tr("检测完成：", "Checked: ") + ((r as? JsonObject)?.str("authStatus")?.let { authLabel(it) } ?: "OK"); changed() } }
                    SmallButton(tr("在电脑上登录", "Sign in on computer"), Modifier.testTag("cli_login")) { model.exec({ it.loginCliAccount(id) }) { r -> info = (r as? JsonObject)?.str("message") ?: tr("已在电脑上打开登录流程，登录完成后点「检测状态」。", "Sign-in opened on the computer; tap Check status when done.") } }
                }
                FlowChips {
                    SmallButton(if (i.bool("enabled")) tr("停用", "Disable") else tr("启用", "Enable"), Modifier.testTag("cli_toggle")) { model.exec({ it.patchCliAccount(id, json("enabled" to !i.bool("enabled"))) }) { changed(); onClose() } }
                    SmallButton(tr("删除", "Delete"), Modifier.testTag("cli_delete")) { confirmDelete = true }
                }
            }
        },
        confirmButton = { TextButton(onClick = onClose) { Text(tr("关闭", "Close")) } },
    )
    if (confirmDelete) AlertDialog(
        onDismissRequest = { confirmDelete = false },
        title = { Text(tr("删除这个 CLI 账号？", "Delete this CLI account?")) },
        text = { Text(tr("只删除 Crane 里的记录，电脑上的登录资料保留。", "Only Crane's record is removed; the login profile on the computer is kept.")) },
        confirmButton = { TextButton(onClick = { confirmDelete = false; model.exec({ it.deleteCliAccount(id) }) { changed(); onClose() } }, modifier = Modifier.testTag("cli_delete_confirm")) { Text(tr("删除", "Delete")) } },
        dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text(tr("取消", "Cancel")) } },
    )
}

/** 新建 CLI 账号：种类、名称、默认模型；用途二选一，默认不选，不选不能创建。 */
@Composable
fun NewCliAccountScreen(model: AppModel) {
    var agent by remember { mutableStateOf("") }
    var name by remember { mutableStateOf("") }
    var defModel by remember { mutableStateOf("") }
    var purpose by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp).verticalScroll(rememberScrollState())) {
        ScreenHeader(tr("添加 CLI 账号", "Add CLI account"), tr("账号在电脑上登录；手机上管理与查看额度。", "Sign in on the computer; manage and watch quotas here."), onBack = { model.back() })
        SectionTitle(tr("种类", "Kind"))
        FlowChips { CLI_AGENTS.forEach { a -> Chip(Execution.cliName(a), agent == a, Modifier.testTag("cli_agent_$a")) { agent = a } } }
        OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth().testTag("cli_name"), singleLine = true, label = { Text(tr("名称（可选）", "Name (optional)")) })
        OutlinedTextField(defModel, { defModel = it }, Modifier.fillMaxWidth().testTag("cli_model"), singleLine = true, label = { Text(tr("默认模型（可选）", "Default model (optional)")) })
        SectionTitle(tr("用途（必选，创建后不能改）", "Purpose (required, locked after creation)"))
        FlowChips {
            Chip(tr("给 Code 用", "For Code"), purpose == "code", Modifier.testTag("cli_purpose_code")) { purpose = "code" }
            Chip(tr("给 Bot 用", "For Bots"), purpose == "bot", Modifier.testTag("cli_purpose_bot")) { purpose = "bot" }
        }
        error?.let { Text(it, color = MaterialTheme.colorScheme.error, modifier = Modifier.padding(top = 8.dp)) }
        Gap(12)
        Button(enabled = agent.isNotEmpty() && purpose != null, onClick = {
            val p = purpose ?: return@Button
            model.exec({ it.createCliAccount(agent, name, p, defModel, null) }) { model.back() }
        }, modifier = Modifier.fillMaxWidth().testTag("cli_create")) { Text(tr("创建", "Create")) }
    }
}

@Composable
fun QuotasSection(model: AppModel, tick: Int) {
    var snap by remember { mutableStateOf<Quotas.Snapshot?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    LaunchedEffect(tick) { model.exec({ Quotas.parse(it.unifiedQuotas() as? JsonObject) }) { snap = it } }
    Column(Modifier.testTag("quota_section")) {
        Row(Modifier.fillMaxWidth().padding(top = 14.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(tr("统一额度", "Unified quotas"), fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            SmallButton(if (refreshing) tr("刷新中…", "Refreshing…") else tr("刷新", "Refresh"), Modifier.testTag("quota_refresh"), enabled = !refreshing) {
                refreshing = true
                val a = model.api ?: return@SmallButton
                model.io.execute {
                    try { val s = Quotas.parse(a.refreshQuotas()); model.ui { refreshing = false; snap = s } }
                    catch (e: Exception) { model.ui { refreshing = false; model.message = model.errorText(e) } }
                }
            }
        }
        val s = snap
        if (s == null) Muted(tr("正在读取…", "Loading…"))
        else {
            Muted(tr("账号 ${s.totalAccounts} 个，健康 ${s.healthyAccounts} 个，进行中 ${s.activeLeases}", "${s.totalAccounts} account(s), ${s.healthyAccounts} healthy, ${s.activeLeases} active"), Modifier.testTag("quota_summary"), size = 12)
            if (s.bars.isEmpty()) Muted(tr("还没有可统计额度的账号。", "No accounts with quota data yet."), size = 12)
            s.bars.forEach { b ->
                Column(Modifier.fillMaxWidth().padding(vertical = 6.dp).testTag("quota_bar_" + b.id)) {
                    Row { Text(b.title, fontSize = 14.sp, modifier = Modifier.weight(1f)); Muted((b.remainingPercent?.let { tr("剩余 $it%", "$it% left") } ?: "—") + " · ${b.healthy}/${b.total}", size = 12) }
                    LinearProgressIndicator(progress = { ((b.remainingPercent ?: 0).coerceIn(0, 100)) / 100f }, modifier = Modifier.fillMaxWidth().padding(vertical = 3.dp))
                    b.segments.forEach { g ->
                        Muted("  " + g.label + " · " + (if (g.unlimited) tr("不限量", "unlimited") else g.remainingPercent?.let { "$it%" } ?: g.balance ?: "—") + (if (!g.healthy) tr(" · 不可用", " · unavailable") else "") + (g.resetsAt?.let { tr(" · 重置 ", " · resets ") + it.take(16).replace('T', ' ') } ?: ""), size = 11)
                    }
                }
            }
        }
    }
}

// ============================================================================================
// 首次引导：三步由 Core 实际数据判定；可跳过（记在本机单独的 crane_onboarding 偏好，按电脑区分）
// ============================================================================================

object FirstRunPrefs {
    private const val FILE = "crane_onboarding"
    fun skipped(context: Context, deviceId: String) = context.getSharedPreferences(FILE, Context.MODE_PRIVATE).getBoolean("skipped:$deviceId", false)
    fun skip(context: Context, deviceId: String) { context.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit().putBoolean("skipped:$deviceId", true).apply() }
}

@Composable
fun FirstRunCard(model: AppModel, threads: List<JsonObject>?, goTab: (Int) -> Unit) {
    val context = LocalContext.current
    val server = model.server ?: return
    var skipped by remember(server.deviceId) { mutableStateOf(FirstRunPrefs.skipped(context, server.deviceId)) }
    var providers by remember { mutableStateOf<Int?>(null) }
    var bots by remember { mutableStateOf(0) }
    var importOpen by remember { mutableStateOf(false) }
    val tick = model.poolTick
    LaunchedEffect(tick) {
        model.quiet({ a -> a.pool().objects("providers").size + a.cliAccounts().size }) { providers = it }
        model.quiet({ it.bots().size }) { bots = it }
    }
    if (skipped || threads == null || providers == null) return
    val steps = FirstRun.steps(providers!!, bots, threads)
    if (FirstRun.allDone(steps)) return
    FirstRunGuide(steps, onSkip = { FirstRunPrefs.skip(context, server.deviceId); skipped = true }, onImport = { importOpen = true }, goTab = goTab)
    if (importOpen) LocalImportDialog(model) { importOpen = false }
}

/** 引导卡本体（纯界面，步骤与回调由外面给）。 */
@Composable
fun FirstRunGuide(steps: List<FirstRun.Step>, onSkip: () -> Unit, onImport: () -> Unit, goTab: (Int) -> Unit) {
    val c = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth().padding(vertical = 6.dp).background(c.surfaceVariant, MaterialTheme.shapes.medium).padding(12.dp).testTag("first_run")) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(tr("开始使用 Crane", "Get started"), fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
            TextButton(onClick = onSkip, modifier = Modifier.testTag("first_run_skip")) { Text(tr("跳过", "Skip")) }
        }
        val titles = mapOf(
            "account" to (tr("接入账号或 Key", "Connect an account or key") to tr("号池支持 API 渠道和 CLI 账号。", "Pool accepts API channels and CLI accounts.")),
            "create" to (tr("建一个 Bot 或会话", "Create a Bot or conversation") to tr("Bot 适合长期助手；写代码就在「角色」里新建会话。", "Bots are long-running helpers; for code, start a conversation under Roles.")),
            "message" to (tr("发出第一条消息", "Send your first message") to tr("在会话里说一句话，收到回复就完成了。", "Say something in a conversation; a reply completes this step.")),
        )
        steps.forEach { s ->
            val (t, d) = titles.getValue(s.id)
            Row(Modifier.padding(top = 6.dp).testTag("first_run_" + s.id + if (s.done) "_done" else "_todo"), verticalAlignment = Alignment.Top) {
                CraneGlyph(if (s.done) Glyph.Done else Glyph.Todo, if (s.done) tr("已完成", "Done") else tr("未完成", "Not done"),
                    Modifier.padding(end = 8.dp), color = if (s.done) c.onSurface else c.onSurfaceVariant)
                Column(Modifier.weight(1f)) { Text(t, fontSize = 14.sp); Muted(d, size = 12) }
            }
            if (!s.done) when (s.id) {
                "account" -> FlowChips {
                    SmallButton(tr("去号池", "Open Pool"), Modifier.testTag("first_run_pool")) { goTab(2) }
                    SmallButton(tr("导入电脑上的配置", "Import from computer"), Modifier.testTag("first_run_import")) { onImport() }
                }
                "create" -> SmallButton(tr("去新建", "Create one"), Modifier.testTag("first_run_roles")) { goTab(1) }
            }
        }
    }
}

@Composable
fun LocalImportDialog(model: AppModel, onClose: () -> Unit) {
    var preview by remember { mutableStateOf<LocalImportPreview?>(null) }
    val chosen = remember { androidx.compose.runtime.mutableStateListOf<String>() }
    var failure by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf<String?>(null) }
    var skipped by remember { mutableIntStateOf(0) }
    fun failed(reason: String) { failure = reason; busy = false }
    fun scan() {
        if (busy) return
        busy = true
        failure = null
        result = null
        skipped = 0
        preview = null
        chosen.clear()
        model.exec({ it.localConfigs() }, failed = ::failed) { data ->
            val next = LocalImportPreview(data)
            if (!next.valid) return@exec failed(tr("电脑返回的配置列表不完整。", "The computer returned an incomplete list."))
            preview = next
            chosen.addAll(next.selectableIds)
            busy = false
        }
    }
    LaunchedEffect(Unit) { scan() }
    val p = preview
    val recover = !busy && result == null && (failure != null || p != null) && p?.selectableIds.isNullOrEmpty()
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(tr("导入电脑上的配置", "Import configs from the computer")) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()).testTag("import_dialog")) {
                if (p == null && failure == null) Muted(tr("正在扫描电脑上的 Claude Code / Codex / CC Switch 配置…", "Scanning the computer for Claude Code / Codex / CC Switch configs…"))
                if (p?.empty == true) Muted(tr("电脑上没有找到可导入的配置。", "No importable configs found on the computer."), Modifier.testTag("import_empty"))
                p?.candidates?.forEach { c ->
                    val id = c.string("id")
                    val src = when (c.str("source")) { "claude-code" -> "Claude Code"; "codex" -> "Codex"; "cc-switch" -> "CC Switch"; else -> c.string("source") }
                    val label = listOfNotNull(src, c.str("name"), c.str("baseUrl"), c.str("model"), c.str("keyHint")?.let { "…$it" }).filter { it.isNotBlank() }.joinToString(" · ")
                    val ok = id in p.selectableIds && c.bool("importable") && !c.bool("duplicate")
                    val enabled = ok && !busy && result == null
                    val checked = ok && id in chosen
                    Row(Modifier.fillMaxWidth().testTag("import_item_$id")
                        .toggleable(checked, enabled = enabled, role = Role.Checkbox) { if (it) chosen.add(id) else chosen.remove(id) }
                        .heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked = checked, enabled = enabled, onCheckedChange = null)
                        Text(label + (if (c.bool("duplicate")) tr("（已导入）", " (already imported)") else if (!ok) tr("（不可导入）", " (not importable)") else ""), Modifier.padding(start = 8.dp))
                    }
                }
                p?.problems?.forEach { pr -> Text(pr.string("source") + "：" + pr.string("message")) }
                failure?.let { Text(it, Modifier.testTag("import_error").semantics { liveRegion = LiveRegionMode.Polite }, color = MaterialTheme.colorScheme.error) }
                result?.let { Text(it, modifier = Modifier.testTag("import_result")) }
                if (recover || skipped > 0) TextButton(onClick = ::scan, modifier = Modifier.testTag("import_retry")) { Text(tr("重新查找", "Scan again")) }
            }
        },
        confirmButton = {
            if (recover && model.api != null && !model.revoked) {
                TextButton(onClick = { onClose(); model.push(Screen.NewChannel) }, modifier = Modifier.testTag("import_add_channel")) {
                    Text(tr("新建 API 渠道", "New API channel"))
                }
            } else if (!recover && p != null && result == null) {
                TextButton(enabled = chosen.isNotEmpty() && !busy, onClick = {
                    val ids = p.selectedIds(chosen)
                    if (busy || ids.isEmpty()) return@TextButton
                    busy = true
                    failure = null
                    model.exec({ it.importLocalConfigs(ids) }, failed = ::failed) { r ->
                        skipped = r.objects("skipped").size
                        result = tr("已导入 ${r.objects("imported").size} 个渠道", "Imported ${r.objects("imported").size} channel(s)") +
                            (if (skipped > 0) tr("，跳过 $skipped 个", ", skipped $skipped") else "")
                        busy = false
                        model.bumpPool()
                    }
                }, modifier = Modifier.testTag("import_confirm")) { Text(if (busy) tr("正在导入…", "Importing…") else tr("导入", "Import")) }
            }
        },
        dismissButton = { TextButton(onClick = onClose) { Text(tr("关闭", "Close")) } },
    )
}

// ============================================================================================
// 代码工作区：工作树绑定 → 改动列表 / diff → 暂存 / 提交 / 推送；电脑上跑命令（终端）；PR
// ============================================================================================

@Composable
fun CodeWorkspaceScreen(model: AppModel, s: Screen.Code) {
    val key = s.rid + "/" + s.sid
    var binding by remember { mutableStateOf<JsonObject?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var tab by remember { mutableIntStateOf(0) }
    var reload by remember { mutableIntStateOf(0) }
    LaunchedEffect(reload) { model.exec({ a -> a.worktreeBindings().firstOrNull { it.str("threadKey") == key } }) { binding = it; loaded = true } }
    Column(Modifier.fillMaxSize().padding(horizontal = 12.dp)) {
        ScreenHeader(tr("代码工作区", "Code workspace"), s.title, onBack = { model.back() })
        val b = binding
        if (!loaded) Muted(tr("正在读取…", "Loading…"))
        else if (b == null) BindWorktree(model, key) { reload++ }
        else {
            Muted((b.str("branch")?.let { tr("分支 ", "Branch ") + it + " · " } ?: "") + (b.str("worktreePath") ?: ""), Modifier.testTag("code_binding"), size = 12)
            Row(Modifier.padding(vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Chip(tr("改动", "Changes"), tab == 0, Modifier.testTag("code_tab_changes")) { tab = 0 }
                Chip(tr("终端", "Terminal"), tab == 1, Modifier.testTag("code_tab_terminal")) { tab = 1 }
                Chip("PR", tab == 2, Modifier.testTag("code_tab_pr")) { tab = 2 }
            }
            Box(Modifier.weight(1f)) {
                when (tab) {
                    0 -> GitChanges(model, key)
                    1 -> TerminalPanel(model, key)
                    else -> PullRequests(model, b.str("worktreePath"), b.str("branch"))
                }
            }
        }
    }
}

@Composable
private fun BindWorktree(model: AppModel, key: String, done: () -> Unit) {
    var repo by remember { mutableStateOf("") }
    var mode by remember { mutableStateOf("local") }
    Column(Modifier.testTag("code_bind")) {
        Muted(tr("这个会话还没有绑定代码仓库。填电脑上的仓库路径：直接在仓库里改，或新建隔离的工作树。", "This conversation has no repository yet. Enter a repository path on the computer: work in it directly, or create an isolated worktree."))
        OutlinedTextField(repo, { repo = it }, Modifier.fillMaxWidth().testTag("code_repo"), singleLine = true, label = { Text(tr("仓库路径", "Repository path")) })
        FlowChips {
            Chip(tr("直接在仓库里", "In the repository"), mode == "local", Modifier.testTag("code_mode_local")) { mode = "local" }
            Chip(tr("新建工作树", "New worktree"), mode == "worktree", Modifier.testTag("code_mode_worktree")) { mode = "worktree" }
        }
        Button(enabled = repo.isNotBlank(), onClick = { model.exec({ it.bindWorktree(key, repo.trim(), mode) }) { done() } }, modifier = Modifier.fillMaxWidth().testTag("code_bind_submit")) { Text(tr("绑定", "Bind")) }
    }
}

@Composable
private fun GitChanges(model: AppModel, key: String) {
    var status by remember { mutableStateOf<JsonObject?>(null) }
    var diffFor by remember { mutableStateOf<Pair<String, Boolean>?>(null) }
    var message by remember { mutableStateOf("") }
    val keyboard = LocalSoftwareKeyboardController.current
    val refresh = { model.exec({ it.gitStatus(key) }) { status = it } }
    fun commitStaged() {
        val msg = message.trim()
        if (msg.isEmpty()) return
        keyboard?.hide()
        // 提交与刷新状态放在同一次后台调用里，避免点中后列表仍停在旧状态。
        model.exec({
            val r = it.commit(key, msg)
            r to it.gitStatus(key)
        }) { pair ->
            message = ""
            status = pair.second
            model.message = tr("已提交 ", "Committed ") + (pair.first.str("sha")?.take(7) ?: "")
        }
    }
    LaunchedEffect(Unit) { refresh() }
    val st = status
    val entries = GitView.entries(st)
    val canCommit = message.isNotBlank() && entries.any { it.staged }
    LazyColumn(Modifier.fillMaxSize().testTag("code_changes")) {
        item {
            if (st == null) Muted(tr("正在读取 git 状态…", "Reading git status…"))
            else if (!st.bool("git")) Muted(tr("这里不是 git 仓库。", "Not a git repository."))
            else Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).testTag("code_status")) {
                    Muted(st.string("branch") + " · " + (if (st.bool("clean")) tr("没有改动", "clean") else tr("${entries.size} 个文件有改动", "${entries.size} changed file(s)")))
                    val ahead = st.int("ahead")
                    val behind = st.int("behind")
                    if (ahead > 0 || behind > 0) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (ahead > 0) { CraneGlyph(Glyph.Ahead, tr("领先", "Ahead")); Muted(ahead.toString()) }
                        if (behind > 0) { CraneGlyph(Glyph.Behind, tr("落后", "Behind")); Muted(behind.toString()) }
                    }
                }
                SmallButton(tr("刷新", "Refresh"), Modifier.testTag("code_refresh")) { refresh() }
            }
        }
        items(entries, key = { it.path }) { e ->
            Row(Modifier.fillMaxWidth().padding(vertical = 3.dp).testTag("code_file_" + e.path), verticalAlignment = Alignment.CenterVertically) {
                Text(e.code, fontFamily = FontFamily.Monospace, fontSize = 12.sp, color = if (e.staged) CraneColors.Ok else MaterialTheme.colorScheme.primary, modifier = Modifier.padding(end = 6.dp))
                TextButton(onClick = { diffFor = e.path to (e.staged && !e.unstaged) }, modifier = Modifier.weight(1f).testTag("code_open_" + e.path)) { Text(e.path, fontSize = 13.sp, maxLines = 1) }
                if (e.unstaged || e.untracked) SmallButton(tr("暂存", "Stage"), Modifier.testTag("code_stage_" + e.path)) { model.exec({ it.stage(key, e.path) }) { status = it } }
                else if (e.staged) SmallButton(tr("取消暂存", "Unstage"), Modifier.testTag("code_unstage_" + e.path)) { model.exec({ it.unstage(key, e.path) }) { status = it } }
            }
        }
        if (st?.bool("git") == true && entries.isNotEmpty()) item {
            Gap()
            OutlinedTextField(
                message, { message = it }, Modifier.fillMaxWidth().testTag("code_commit_message"),
                label = { Text(tr("提交说明", "Commit message")) },
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { if (canCommit) commitStaged() }),
            )
            FlowChips {
                SmallButton(tr("全部暂存", "Stage all"), Modifier.testTag("code_stage_all")) { model.exec({ it.stage(key, null) }) { status = it } }
                SmallButton(tr("提交已暂存", "Commit staged"), Modifier.testTag("code_commit"), enabled = canCommit) { commitStaged() }
            }
        }
        if (st?.bool("git") == true) item {
            SmallButton(tr("推送到远端", "Push"), Modifier.padding(top = 6.dp).testTag("code_push")) { model.exec({ it.push(key) }) { model.message = tr("已推送到远端", "Pushed"); refresh() } }
        }
    }
    diffFor?.let { (path, staged) -> DiffDialog(model, key, path, staged) { diffFor = null } }
}

@Composable
private fun DiffDialog(model: AppModel, key: String, path: String, staged: Boolean, onClose: () -> Unit) {
    var diff by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(path, staged) { model.exec({ it.gitDiff(key, path, staged).string("rawDiff") }) { diff = it } }
    val c = MaterialTheme.colorScheme
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(path, fontSize = 15.sp) },
        text = {
            Box(Modifier.heightIn(max = 520.dp).verticalScroll(rememberScrollState()).horizontalScroll(rememberScrollState()).testTag("code_diff")) {
                val d = diff
                if (d == null) Muted(tr("正在读取 diff…", "Loading diff…"))
                else if (d.isEmpty()) Muted(tr("没有文本差异（新文件请先暂存再看，或是二进制文件）。", "No text diff (stage new files to see them, or it's binary)."))
                else SelectionContainer {
                    Column {
                        d.lineSequence().take(4000).forEach { line ->
                            val k = GitView.lineKind(line)
                            Text(line.ifEmpty { " " }, fontFamily = FontFamily.Monospace, fontSize = 11.sp, softWrap = false,
                                color = when (k) { '+' -> CraneColors.Ok; '-' -> c.error; '@' -> c.onSurfaceVariant; else -> c.onSurface },
                                modifier = if (k == '+' || k == '-') Modifier.background((if (k == '+') CraneColors.Ok else c.error).copy(alpha = 0.08f)) else Modifier)
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onClose, modifier = Modifier.testTag("code_diff_close")) { Text(tr("关闭", "Close")) } },
    )
}

@Composable
private fun TerminalPanel(model: AppModel, key: String) {
    var command by remember { mutableStateOf("") }
    val lines = remember { androidx.compose.runtime.mutableStateListOf<String>() }
    var running by remember { mutableStateOf(false) }
    var exit by remember { mutableStateOf<Long?>(null) }
    Column(Modifier.fillMaxSize().testTag("code_terminal")) {
        Muted(tr("在电脑上（这个会话的工作目录里）跑一条命令，输出实时回传。", "Run a command on the computer (in this conversation's working directory); output streams back."), size = 12)
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(command, { command = it }, Modifier.weight(1f).testTag("code_command"), singleLine = true, placeholder = { Text("git log --oneline -5") })
            SmallButton(tr("运行", "Run"), Modifier.padding(start = 6.dp).testTag("code_run"), enabled = command.isNotBlank() && !running) {
                val cmd = command.trim(); val a = model.api ?: return@SmallButton
                lines.clear(); lines.add("$ $cmd"); running = true; exit = null
                model.io.execute {
                    try {
                        val snap = a.runCommand(key, cmd)
                        val id = snap.string("id")
                        var seq = 0L
                        var cur = snap
                        val deadline = System.currentTimeMillis() + 120_000
                        while (true) {
                            val fresh = cur.objects("lines").filter { (it.long("seq") ?: 0L) > seq }
                            fresh.lastOrNull()?.long("seq")?.let { seq = it }
                            val texts = fresh.map { it.string("text") }
                            val done = !cur.bool("running")
                            val code = cur.long("exitCode")
                            model.ui { lines.addAll(texts); if (done) { running = false; exit = code } }
                            if (done || System.currentTimeMillis() > deadline) break
                            Thread.sleep(400)
                            cur = a.terminal(id, seq)
                        }
                        model.ui { running = false }
                    } catch (e: Exception) { model.ui { running = false; lines.add(model.errorText(e)) } }
                }
            }
        }
        exit?.let { Muted(tr("退出码 ", "Exit code ") + it, Modifier.testTag("code_exit"), size = 12) }
        if (running) Muted(tr("运行中…", "Running…"), size = 12)
        LazyColumn(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceVariant).padding(6.dp).testTag("code_output")) {
            items(lines.size) { i -> Text(lines[i], fontFamily = FontFamily.Monospace, fontSize = 11.sp) }
        }
    }
}

@Composable
private fun PullRequests(model: AppModel, cwd: String?, branch: String?) {
    var data by remember { mutableStateOf<JsonObject?>(null) }
    var err by remember { mutableStateOf<String?>(null) }
    var title by remember { mutableStateOf("") }
    var base by remember { mutableStateOf("main") }
    val load = { val a = model.api; if (a != null) model.io.execute { try { val d = a.pullRequests(cwd); model.ui { data = d; err = null } } catch (e: Exception) { model.ui { err = model.errorText(e) } } } }
    LaunchedEffect(cwd) { load() }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).testTag("code_prs")) {
        val d = data
        err?.let { Text(it, color = MaterialTheme.colorScheme.error, fontSize = 13.sp) }
        if (d == null && err == null) Muted(tr("正在读取 PR…", "Loading pull requests…"))
        if (d != null) {
            val remote = d.obj("remote")
            if (remote == null) Muted(tr("这个仓库没有 GitHub origin 远端，无法列出或创建 PR。", "No GitHub origin remote; pull requests aren't available."), Modifier.testTag("code_pr_noremote"))
            else {
                Muted((remote.str("owner") ?: "") + "/" + (remote.str("repo") ?: ""), size = 12)
                val prs = d.objects("prs")
                if (prs.isEmpty()) Muted(tr("没有打开的 PR。", "No open pull requests."))
                prs.forEach { pr -> ListCard("#" + pr.int("number") + " " + pr.string("title"), listOfNotNull(pr.str("head"), pr.str("state"), pr.str("author")).joinToString(" · ")) {} }
                SectionTitle(tr("新建 PR", "New pull request"))
                OutlinedTextField(title, { title = it }, Modifier.fillMaxWidth().testTag("code_pr_title"), singleLine = true, label = { Text(tr("标题", "Title")) })
                OutlinedTextField(base, { base = it }, Modifier.fillMaxWidth(), singleLine = true, label = { Text(tr("合入到", "Base")) })
                SmallButton(tr("创建 PR", "Create PR"), Modifier.testTag("code_pr_create"), enabled = title.isNotBlank() && branch != null) {
                    model.exec({ it.createPullRequest(cwd, title.trim(), null, branch ?: "HEAD", base.trim().ifEmpty { "main" }) }) { pr -> model.message = tr("已创建 PR #", "Created PR #") + pr.int("number"); title = ""; load() }
                }
            }
        }
    }
}

