package ai.crane.android

import android.app.Application
import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import ai.crane.core.ApiError
import ai.crane.core.CoreApi
import ai.crane.core.CoreClient
import ai.crane.core.EventBus
import ai.crane.core.OriginException
import ai.crane.core.PairLink
import ai.crane.core.PairResult
import ai.crane.core.Pairing
import ai.crane.core.ServerList
import ai.crane.core.ServerRecord
import ai.crane.core.StoreUnreadable
import ai.crane.core.StreamState
import ai.crane.core.ConnectionInfo
import ai.crane.core.int
import ai.crane.core.str
import ai.crane.core.string
import java.util.concurrent.Executors
import kotlinx.serialization.json.JsonObject

/** 一屏。栈顶是当前屏；返回键出栈。 */
sealed class Screen {
    data object Servers : Screen()
    data class Pair(val origin: String? = null, val code: String? = null, val cert: String? = null, val error: String? = null) : Screen()
    data class Home(val tab: Int = 0) : Screen()
    data class Sessions(val role: JsonObject) : Screen()
    data class Chat(val rid: String, val sid: String, val title: String, val roleName: String) : Screen()
    data class Video(val director: JsonObject) : Screen()
    data class VideoProject(val director: JsonObject, val project: JsonObject) : Screen()
    data class Channel(val id: String) : Screen()
    data object NewChannel : Screen()
    data class Room(val id: String, val title: String) : Screen()
    data class WebBot(val bot: JsonObject) : Screen()
    data class Code(val rid: String, val sid: String, val title: String) : Screen()
    data object NewCliAccount : Screen()
}

sealed class StoreState {
    data object Loading : StoreState()
    data class Ready(val list: ServerList) : StoreState()
    data class Unreadable(val reason: String) : StoreState()
}

class AppModel(app: Application) : AndroidViewModel(app) {
    private val main = Handler(Looper.getMainLooper())
    val io = Executors.newCachedThreadPool()
    private val store = SecureStore(app)

    var storeState by mutableStateOf<StoreState>(StoreState.Loading); private set
    val stack = mutableStateListOf<Screen>(Screen.Servers)
    val top: Screen get() = stack.last()

    var server by mutableStateOf<ServerRecord?>(null); private set
    var api: CoreApi? = null; private set
    var pendingApprovals by mutableIntStateOf(0); private set
    var busy by mutableStateOf<String?>(null)
    var message by mutableStateOf<String?>(null)
    var pairCheck by mutableStateOf<PairResult?>(null)
    var revoked by mutableStateOf(false)
    /** 全局事件计数：thread_updated 等到来时 +1，列表据此刷新。 */
    var threadsTick by mutableIntStateOf(0); private set
    var poolTick by mutableIntStateOf(0); private set
    fun bumpPool() { poolTick++ }
    var settingsTick by mutableIntStateOf(0); private set
    private var bus: EventBus? = null
    private val chats = LinkedHashMap<String, ChatController>()
    private var pendingLink: PairLink? = null

    init {
        // 读安全存储放后台线程，首帧不等 Keystore；读取从不写入
        io.execute {
            val st = try { StoreState.Ready(store.read()) } catch (e: StoreUnreadable) { StoreState.Unreadable(e.reason) } catch (e: Exception) { StoreState.Unreadable(e.javaClass.simpleName) }
            main.post {
                storeState = st
                pendingLink?.let { openPairLink(it); pendingLink = null }
            }
        }
    }

    fun ui(block: () -> Unit) { main.post(block) }

    fun push(s: Screen) { stack.add(s) }
    /** 记住主页当前 tab，从子页返回后不要掉回会话列表。 */
    fun setHomeTab(tab: Int) {
        val i = stack.indexOfLast { it is Screen.Home }
        if (i >= 0) stack[i] = Screen.Home(tab)
    }
    fun replaceTop(s: Screen) { if (stack.size > 1) stack[stack.size - 1] = s else { stack.clear(); stack.add(s) } }
    fun resetTo(vararg s: Screen) { stack.clear(); stack.addAll(s) }
    /** 返回；返回 false 表示已在最底层，交给系统退出。 */
    fun back(): Boolean {
        if (stack.size <= 1) return false
        val gone = stack.removeAt(stack.size - 1)
        if (gone is Screen.Chat) chats[gone.rid + "/" + gone.sid]?.pause()
        if (gone is Screen.Home) disconnect()
        return true
    }

    fun errorText(e: Throwable): String = when (e) {
        is OriginException -> when (e.code) {
            "origin_only" -> tr("请仅填写服务器 Origin（不要附带路径、账号或参数）。", "Enter a server origin only, without a path, credentials, query, or fragment.")
            "scheme" -> tr("地址必须以 http:// 或 https:// 开头。", "Server URL must start with http:// or https://.")
            "public_http" -> tr("明文 HTTP 仅允许局域网或 Tailscale 私网地址，公网连接请使用 HTTPS。", "HTTP is restricted to private LAN or Tailscale CGNAT addresses. Use HTTPS for public servers.")
            else -> tr("地址无效。", "Not a valid URL.")
        }
        is ApiError -> if (e.unauthorized) tr("令牌无效或已被吊销，请重新配对。", "This phone's token is invalid or was revoked. Pair again.") else (e.error ?: "HTTP ${e.status}")
        else -> e.message ?: tr("连接失败，请检查地址和网络。", "Connection failed. Check the URL and your network.")
    }

    // ---- 安全存储 ----
    val servers: List<ServerRecord> get() = (storeState as? StoreState.Ready)?.list?.records ?: emptyList()

    private fun mutateStore(f: (ServerList) -> ServerList) {
        val cur = (storeState as? StoreState.Ready)?.list ?: throw IllegalStateException("store not ready")
        val next = f(cur)
        store.write(next)
        main.post { storeState = StoreState.Ready(next) }
    }

    /** 恢复页：用户明确选择清除读不开的旧数据后才执行。 */
    fun clearUnreadableStore() {
        io.execute {
            try { store.clearUnreadable(); main.post { storeState = StoreState.Ready(ServerList.EMPTY); resetTo(Screen.Servers, Screen.Pair()) } }
            catch (e: Exception) { main.post { message = errorText(e) } }
        }
    }

    // ---- 配对 ----
    fun handleIntentLink(raw: String?) {
        val link = PairLink.parse(raw) ?: return
        if (storeState is StoreState.Loading) pendingLink = link else openPairLink(link)
    }

    private fun openPairLink(link: PairLink) {
        if (storeState is StoreState.Unreadable) return
        val err = if (link.complete) null else tr("配对二维码缺少服务器地址或一次性配对码。", "The QR link is missing its server or one-time code.")
        push(Screen.Pair(link.server, link.code, link.cert256, err))
    }

    fun pair(origin: String, code: String, cert: String, name: String) {
        if (origin.isBlank() || code.isBlank()) { message = tr("请输入服务器地址和配对码。", "Enter the server URL and one-time code."); return }
        busy = tr("正在安全配对…", "Pairing securely…")
        io.execute {
            try {
                val result = Pairing.pair(origin, code.trim(), cert, name)
                mutateStore { it.upsert(result.record) }
                main.post { busy = null; enter(result.record); pairCheck = result }
            } catch (e: Exception) {
                main.post { busy = null; replaceTop(Screen.Pair(origin, code, cert, errorText(e))) }
            }
        }
    }

    // ---- 连接 ----
    fun connect(record: ServerRecord) {
        busy = tr("正在连接电脑…", "Connecting…")
        io.execute {
            try {
                val client = CoreClient(record)
                client.get("/api/roles")
                // 顺带刷新备选地址；只有变了才写（用户点了连接，不是启动时）
                val alts = try { ConnectionInfo.alternates(client.get("/api/connection") as? JsonObject, record.origin) } catch (_: Exception) { null }
                val rec = if (alts != null && alts != record.addresses) record.withAddresses(alts).also { r -> try { mutateStore { it.update(r.deviceId) { r } } } catch (_: Exception) {} } else record
                main.post { busy = null; enter(rec, client) }
            } catch (e: Exception) {
                main.post {
                    busy = null
                    push(Screen.Pair(record.origin, null, record.cert256, errorText(e) + tr(" 如果权限已被吊销，请重新配对。", " Pair this phone again if access was revoked.")))
                }
            }
        }
    }

    private fun enter(record: ServerRecord, client: CoreClient = CoreClient(record)) {
        disconnect()
        server = record
        val a = CoreApi(client)
        api = a
        revoked = false
        resetTo(Screen.Servers, Screen.Home(0))
        bus = EventBus(client, object : EventBus.Listener {
            override fun onGlobal(type: String, event: JsonObject) { main.post { onGlobalEvent(type, event) } }
            override fun onState(state: StreamState) { if (state == StreamState.Unauthorized) main.post { revoked = true } }
        }).start()
        refreshApprovals()
    }

    fun disconnect() {
        bus?.close(); bus = null
        chats.values.forEach { it.close() }; chats.clear()
        api = null; server = null; pendingApprovals = 0
    }

    private fun onGlobalEvent(type: String, ev: JsonObject) {
        when (type) {
            "ready" -> { pendingApprovals = ev.int("pendingApprovals", pendingApprovals); refreshApprovals() }
            "approval_updated" -> refreshApprovals()
            "thread_updated", "turn_state" -> threadsTick++
            "mode_changed" -> chats[ev.string("roleId") + "/" + ev.string("sessionId")]?.onModeChanged(ev.str("mode"))
            "provider_instances_updated", "quotas_updated", "plugins_updated" -> poolTick++
            "settings_updated" -> settingsTick++
        }
    }

    fun refreshApprovals() {
        val a = api ?: return
        io.execute { try { val n = a.approvals().size; main.post { pendingApprovals = n } } catch (_: Exception) {} }
    }

    /** 最近打开的 3 个会话保留在内存里（离开时停流，回来时从游标增量同步）。 */
    fun chat(rid: String, sid: String, roleName: String): ChatController {
        val key = "$rid/$sid"
        val a = api ?: throw IllegalStateException("not connected")
        val c = chats.remove(key) ?: ChatController(a, rid, sid, roleName, io)
        chats[key] = c
        while (chats.size > 3) { val first = chats.keys.first(); chats.remove(first)?.close() }
        return c
    }

    fun forget(record: ServerRecord) {
        io.execute {
            try { mutateStore { it.remove(record.deviceId) }; main.post { if (server?.deviceId == record.deviceId) disconnect(); resetTo(Screen.Servers) } }
            catch (e: Exception) { main.post { message = errorText(e) } }
        }
    }

    fun revoke(record: ServerRecord) {
        busy = tr("正在吊销…", "Revoking this phone…")
        io.execute {
            try {
                CoreClient(record).delete("/api/devices/" + record.deviceId)
                mutateStore { it.remove(record.deviceId) }
                main.post { busy = null; disconnect(); resetTo(Screen.Servers) }
            } catch (e: Exception) { main.post { busy = null; message = errorText(e) } }
        }
    }

    /** 后台执行一个调用，成功回主线程，失败弹提示。 */
    fun <T> exec(call: (CoreApi) -> T, done: (T) -> Unit = {}) = exec(call, failed = null, done = done)

    /** 对话框可就地显示错误与重试，不再叠加全局提示。 */
    fun <T> exec(call: (CoreApi) -> T, failed: ((String) -> Unit)?, done: (T) -> Unit) {
        val a = api ?: run {
            failed?.invoke(tr("未连接到电脑。", "Not connected to the computer."))
            return
        }
        io.execute {
            try { val r = call(a); main.post { done(r) } }
            catch (e: Exception) { main.post {
                if (e is ApiError && e.unauthorized) revoked = true
                if (failed != null) failed(errorText(e)) else message = errorText(e)
            } }
        }
    }

    /** 同 [exec]，但失败不弹提示（用于后台补充信息，如执行方式摘要、引导步骤）。 */
    fun <T> quiet(call: (CoreApi) -> T, done: (T) -> Unit = {}) {
        val a = api ?: return
        io.execute { try { val r = call(a); main.post { done(r) } } catch (_: Exception) {} }
    }

    override fun onCleared() { disconnect(); io.shutdownNow() }
}
