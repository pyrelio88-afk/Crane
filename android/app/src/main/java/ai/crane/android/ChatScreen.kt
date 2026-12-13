package ai.crane.android

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.derivedStateOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.crane.core.Block
import ai.crane.core.BlockKind
import ai.crane.core.Row as TRow
import ai.crane.core.Span
import kotlinx.coroutines.launch

private fun annotate(b: Block, codeBg: androidx.compose.ui.graphics.Color): AnnotatedString {
    if (b.spans.isEmpty()) return AnnotatedString(b.text)
    return buildAnnotatedString {
        append(b.text)
        for (s in b.spans) {
            val style = when (s.style) {
                Span.Style.Bold -> SpanStyle(fontWeight = FontWeight.Bold)
                Span.Style.Code -> SpanStyle(fontFamily = FontFamily.Monospace, background = codeBg)
                Span.Style.CodeBlock -> SpanStyle(fontFamily = FontFamily.Monospace, background = codeBg, fontSize = 13.sp)
                Span.Style.Heading -> SpanStyle(fontWeight = FontWeight.Bold, fontSize = 17.sp)
            }
            addStyle(style, s.start, s.end)
        }
    }
}

/** 整条消息的完整文本（一条长消息被切成多块，复制整条要拼回去）。 */
private fun fullText(row: TRow?): String = when (row) {
    is TRow.User -> row.text
    is TRow.Assistant -> row.text
    is TRow.Tool -> row.name + "\n" + row.args + (row.output?.let { "\n\n$it" } ?: "")
    is TRow.Approval -> row.tool + "\n" + row.args + row.plan
    is TRow.Notice -> row.text
    is TRow.Error -> row.text
    null -> ""
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun ChatScreen(model: AppModel, screen: Screen.Chat) {
    val chat = remember(screen.rid, screen.sid) { model.chat(screen.rid, screen.sid, screen.roleName) }
    val listState = rememberLazyListState()
    val scope = rememberCoroutineScope()
    DisposableEffect(chat) {
        chat.listState = listState
        chat.open()
        onDispose { if (chat.listState === listState) chat.listState = null }
    }
    var draft by remember { mutableStateOf("") }
    var steer by remember { mutableStateOf(false) }
    var menuFor by remember { mutableStateOf<Block?>(null) }
    var selectRow by remember { mutableStateOf<TRow?>(null) }
    var toolDetail by remember { mutableStateOf<TRow.Tool?>(null) }
    var showCheckpoints by remember { mutableStateOf(false) }
    var showMore by remember { mutableStateOf(false) }
    val attachments = remember(screen.rid, screen.sid) { Attachments() }
    val context = LocalContext.current
    val c = MaterialTheme.colorScheme
    val codeBg = c.surfaceVariant
    val notAtBottom by remember { derivedStateOf { listState.firstVisibleItemIndex > 2 } }

    Column(Modifier.fillMaxSize().imePadding()) {
        // 顶栏
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(screen.title, fontWeight = FontWeight.SemiBold, fontSize = 17.sp, maxLines = 1)
                val st = chat.status ?: if (chat.loading) tr("正在同步历史消息…", "Loading conversation…") else if (chat.running) tr("电脑正在执行…", "Working…") else tr("就绪", "Ready")
                Muted(screen.roleName + " · " + st, Modifier.testTag("chat_status"), size = 12)
            }
            TextButton(onClick = {
                scope.launch {
                    val total = listState.layoutInfo.totalItemsCount
                    if (total > 0) listState.scrollToItem(total - 1)
                }
            }, modifier = Modifier.testTag("jump_earliest")) { Text(tr("最早", "Oldest"), fontSize = 13.sp) }
            IconButton(onClick = { showMore = true }, modifier = Modifier.testTag("chat_more")) {
                CraneGlyph(Glyph.More, tr("更多会话操作", "More conversation actions"), side = 20)
            }
        }
        if (chat.unauthorized) Text(tr("此手机授权已失效，请重新配对。", "This phone was revoked. Pair it again to reconnect."), color = c.error, modifier = Modifier.padding(horizontal = 12.dp))
        chat.error?.let { err ->
            Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(err, color = c.error, fontSize = 13.sp, modifier = Modifier.weight(1f))
                TextButton(onClick = { chat.clearError() }) { Text(tr("关闭", "Dismiss")) }
            }
        }
        ModeBar(chat)
        ExecutionChip(model, screen.rid, screen.sid, chat.running)
        TodoPanel(chat)

        Box(Modifier.weight(1f).fillMaxWidth()) {
            LazyColumn(
                state = listState,
                reverseLayout = true,
                modifier = Modifier.fillMaxSize().testTag("chat_list"),
                contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 12.dp, vertical = 8.dp),
            ) {
                val tail = chat.streamTail
                if (tail != null) item(key = tail.key, contentType = "stream") { BlockView(tail, screen.roleName, codeBg, chat, onLong = {}) }
                val sb = chat.streamBlocks
                items(count = sb.size, key = { sb[sb.size - 1 - it].key }, contentType = { "stream" }) { i ->
                    BlockView(sb[sb.size - 1 - i], screen.roleName, codeBg, chat, onLong = {})
                }
                val bl = chat.blocks
                items(count = bl.size, key = { bl[bl.size - 1 - it].key }, contentType = { bl[bl.size - 1 - it].kind.ordinal }) { i ->
                    val b = bl[bl.size - 1 - i]
                    BlockView(b, screen.roleName, codeBg, chat, onLong = { menuFor = b }, onTool = { toolDetail = it })
                }
            }
            if (notAtBottom) {
                Button(onClick = { scope.launch { listState.scrollToItem(0) } }, modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp).testTag("jump_latest")) { Text(tr("回到最新", "Latest")) }
            }
        }

        // 输入区
        if (!chat.running) AttachmentBar(model, screen.rid, screen.sid, attachments)
        Row(Modifier.fillMaxWidth().padding(8.dp), verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(
                value = draft, onValueChange = { draft = it },
                modifier = Modifier.weight(1f).heightIn(max = 160.dp).testTag("composer"),
                placeholder = { Text(if (chat.running) (if (steer) tr("插话：本轮内告诉它…", "Steer this turn…") else tr("排队：这一轮结束后发送…", "Queue for next turn…")) else tr("向电脑发送消息或指令…", "Send message or command to computer…"), fontSize = 14.sp) },
                maxLines = 5,
            )
            Column(Modifier.padding(start = 6.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                if (chat.running) {
                    TextButton(onClick = { chat.cancel() }, modifier = Modifier.testTag("stop")) { Text(tr("停止", "Stop"), color = c.error) }
                }
                Button(
                    onClick = {
                        val t = draft.trim()
                        val imgs = if (chat.running) emptyList() else attachments.paths.toList()
                        if (t.isEmpty() && imgs.isEmpty()) return@Button
                        if (attachments.uploading > 0) { model.message = tr("图片还在上传", "Images are still uploading"); return@Button }
                        draft = ""
                        if (chat.running) chat.enqueue(t, steer)
                        else { attachments.paths.clear(); chat.send(t, imgs) { failed -> if (draft.isEmpty()) draft = failed; if (attachments.paths.isEmpty()) attachments.paths.addAll(imgs) } }
                    },
                    modifier = Modifier.testTag("send"),
                ) { Text(if (chat.running) (if (steer) tr("插话", "Steer") else tr("排队", "Queue")) else tr("发送", "Send")) }
                if (chat.running) Chip(if (steer) tr("插话", "Steer") else tr("排队", "Queue"), steer, Modifier.padding(top = 2.dp)) { steer = !steer }
            }
        }
    }

    menuFor?.let { b ->
        AlertDialog(
            onDismissRequest = { menuFor = null },
            title = { Text(tr("这条消息", "This message")) },
            text = {
                Column {
                    TextButton(onClick = { copyText(context, fullText(b.row)); menuFor = null; model.message = tr("已复制整条", "Copied") }) { Text(tr("复制整条", "Copy message")) }
                    TextButton(onClick = { selectRow = b.row; menuFor = null }) { Text(tr("选择文本", "Select text")) }
                    val eid = b.row?.eventId ?: -1
                    if (eid > 0) TextButton(onClick = {
                        menuFor = null
                        model.exec({ it.fork(screen.rid, screen.sid, eid) }) { forked ->
                            val nsid = forked.str("id") ?: forked.str("sessionId")
                            if (nsid != null) model.push(Screen.Chat(screen.rid, nsid, tr("分叉：", "Fork: ") + screen.title, screen.roleName))
                        }
                    }) { Text(tr("从这里分叉新会话", "Fork from here")) }
                }
            },
            confirmButton = { TextButton(onClick = { menuFor = null }) { Text(tr("关闭", "Close")) } },
        )
    }
    selectRow?.let { r ->
        AlertDialog(
            onDismissRequest = { selectRow = null },
            text = { Box(Modifier.heightIn(max = 480.dp).verticalScroll(rememberScrollState())) { SelectionContainer { Text(fullText(r)) } } },
            confirmButton = { TextButton(onClick = { selectRow = null }) { Text(tr("完成", "Done")) } },
        )
    }
    toolDetail?.let { t ->
        AlertDialog(
            onDismissRequest = { toolDetail = null },
            title = { Text(t.name) },
            text = { Box(Modifier.heightIn(max = 480.dp).verticalScroll(rememberScrollState())) { SelectionContainer { Text(t.args + "\n\n" + (t.output ?: tr("（等待结果）", "(waiting for result)")), fontFamily = FontFamily.Monospace, fontSize = 12.sp) } } },
            confirmButton = { TextButton(onClick = { toolDetail = null }) { Text(tr("关闭", "Close")) } },
        )
    }
    if (showMore) {
        AlertDialog(
            onDismissRequest = { showMore = false },
            title = { Text(tr("会话操作", "Conversation")) },
            text = {
                Column {
                    TextButton(onClick = { showMore = false; model.push(Screen.Code(screen.rid, screen.sid, screen.title)) }, modifier = Modifier.testTag("open_code")) { Text(tr("代码工作区（改动 / 终端 / PR）", "Code workspace (changes / terminal / PR)")) }
                    TextButton(onClick = { showMore = false; showCheckpoints = true }) { Text(tr("检查点与回退", "Checkpoints & rewind")) }
                    TextButton(onClick = { showMore = false; chat.compact(null); model.message = tr("已请求压缩上下文", "Compaction requested") }) { Text(tr("压缩上下文", "Compact context")) }
                    TextButton(onClick = { showMore = false; model.exec({ it.fork(screen.rid, screen.sid, null) }) { f -> f.str("id")?.let { model.push(Screen.Chat(screen.rid, it, tr("分叉：", "Fork: ") + screen.title, screen.roleName)) } } }) { Text(tr("分叉整个会话", "Fork conversation")) }
                }
            },
            confirmButton = { TextButton(onClick = { showMore = false }) { Text(tr("关闭", "Close")) } },
        )
    }
    if (showCheckpoints) CheckpointsDialog(model, screen.rid, screen.sid) { showCheckpoints = false }
}

private fun kotlinx.serialization.json.JsonObject.str(k: String): String? = (this[k] as? kotlinx.serialization.json.JsonPrimitive)?.content

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun BlockView(b: Block, roleName: String, codeBg: androidx.compose.ui.graphics.Color, chat: ChatController, onLong: () -> Unit, onTool: (TRow.Tool) -> Unit = {}) {
    val c = MaterialTheme.colorScheme
    val topPad = if (b.first) 10.dp else 0.dp
    when (b.kind) {
        BlockKind.User -> {
            val text = remember(b) { annotate(b, codeBg) }
            Box(Modifier.fillMaxWidth().padding(top = topPad), contentAlignment = Alignment.CenterEnd) {
                Text(
                    text, color = c.onPrimary, fontSize = 15.sp,
                    modifier = Modifier.widthIn(max = 320.dp)
                        .background(c.primary, RoundedCornerShape(topStart = if (b.first) 14.dp else 4.dp, topEnd = if (b.first) 14.dp else 4.dp, bottomStart = if (b.last) 14.dp else 4.dp, bottomEnd = if (b.last) 14.dp else 4.dp))
                        .combinedClickable(onClick = {}, onLongClick = onLong)
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                )
            }
        }
        BlockKind.Assistant, BlockKind.Streaming -> {
            val text = remember(b) { annotate(b, codeBg) }
            Column(Modifier.fillMaxWidth().padding(top = topPad).combinedClickable(onClick = {}, onLongClick = onLong)) {
                if (b.first) Muted(roleName, size = 12)
                Text(text, fontSize = 15.sp, lineHeight = 22.sp)
            }
        }
        BlockKind.Tool -> {
            val t = b.row as TRow.Tool
            Column(
                Modifier.fillMaxWidth().padding(top = 6.dp)
                    .background(c.surfaceVariant, RoundedCornerShape(8.dp))
                    .combinedClickable(onClick = { onTool(t) }, onLongClick = onLong)
                    .padding(horizontal = 10.dp, vertical = 6.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    when (t.ok) {
                        true -> CraneGlyph(Glyph.Success, tr("成功", "Succeeded"))
                        false -> CraneGlyph(Glyph.Failure, tr("失败", "Failed"), color = c.error)
                        null -> CraneGlyph(Glyph.Waiting, tr("等待结果", "Waiting for result"))
                    }
                    Text(t.name, fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                }
                if (t.args.isNotEmpty()) Text(t.args, fontFamily = FontFamily.Monospace, fontSize = 12.sp, maxLines = 1, color = c.onSurfaceVariant)
                t.output?.let { Text(it, fontFamily = FontFamily.Monospace, fontSize = 12.sp, maxLines = 3, color = c.onSurfaceVariant) }
            }
        }
        BlockKind.Approval -> ApprovalCard(b.row as TRow.Approval, chat)
        BlockKind.Notice -> {
            val n = b.row as TRow.Notice
            val label = when {
                n.kind == "mode" -> tr("模式 → ", "Mode → ") + n.text
                n.kind.startsWith("plan:") -> tr("计划（", "Plan (") + n.kind.removePrefix("plan:") + "）" + n.text.take(200)
                n.kind == "checkpoint" -> tr("检查点：", "Checkpoint: ") + n.text
                n.kind == "rewind" -> tr("已回退：", "Rewound: ") + n.text
                n.kind == "compaction" -> tr("已压缩更早的上下文", "Earlier context compacted")
                n.kind == "forked" -> tr("从会话分叉：", "Forked from: ") + n.text
                n.kind == "model_switched" -> tr("模型 → ", "Model → ") + n.text
                n.kind.startsWith("queued:") -> (if (n.kind.endsWith("steer")) tr("插话：", "Steer: ") else tr("排队：", "Queued: ")) + n.text
                n.kind == "attempt_failed" -> tr("一次尝试失败：", "Attempt failed: ") + n.text
                else -> n.text
            }
            Muted(label, Modifier.fillMaxWidth().padding(vertical = 4.dp), size = 12)
        }
        BlockKind.Error -> Text(tr("错误：", "Error: ") + b.text, color = c.error, fontSize = 14.sp, modifier = Modifier.padding(top = 6.dp).combinedClickable(onClick = {}, onLongClick = onLong))
    }
}

@Composable
private fun ApprovalCard(a: TRow.Approval, chat: ChatController) {
    val c = MaterialTheme.colorScheme
    Column(
        Modifier.fillMaxWidth().padding(top = 8.dp)
            .background(c.surfaceVariant, RoundedCornerShape(10.dp))
            .padding(10.dp).testTag("approval_card"),
    ) {
        val title = if (a.kind == "plan") tr("提交计划等待审阅", "Plan ready for approval") else a.tool
        Text(tr("需要批准 · ", "Approval · ") + title, color = c.primary, fontWeight = FontWeight.SemiBold, fontSize = 14.sp)
        if (a.plan.isNotEmpty()) Text(a.plan, fontSize = 13.sp, maxLines = 12)
        else if (a.args.isNotEmpty()) Text(a.args, fontFamily = FontFamily.Monospace, fontSize = 12.sp, maxLines = 6)
        val decision = a.decision
        if (decision != null) {
            Muted(if (decision == "deny") tr("已拒绝", "Denied") else tr("已批准 · ", "Approved · ") + decision.removePrefix("allow:"), size = 12)
            return@Column
        }
        if (a.kind == "plan") {
            var fb by remember(a.requestId) { mutableStateOf("") }
            OutlinedTextField(fb, { fb = it }, Modifier.fillMaxWidth(), placeholder = { Text(tr("修改意见（如需调整）", "Revision feedback (optional)"), fontSize = 13.sp) })
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                SmallButton(tr("批准 → 执行", "Approve → Act")) { chat.decide(a.requestId, true, "once", "act") }
                SmallButton(tr("批准 → 边做边问", "Approve → Ask")) { chat.decide(a.requestId, true, "once", "ask") }
                SmallButton(tr("退回修改", "Revise")) { chat.decide(a.requestId, false, "once", null, fb) }
            }
        } else {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                SmallButton(tr("拒绝", "Deny")) { chat.decide(a.requestId, false, "once") }
                SmallButton(tr("仅此次", "Once"), Modifier.testTag("approve_once")) { chat.decide(a.requestId, true, "once") }
                SmallButton(tr("本会话", "Session")) { chat.decide(a.requestId, true, "session") }
                SmallButton(tr("始终", "Always")) { chat.decide(a.requestId, true, "always") }
            }
        }
    }
}

@Composable
private fun ModeBar(chat: ChatController) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 2.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        for ((id, label) in listOf("plan" to tr("规划", "Plan"), "ask" to tr("询问", "Ask"), "act" to tr("执行", "Act"))) {
            Chip(label, chat.mode == id, Modifier.testTag("mode_$id")) { if (chat.mode != id) chat.changeMode(id) }
        }
        if (chat.pendingInSession > 0) Text(tr("${chat.pendingInSession} 项待批准", "${chat.pendingInSession} pending"), color = MaterialTheme.colorScheme.primary, fontSize = 12.sp, modifier = Modifier.padding(start = 8.dp))
    }
}

@Composable
private fun TodoPanel(chat: ChatController) {
    val items = chat.todo
    if (items.isEmpty()) return
    var open by remember { mutableStateOf(false) }
    val done = items.count { it.status == "done" }
    Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp).background(MaterialTheme.colorScheme.surfaceVariant, RoundedCornerShape(8.dp)).padding(8.dp)) {
        Row(Modifier.fillMaxWidth().clickable { open = !open }.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(tr("当前待办 ", "Tasks ") + "$done/${items.size}", fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
            if (open) CraneGlyph(Glyph.Collapse, tr("收起", "Collapse")) else CraneGlyph(Glyph.Expand, tr("展开", "Expand"))
        }
        if (open) for (it in items) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                when (it.status) {
                    "done" -> CraneGlyph(Glyph.Done, tr("已完成", "Done"))
                    "in_progress" -> CraneGlyph(Glyph.InProgress, tr("进行中", "In progress"), color = MaterialTheme.colorScheme.primary)
                    else -> CraneGlyph(Glyph.Todo, tr("未开始", "Not started"))
                }
                Text(it.text, fontSize = 12.sp)
            }
        }
    }
}


@Composable
fun CheckpointsDialog(model: AppModel, rid: String, sid: String, onClose: () -> Unit) {
    var list by remember { mutableStateOf<List<kotlinx.serialization.json.JsonObject>?>(null) }
    var diff by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(rid, sid) { model.exec({ it.checkpoints(rid, sid) }) { list = it } }
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(tr("工作区检查点与回退", "Checkpoints & Rewind")) },
        text = {
            Column(Modifier.heightIn(max = 480.dp).verticalScroll(rememberScrollState())) {
                val l = list
                when {
                    l == null -> Muted(tr("正在读取…", "Loading…"))
                    l.isEmpty() -> Muted(tr("该对话暂无工作区检查点。", "No checkpoints recorded for this session yet."))
                    else -> l.forEach { cp ->
                        val cid = cp.str("id") ?: return@forEach
                        Column(Modifier.fillMaxWidth().padding(vertical = 4.dp)) {
                            Text(cid.take(8) + " · " + (cp.str("label") ?: ""), fontWeight = FontWeight.SemiBold, fontSize = 13.sp)
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                SmallButton(tr("查看差异", "Diff")) { model.exec({ it.checkpointDiff(rid, cid) }) { p -> diff = p.ifEmpty { tr("无文件变更。", "No file changes.") } } }
                                SmallButton(tr("回退至此", "Rewind")) {
                                    model.exec({ it.restoreCheckpoint(rid, cid, sid) }) { r ->
                                        val n = (r["files"] as? kotlinx.serialization.json.JsonArray)?.size ?: 0
                                        model.message = tr("工作区已回退（影响 $n 个文件）。", "Workspace rewound ($n file(s)).")
                                        onClose()
                                    }
                                }
                            }
                        }
                    }
                }
                diff?.let { Text(it, fontFamily = FontFamily.Monospace, fontSize = 11.sp, modifier = Modifier.padding(top = 8.dp)) }
            }
        },
        confirmButton = { TextButton(onClick = onClose) { Text(tr("关闭", "Close")) } },
    )
}

fun copyText(context: android.content.Context, text: String) {
    val cm = context.getSystemService(android.content.Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager
    cm.setPrimaryClip(android.content.ClipData.newPlainText("Crane", text))
}
