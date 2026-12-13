package ai.crane.android

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.crane.core.ChannelSpec
import ai.crane.core.bool
import ai.crane.core.int
import ai.crane.core.json
import ai.crane.core.long
import ai.crane.core.obj
import ai.crane.core.objects
import ai.crane.core.str
import ai.crane.core.string
import kotlinx.serialization.json.JsonObject

fun purposeLabel(p: String?): String = when (p) {
    "code" -> tr("给 Code 用", "For Code")
    "bot" -> tr("给 Bot 用", "For Bots")
    else -> tr("未定用途", "No purpose")
}

private fun keyState(k: JsonObject): String {
    val live = k.obj("live")
    val cred = k.str("credential")
    return when {
        cred == "locked" -> tr("凭据已锁定", "credential locked")
        cred == "missing" -> tr("缺少 Key", "key missing")
        k["enabled"] != null && !k.bool("enabled") -> tr("已停用", "disabled")
        live == null -> tr("未使用", "idle")
        live.str("state") == "ok" -> tr("可用", "ok")
        live.str("state") == "rest" -> tr("冷却中", "cooling down") + (live.long("cooldownMs")?.let { " ${it / 1000}s" } ?: "") + (live.str("reason")?.let { " · $it" } ?: "")
        else -> tr("停用", "off") + (live.str("reason")?.let { " · $it" } ?: "")
    }
}

/** 号池总览：API 渠道列表（用途一目了然），CLI 账号与统一额度。 */
@Composable
fun PoolTab(model: AppModel) {
    var pool by remember { mutableStateOf<JsonObject?>(null) }
    val tick = model.poolTick
    LaunchedEffect(tick) {
        model.exec({ it.pool() }) { pool = it }
    }
    var importOpen by remember { mutableStateOf(false) }
    if (importOpen) LocalImportDialog(model) { importOpen = false }
    LazyColumn(Modifier.fillMaxSize().testTag("pool_list")) {
        item {
            Row(Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(tr("API 渠道", "API channels"), fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                SmallButton(tr("新建渠道", "New channel"), Modifier.testTag("channel_new")) { model.push(Screen.NewChannel) }
                SmallButton(tr("导入", "Import"), Modifier.padding(start = 6.dp).testTag("pool_import")) { importOpen = true }
                SmallButton(tr("刷新", "Refresh"), Modifier.padding(start = 6.dp)) { model.exec({ it.pool() }) { pool = it } }
            }
        }
        val providers = pool?.objects("providers")
        if (providers == null) item { Muted(tr("正在读取号池…", "Loading pool…")) }
        else if (providers.isEmpty()) item { Muted(tr("还没有渠道。新建一个，并选好它是给 Code 用还是给 Bot 用。", "No channels yet. Add one and choose whether it serves Code or Bots.")) }
        else items(providers, key = { it.string("id") }) { p ->
            val keys = p.objects("keys")
            val ok = keys.count { it.obj("live")?.str("state") == "ok" }
            val detail = purposeLabel(p.str("purpose")) + " · " + (p.str("preset") ?: "custom") + " · " + tr("${keys.size} 个 Key（$ok 可用）", "${keys.size} key(s), $ok ok") + (if (p.bool("retired")) tr(" · 已退役", " · retired") else "")
            ListCard(p.string("name").ifEmpty { p.string("id") }, detail, disclosure = true, tag = "channel_" + p.string("id")) { model.push(Screen.Channel(p.string("id"))) }
        }
        item { CliAccountsSection(model, tick) }
        item { QuotasSection(model, tick); Gap(24) }
    }
}

/** 新建渠道。用途二选一：默认不选，不选不能创建；创建后锁定。 */
@Composable
fun NewChannelScreen(model: AppModel) {
    var presets by remember { mutableStateOf<List<JsonObject>>(emptyList()) }
    var preset by remember { mutableStateOf<String?>(null) }
    var name by remember { mutableStateOf("") }
    var baseUrl by remember { mutableStateOf("") }
    var key by remember { mutableStateOf("") }
    var model2 by remember { mutableStateOf("") }
    var purpose by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(Unit) { model.exec({ it.pool().objects("presets") }) { presets = it } }
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp).verticalScroll(rememberScrollState())) {
        ScreenHeader(tr("新建 API 渠道", "New API channel"), onBack = { model.back() })
        SectionTitle(tr("用途（必选，创建后不能修改）", "Purpose (required, locked after creation)"))
        for (p in listOf("code", "bot")) {
            Row(
                Modifier.fillMaxWidth().selectable(selected = purpose == p, onClick = { purpose = p }, role = Role.RadioButton).padding(vertical = 4.dp).testTag("purpose_$p"),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                RadioButton(selected = purpose == p, onClick = null)
                Column(Modifier.padding(start = 8.dp)) {
                    Text(purposeLabel(p), fontWeight = FontWeight.SemiBold)
                    Muted(if (p == "code") tr("编程会话、角色对话走这个渠道", "Coding sessions and role chats use it") else tr("网页 Bot、Bot 群聊走这个渠道", "Web bots and bot rooms use it"), size = 12)
                }
            }
        }
        SectionTitle(tr("预设", "Preset"))
        Row(Modifier.fillMaxWidth().horizontalScrollCompat(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Chip(tr("自定义", "Custom"), preset == null) { preset = null }
            for (p in presets.take(30)) Chip(p.string("label").ifEmpty { p.string("id") }, preset == p.string("id")) {
                preset = p.string("id"); if (name.isBlank()) name = p.string("label"); baseUrl = p.string("baseUrl")
            }
        }
        OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth().testTag("channel_name"), label = { Text(tr("名称", "Name")) }, singleLine = true)
        OutlinedTextField(baseUrl, { baseUrl = it }, Modifier.fillMaxWidth().testTag("channel_base"), label = { Text("Base URL") }, singleLine = true)
        OutlinedTextField(key, { key = it }, Modifier.fillMaxWidth().testTag("channel_key"), label = { Text("API Key") }, singleLine = true, visualTransformation = PasswordVisualTransformation())
        OutlinedTextField(model2, { model2 = it }, Modifier.fillMaxWidth(), label = { Text(tr("默认模型（可选）", "Default model (optional)")) }, singleLine = true)
        Muted(tr("Key 只发给你的电脑保存，手机上不留明文。", "The key is sent to your computer and never kept in plain text on this phone."), size = 12)
        Gap(12)
        Button(
            enabled = purpose != null && name.isNotBlank() && baseUrl.isNotBlank(), // Core 要求 http(s) 的 baseUrl，不填会 400
            onClick = {
                val spec = ChannelSpec(name.trim(), purpose!!, baseUrl.trim(), key.trim(), preset, model2.trim())
                model.exec({ it.createChannel(spec) }) { created -> key = ""; model.back(); model.push(Screen.Channel(created.string("id"))) }
            },
            modifier = Modifier.fillMaxWidth().testTag("channel_create"),
        ) { Text(if (purpose == null) tr("先选用途", "Choose a purpose first") else tr("创建", "Create")) }
    }
}

@Composable
private fun Modifier.horizontalScrollCompat(): Modifier = this.then(Modifier.horizontalScroll(rememberScrollState()))

@Composable
fun ChannelScreen(model: AppModel, s: Screen.Channel) {
    var p by remember { mutableStateOf<JsonObject?>(null) }
    var tick by remember { mutableIntStateOf(0) }
    var newKey by remember { mutableStateOf("") }
    var batch by remember { mutableStateOf(false) }
    var rename by remember { mutableStateOf<String?>(null) }
    var testResult by remember { mutableStateOf<String?>(null) }
    var confirmDelete by remember { mutableStateOf(false) }
    LaunchedEffect(s.id, tick, model.poolTick) { model.exec({ api -> api.pool().objects("providers").firstOrNull { it.string("id") == s.id } }) { p = it } }
    val reload = { tick++ }
    Column(Modifier.fillMaxSize().padding(horizontal = 16.dp).verticalScroll(rememberScrollState())) {
        val ch = p
        ScreenHeader(ch?.string("name") ?: s.id, ch?.let { (it.str("preset") ?: "custom") + " · " + it.string("baseUrl") }, onBack = { model.back() })
        if (ch == null) { Muted(tr("正在读取…", "Loading…")); return@Column }
        Text(tr("用途：", "Purpose: ") + purposeLabel(ch.str("purpose")) + tr("（创建后锁定，不能修改）", " (locked after creation)"), fontWeight = FontWeight.SemiBold, modifier = Modifier.testTag("channel_purpose"))
        Row(Modifier.padding(vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            SmallButton(tr("测试连接", "Test"), Modifier.testTag("channel_test")) {
                testResult = tr("测试中…", "Testing…")
                model.exec({ it.testChannel(s.id) }) { r -> testResult = if (r.bool("ok")) tr("连接正常", "OK") + (r.long("ms")?.let { " · ${it} ms" } ?: "") else tr("失败：", "Failed: ") + (r.str("error") ?: r.toString().take(200)) }
            }
            SmallButton(tr("解除冷却", "Clear cooldown")) { model.exec({ it.resetChannel(s.id) }) { model.message = tr("已解除冷却", "Cooldown cleared"); reload() } }
            SmallButton(tr("重命名", "Rename")) { rename = ch.string("name") }
            SmallButton(tr("删除", "Delete")) { confirmDelete = true }
        }
        testResult?.let { Muted(it, Modifier.testTag("channel_test_result")) }
        SectionTitle(tr("Key", "Keys"))
        for (k in ch.objects("keys")) {
            val kid = k.string("id")
            Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                Text(k.string("name").ifEmpty { kid }, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
                val usage = k.obj("usage")
                Muted(keyState(k) + (usage?.let { tr(" · 本月 ${it.int("calls")} 次", " · ${it.int("calls")} calls this month") } ?: ""), size = 12)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    val enabled = k["enabled"] == null || k.bool("enabled")
                    SmallButton(if (enabled) tr("停用", "Disable") else tr("启用", "Enable")) { model.exec({ it.patchKey(s.id, kid, json("enabled" to !enabled)) }) { reload() } }
                    SmallButton(tr("测试", "Test")) { model.exec({ it.testChannel(s.id, kid) }) { r -> testResult = (k.string("name").ifEmpty { kid }) + ": " + if (r.bool("ok")) "OK" else (r.str("error") ?: "fail") } }
                    SmallButton(tr("删除", "Delete")) { model.exec({ it.deleteKey(s.id, kid) }) { reload() } }
                }
            }
        }
        OutlinedTextField(newKey, { newKey = it }, Modifier.fillMaxWidth().testTag("key_new"), label = { Text(if (batch) tr("批量导入：每行一个 Key", "Batch: one key per line") else tr("新 Key", "New key")) }, singleLine = !batch, visualTransformation = if (batch) androidx.compose.ui.text.input.VisualTransformation.None else PasswordVisualTransformation())
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            SmallButton(tr("添加", "Add"), Modifier.testTag("key_add")) {
                val v = newKey.trim(); if (v.isEmpty()) return@SmallButton
                if (batch) model.exec({ it.addKeysBatch(s.id, v) }) { r -> newKey = ""; model.message = tr("已导入 ", "Imported ") + ((r["added"] as? kotlinx.serialization.json.JsonArray)?.size ?: 0); reload() }
                else model.exec({ it.addKey(s.id, v, null) }) { newKey = ""; reload() }
            }
            Chip(tr("批量", "Batch"), batch) { batch = !batch }
        }
        val accounts = ch.objects("accounts")
        if (accounts.isNotEmpty()) {
            SectionTitle(tr("CLI 账号", "CLI accounts"))
            for (a in accounts) Muted((a.str("label") ?: a.string("id")) + " · " + (a.obj("live")?.str("state") ?: "—"), size = 12)
        }
        Gap(24)
    }
    rename?.let { cur ->
        var t by remember { mutableStateOf(cur) }
        AlertDialog(onDismissRequest = { rename = null }, title = { Text(tr("重命名渠道", "Rename channel")) },
            text = { OutlinedTextField(t, { t = it }, singleLine = true) },
            confirmButton = { TextButton(onClick = { rename = null; model.exec({ it.patchChannel(s.id, json("name" to t.trim())) }) { reload() } }) { Text(tr("保存", "Save")) } },
            dismissButton = { TextButton(onClick = { rename = null }) { Text(tr("取消", "Cancel")) } })
    }
    if (confirmDelete) AlertDialog(onDismissRequest = { confirmDelete = false }, title = { Text(tr("删除这个渠道？", "Delete this channel?")) },
        text = { Text(tr("渠道和它的全部 Key 都会从电脑上删除。", "The channel and all its keys are removed from the computer.")) },
        confirmButton = { TextButton(onClick = { confirmDelete = false; model.exec({ it.deleteChannel(s.id) }) { model.back() } }) { Text(tr("删除", "Delete"), color = MaterialTheme.colorScheme.error) } },
        dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text(tr("取消", "Cancel")) } })
}
