package ai.crane.core

import kotlinx.serialization.json.JsonObject

/** 时间线的一行（一条消息 / 一次工具调用 / 一个审批 / 一条提示）。key 稳定，列表按 key 复用。 */
sealed class Row {
    abstract val key: String
    abstract val eventId: Long

    data class User(override val key: String, override val eventId: Long, val text: String, val images: List<String>) : Row()
    data class Assistant(override val key: String, override val eventId: Long, val text: String, val model: String?, val partial: Boolean = false) : Row()
    data class Tool(override val key: String, override val eventId: Long, val callId: String, val name: String, val args: String, val output: String? = null, val ok: Boolean? = null) : Row()
    data class Approval(override val key: String, override val eventId: Long, val requestId: String, val kind: String, val tool: String, val args: String, val plan: String, val decision: String? = null) : Row()
    data class Notice(override val key: String, override val eventId: Long, val kind: String, val text: String) : Row()
    data class Error(override val key: String, override val eventId: Long, val text: String) : Row()
}

data class TodoItem(val text: String, val status: String)

/** reducer 一次 apply 的结果，界面据此决定刷新什么。 */
enum class Change { None, Rows, Stream, Meta }

/**
 * 事件 → 行。规则：
 * - 持久事件按 id 去重（重连回放、分页补齐都安全）；临时事件（delta/thought/status）不带 id。
 * - 流式 delta 只改「正在输出」那一段文本（[stream]），不动行列表；assistant 到达时把它定稿成一行。
 * - 工具调用与结果按 callId 配对到同一行；审批与决定按 requestId 配对。
 * - 不认识的事件类型照常收下、不显示（Core 允许老客户端保留未知事件）。
 */
class TimelineReducer {
    val rows = ArrayList<Row>()
    var lastId = 0L; private set
    var mode: String = "act"; private set
    var todo: List<TodoItem> = emptyList(); private set
    var status: String? = null; private set
    var running = false; private set
    /** 正在流式输出的文本；null 表示当前没有流式行。 */
    var stream: StringBuilder? = null; private set
    /** 行结构版本号：每次增删改行 +1。 */
    var version = 0L; private set

    private val toolIndex = HashMap<String, Int>()
    private val approvalIndex = HashMap<String, Int>()

    fun reset() {
        rows.clear(); toolIndex.clear(); approvalIndex.clear()
        lastId = 0; mode = "act"; todo = emptyList(); status = null; running = false; stream = null; version++
    }

    fun applyAll(events: List<JsonObject>): Boolean { var changed = false; for (e in events) if (apply(e) != Change.None) changed = true; return changed }

    fun apply(ev: JsonObject): Change {
        val type = ev.string("type")
        val id = ev.long("id")
        if (id != null) {
            if (id <= lastId) return Change.None
            lastId = id
        }
        val eid = id ?: -1L
        return when (type) {
            "delta" -> {
                val s = stream ?: StringBuilder().also { stream = it }
                if (ev.bool("snapshot")) { s.setLength(0) }
                s.append(ev.string("text"))
                running = true
                Change.Stream
            }
            "thought" -> Change.None
            "status" -> { status = ev.str("text"); Change.Meta }
            "user" -> { endStream(); running = true; add(Row.User("e$eid", eid, ev.string("text"), ev.strings("images"))) }
            "assistant" -> {
                val text = ev.string("text")
                stream = null
                if (text.isEmpty()) { version++; Change.Rows } else add(Row.Assistant("e$eid", eid, text, ev.str("model")))
            }
            "tool_call" -> {
                endStream()
                val call = ev.obj("call")
                val callId = call?.str("id") ?: "c$eid"
                val row = Row.Tool("t$callId", eid, callId, call?.str("name") ?: "tool", call?.obj("args")?.toString() ?: "")
                toolIndex[callId] = rows.size
                add(row)
            }
            "tool_result" -> {
                val callId = ev.string("callId")
                val idx = toolIndex[callId]
                if (idx != null && idx < rows.size) {
                    val t = rows[idx] as Row.Tool
                    rows[idx] = t.copy(output = ev.string("output"), ok = ev["ok"]?.let { ev.bool("ok") })
                    version++; Change.Rows
                } else add(Row.Tool("t$callId", eid, callId, ev.str("name") ?: "tool", "", ev.string("output"), ev.bool("ok")))
            }
            "approval" -> {
                endStream()
                val requestId = ev.string("requestId")
                if (requestId.isEmpty() || approvalIndex.containsKey(requestId)) return Change.None
                val call = ev.obj("call")
                approvalIndex[requestId] = rows.size
                add(Row.Approval("a$requestId", eid, requestId, ev.str("kind") ?: "tool", call?.str("name") ?: "Action", call?.obj("args")?.toString() ?: "", ev.string("plan")))
            }
            "approval_decision" -> {
                val requestId = ev.string("requestId")
                val idx = approvalIndex[requestId] ?: return Change.None
                val a = rows[idx] as Row.Approval
                val decision = if (ev.bool("allow")) "allow:" + (ev.str("scope") ?: "once") else "deny"
                rows[idx] = a.copy(decision = decision)
                version++; Change.Rows
            }
            "mode" -> { mode = ev.str("mode") ?: mode; add(Row.Notice("e$eid", eid, "mode", mode)) }
            "todo" -> {
                todo = ev.objects("items").map { TodoItem(it.string("text"), it.str("status") ?: "pending") }
                Change.Meta
            }
            "plan" -> add(Row.Notice("e$eid", eid, "plan:" + ev.string("status"), ev.string("plan")))
            "checkpoint" -> add(Row.Notice("e$eid", eid, "checkpoint", ev.string("label")))
            "rewind" -> add(Row.Notice("e$eid", eid, "rewind", ev.string("label")))
            "compaction" -> add(Row.Notice("e$eid", eid, "compaction", ev.string("summary").take(400)))
            "forked" -> add(Row.Notice("e$eid", eid, "forked", ev.string("fromSessionId")))
            "model_switched" -> add(Row.Notice("e$eid", eid, "model_switched", ev.string("to")))
            "queued" -> add(Row.Notice("e$eid", eid, "queued:" + ev.string("mode"), ev.string("text")))
            "attempt_failed" -> add(Row.Notice("e$eid", eid, "attempt_failed", ev.string("message")))
            "handoff_compacted" -> add(Row.Notice("e$eid", eid, "handoff", ev.string("toRuntime")))
            "error" -> { endStream(); add(Row.Error("e$eid", eid, ev.string("text"))) }
            "done" -> {
                endStream()
                running = false
                status = null
                Change.Rows
            }
            else -> Change.None
        }
    }

    /** 没等到 assistant 就结束（取消/出错/开始工具调用）：把已经输出的部分定稿成一行。 */
    private fun endStream() {
        val s = stream ?: return
        stream = null
        if (s.isNotEmpty()) { rows.add(Row.Assistant("p${lastId}_${rows.size}", lastId, s.toString(), null, partial = true)); version++ }
    }

    private fun add(row: Row): Change { rows.add(row); version++; return Change.Rows }

    fun pendingApprovals(): List<Row.Approval> = rows.filterIsInstance<Row.Approval>().filter { it.decision == null }
}
