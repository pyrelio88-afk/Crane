package ai.crane.android

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import ai.crane.core.ApiError
import ai.crane.core.Block
import ai.crane.core.Blocks
import ai.crane.core.Change
import ai.crane.core.CoreApi
import ai.crane.core.Row
import ai.crane.core.SessionStream
import ai.crane.core.StreamChunker
import ai.crane.core.StreamState
import ai.crane.core.TimelineCursor
import ai.crane.core.TimelineReducer
import ai.crane.core.TimelineSync
import ai.crane.core.TodoItem
import java.util.IdentityHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.JsonObject

/**
 * 一个会话的对话区状态。所有解析、归并、切块都在单独的 worker 线程；主线程只拿到切好的块。
 * - blocks：已定稿的块（按时间正序）；streamBlocks + streamTail：正在流式输出那条消息（只有尾巴在变）。
 * - 流式 delta 按 33 ms 合帧，一帧最多改一次尾巴。
 * - 离开会话时停流、保留内存（最近 3 个）；回来时从游标增量同步，再接上实时流。
 */
class ChatController(
    val api: CoreApi,
    val rid: String,
    val sid: String,
    val roleName: String,
    private val io: ExecutorService,
) {
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "crane-chat").apply { isDaemon = true } }
    private val path = SessionStream.sessionPath(rid, sid)

    val blocks = mutableStateListOf<Block>()
    val streamBlocks = mutableStateListOf<Block>()
    var streamTail by mutableStateOf<Block?>(null); private set
    var loading by mutableStateOf(true); private set
    var running by mutableStateOf(false); private set
    var status by mutableStateOf<String?>(null); private set
    var error by mutableStateOf<String?>(null); private set
    var mode by mutableStateOf("act"); private set
    var todo by mutableStateOf<List<TodoItem>>(emptyList()); private set
    var unauthorized by mutableStateOf(false); private set
    var pendingInSession by mutableIntStateOf(0); private set
    /** 打开耗时（毫秒）：从 open() 到首屏块就绪，供实测日志。 */
    var openMs by mutableStateOf<Long?>(null); private set

    /** 界面挂上的列表状态；在底部时新内容到来就跟随（requestScrollToItem，不受按 key 锚定影响）。 */
    var listState: LazyListState? = null

    // ---- worker 线程独占 ----
    private val reducer = TimelineReducer()
    private var cursor = TimelineCursor(0)
    private var stream: SessionStream? = null
    private var publishedRows: List<Row> = emptyList()
    private var publishedBlockCount = 0
    private val blockCache = IdentityHashMap<Row, List<Block>>()
    private val rowStart = ArrayList<Int>()
    private var chunker = StreamChunker()
    private var flushScheduled = false
    private var opened = false
    @Volatile private var closed = false

    fun open() {
        val t0 = SystemClock.elapsedRealtime()
        worker.execute {
            if (closed) return@execute
            if (!opened) {
                try {
                    val (cur, run) = TimelineSync.open(api.client, path) { evs, c, replace -> if (replace) reducer.reset(); reducer.applyAll(evs); cursor = c }
                    cursor = cur
                    opened = true
                    publishRows(full = true, runningFromServer = run)
                    val ms = SystemClock.elapsedRealtime() - t0
                    android.util.Log.i("CraneChat", "open $rid/$sid rows=${reducer.rows.size} cursor=${cursor.id} running=$run ${ms}ms")
                    main.post { openMs = ms }
                } catch (e: Exception) { android.util.Log.w("CraneChat", "open failed $rid/$sid", e); fail(e); return@execute }
            } else {
                try {
                    val (cur, run) = TimelineSync.sync(api.client, path, cursor) { evs, c, replace -> if (replace) { reducer.reset(); publishedRows = emptyList(); rowStart.clear(); publishedBlockCount = 0 }; reducer.applyAll(evs); cursor = c }
                    cursor = cur
                    publishRows(full = false, runningFromServer = run)
                } catch (e: Exception) { fail(e); return@execute }
            }
            startStream()
        }
    }

    private fun fail(e: Exception) {
        main.post {
            loading = false
            if (e is ApiError && e.unauthorized) unauthorized = true
            error = e.message ?: e.javaClass.simpleName
        }
    }

    private fun startStream() {
        stream?.close()
        stream = SessionStream(api.client, rid, sid, cursor.id, cursor.epoch, object : SessionStream.Listener {
            override fun onEvent(event: JsonObject) { worker.execute { handleEvent(event) } }
            override fun onState(state: StreamState) {
                android.util.Log.i("CraneChat", "stream $rid/$sid $state")
                main.post {
                    when (state) {
                        StreamState.Unauthorized -> unauthorized = true
                        StreamState.Reconnecting -> status = tr("重连中…", "Reconnecting…")
                        StreamState.Open -> if (status == tr("重连中…", "Reconnecting…")) status = null
                        else -> {}
                    }
                }
            }
            override fun onCursorReset(lastEventId: Long) {
                // Core 换代：从 0 重新同步（只重来一次由 TimelineSync 保证），再接实时流
                worker.execute {
                    try {
                        reducer.reset(); publishedRows = emptyList(); rowStart.clear(); publishedBlockCount = 0; chunker = StreamChunker()
                        val (cur, run) = TimelineSync.sync(api.client, path, TimelineCursor(0)) { evs, c, replace -> if (replace) { reducer.reset(); publishedRows = emptyList(); rowStart.clear(); publishedBlockCount = 0 }; reducer.applyAll(evs); cursor = c }
                        cursor = cur
                        publishRows(full = true, runningFromServer = run)
                        startStream()
                    } catch (e: Exception) { fail(e) }
                }
            }
        }).start()
    }

    private fun handleEvent(ev: JsonObject) {
        when (reducer.apply(ev)) {
            Change.Rows -> publishRows(full = false, runningFromServer = null)
            Change.Stream -> scheduleFlush()
            Change.Meta -> publishMeta()
            Change.None -> {}
        }
        val id = ev["id"]?.toString()?.toLongOrNull()
        if (id != null && id > cursor.id) cursor = cursor.copy(id = id)
    }

    private fun scheduleFlush() {
        if (flushScheduled) return
        flushScheduled = true
        worker.schedule({ flushScheduled = false; flushStream() }, 33, TimeUnit.MILLISECONDS)
    }

    private fun flushStream() {
        val s = reducer.stream ?: return
        val added = chunker.update(s.toString())
        val newCompleted = if (added) ArrayList(chunker.completed) else null
        val tail = chunker.tail
        main.post {
            val follow = atBottom()
            if (newCompleted != null) {
                // 只追加新完成的块，已有块不动
                for (i in streamBlocks.size until newCompleted.size) streamBlocks.add(newCompleted[i])
            }
            streamTail = tail
            running = true
            if (follow && newCompleted != null) listState?.requestScrollToItem(0)
        }
    }

    /** 行有变化：找到第一处变动的行，只重切它之后的行，主线程只替换列表尾部。 */
    private fun publishRows(full: Boolean, runningFromServer: Boolean?) {
        val rows = reducer.rows
        var first = 0
        if (!full) {
            // 第一处不同的行；前 n 行都没变时从 n 开始（新追加的行、或尾部被删掉的行）。
            // 之前初值写成 rows.size，新会话里追加的行（用户消息、回复）永远发布不出去。
            val n = minOf(rows.size, publishedRows.size)
            first = n
            for (i in 0 until n) if (rows[i] !== publishedRows[i]) { first = i; break }
        }
        val streamGone = reducer.stream == null
        if (streamGone) chunker = StreamChunker()
        val meta = snapshotMeta(runningFromServer)
        if (!full && first == rows.size && rows.size == publishedRows.size) {
            main.post { if (streamGone) { streamBlocks.clear(); streamTail = null }; applyMeta(meta); loading = false }
            return
        }
        if (full) blockCache.clear()
        val removeFrom = if (full) 0 else if (first < rowStart.size) rowStart[first] else publishedBlockCount
        if (!full) for (i in first until publishedRows.size) { val old = publishedRows[i]; if (i >= rows.size || rows[i] !== old) blockCache.remove(old) }
        while (rowStart.size > first) rowStart.removeAt(rowStart.size - 1)
        val tailBlocks = ArrayList<Block>()
        var flat = removeFrom
        for (i in first until rows.size) {
            val r = rows[i]
            val bs = blockCache[r] ?: Blocks.forRow(r).also { blockCache[r] = it }
            rowStart.add(flat)
            flat += bs.size
            tailBlocks.addAll(bs)
        }
        publishedBlockCount = flat
        publishedRows = ArrayList(rows)
        main.post {
            val follow = atBottom()
            if (full) { blocks.clear(); blocks.addAll(tailBlocks) }
            else {
                if (removeFrom < blocks.size) blocks.removeRange(removeFrom, blocks.size)
                blocks.addAll(tailBlocks)
            }
            if (streamGone) { streamBlocks.clear(); streamTail = null }
            applyMeta(meta)
            loading = false
            if (follow) listState?.requestScrollToItem(0)
        }
    }

    private data class Meta(val running: Boolean, val status: String?, val mode: String, val todo: List<TodoItem>, val pending: Int)

    private fun snapshotMeta(runningFromServer: Boolean?) = Meta(runningFromServer ?: reducer.running, reducer.status, reducer.mode, reducer.todo, reducer.pendingApprovals().size)

    private fun publishMeta() { val m = snapshotMeta(null); main.post { applyMeta(m) } }

    private fun applyMeta(m: Meta) { running = m.running; status = m.status; mode = m.mode; todo = m.todo; pendingInSession = m.pending }

    private fun atBottom(): Boolean {
        val ls = listState ?: return true
        return ls.firstVisibleItemIndex == 0 && ls.firstVisibleItemScrollOffset < 48
    }

    fun onModeChanged(m: String?) { if (m != null) mode = m }

    /** 离开会话：停流，保留已同步的内容。 */
    fun pause() { worker.execute { stream?.close(); stream = null } }

    fun close() { closed = true; stream?.close(); worker.shutdownNow() }

    // ---- 动作（都在 io 线程，失败写进 error） ----
    private fun act(block: () -> Unit, after: () -> Unit = {}) {
        io.execute {
            try { block(); main.post(after) }
            catch (e: Exception) { main.post { if (e is ApiError && e.unauthorized) unauthorized = true; error = e.message ?: e.javaClass.simpleName } }
        }
    }

    fun clearError() { error = null }

    /** 发送；失败时把草稿还回去（与老版一致：发送失败且用户没再改输入框时还原）。 */
    fun send(text: String, images: List<String> = emptyList(), model: String? = null, providerInstanceId: String? = null, onFail: (String) -> Unit) {
        val m = mode
        running = true
        io.execute {
            try { api.send(rid, sid, text, m, images, model, providerInstanceId); android.util.Log.i("CraneChat", "sent $rid/$sid") }
            catch (e: Exception) { android.util.Log.w("CraneChat", "send failed $rid/$sid", e); main.post { running = false; error = e.message; onFail(text) } }
        }
    }

    /** 运行中再发：排队（下一轮）或插话（本轮内）。 */
    fun enqueue(text: String, steer: Boolean) = act({ api.enqueue(rid, sid, text, steer) })
    fun cancel() = act({ api.cancel(rid, sid) })
    fun changeMode(next: String) = act({ val actual = api.setMode(rid, sid, next); main.post { mode = actual } })
    fun decide(requestId: String, allow: Boolean, scope: String, mode: String? = null, feedback: String? = null) = act({ api.decide(requestId, allow, scope, mode, feedback) })
    fun compact(focus: String?) = act({ api.compact(rid, sid, focus) })
}
