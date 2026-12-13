package ai.crane.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** Core HTTP 接口的薄封装（路径与形状逐条对照 src/server.ts）。所有调用都是阻塞的，界面层放到后台线程。 */
class CoreApi(val client: CoreClient) {
    private fun enc(s: String) = SessionStream.enc(s)
    private fun sp(rid: String, sid: String) = SessionStream.sessionPath(rid, sid)
    private fun list(e: JsonElement): List<JsonObject> = (e as? JsonArray)?.mapNotNull { it as? JsonObject } ?: emptyList()

    // ---- 角色与会话 ----
    fun roles(): List<JsonObject> = list(client.get("/api/roles"))
    fun sessions(rid: String): List<JsonObject> = list(client.get("/api/roles/${enc(rid)}/sessions"))
    fun createSession(rid: String, greet: Boolean = false): JsonObject = client.post("/api/roles/${enc(rid)}/sessions", json("greet" to greet)) as JsonObject
    fun renameSession(rid: String, sid: String, title: String): JsonElement = client.patch(sp(rid, sid), json("title" to title))
    fun deleteSession(rid: String, sid: String): JsonElement = client.delete(sp(rid, sid))
    /** 发送一条消息；Core 返回本轮 SSE，确认 2xx 后即断开，这一轮在电脑上继续跑（停止走 /cancel）。 */
    fun send(rid: String, sid: String, text: String, mode: String?, images: List<String> = emptyList(), model: String? = null, providerInstanceId: String? = null) =
        client.postAndRelease(sp(rid, sid) + "/messages", json("text" to text, "mode" to mode, "images" to images.takeIf { it.isNotEmpty() }, "model" to model, "providerInstanceId" to providerInstanceId))
    fun cancel(rid: String, sid: String): JsonElement = client.post(sp(rid, sid) + "/cancel")
    fun setMode(rid: String, sid: String, mode: String): String = (client.post(sp(rid, sid) + "/mode", json("mode" to mode)) as? JsonObject)?.str("mode") ?: mode
    /** 排队（steer=false）或插话（steer=true）。 */
    fun enqueue(rid: String, sid: String, text: String, steer: Boolean): JsonElement = client.post(sp(rid, sid) + "/queue", json("text" to text, "steer" to steer))
    fun queue(rid: String, sid: String): JsonObject = client.get(sp(rid, sid) + "/queue") as JsonObject
    fun removeQueued(rid: String, sid: String, qid: String): JsonElement = client.delete(sp(rid, sid) + "/queue/" + enc(qid))
    fun fork(rid: String, sid: String, upToEventId: Long?): JsonObject = client.post(sp(rid, sid) + "/fork", json("upToEventId" to upToEventId)) as JsonObject
    fun compact(rid: String, sid: String, focus: String?): JsonElement = client.call("POST", sp(rid, sid) + "/compact", json("focus" to focus), readTimeoutMs = 180_000)
    fun state(rid: String, sid: String): JsonObject = client.get(sp(rid, sid) + "/state") as JsonObject
    fun executionOptions(rid: String): List<JsonObject> = (client.get("/api/execution-options/${enc(rid)}") as? JsonObject)?.objects("accounts") ?: emptyList()

    // ---- 图片附件：先上传到角色（或会话绑定的工作树）工作区 uploads/，发送时按相对路径引用 ----
    /** 上传一张图片（png/jpg/gif/webp，≤ [MAX_IMAGE_BYTES]），返回工作区内的相对路径。 */
    fun uploadImage(rid: String, sid: String, name: String, bytes: ByteArray): String {
        require(bytes.isNotEmpty()) { "empty image" }
        require(bytes.size <= MAX_IMAGE_BYTES) { "image too large" }
        val data = java.util.Base64.getEncoder().encodeToString(bytes)
        val r = client.call("POST", "/api/roles/${enc(rid)}/uploads?session=" + enc(sid), json("name" to name, "data" to data), readTimeoutMs = 60_000) as JsonObject
        return r.str("path") ?: throw IllegalStateException("upload: no path")
    }

    // ---- 执行方式（供应商 / 账号 / 模型），按会话切换；运行中切换从下一轮生效 ----
    fun threadRuntime(rid: String, sid: String): JsonObject = client.get("/api/threads/${enc(rid)}/${enc(sid)}/switch-runtime") as JsonObject
    /** execution = null 表示回到默认配置；否则 {kind:"pool",providerId,accountId?,model} 或 {kind:"cli",providerInstanceId,model?}。 */
    fun switchRuntime(rid: String, sid: String, execution: JsonObject?, deferIfRunning: Boolean): JsonObject =
        client.post("/api/threads/${enc(rid)}/${enc(sid)}/switch-runtime", JsonObject(linkedMapOf("execution" to (execution ?: kotlinx.serialization.json.JsonNull), "deferIfRunning" to JsonPrimitive(deferIfRunning)))) as JsonObject

    // ---- 统一会话列表 ----
    fun threads(): List<JsonObject> = list(client.get("/api/threads"))
    fun setThreadFlags(key: String, pinned: Boolean? = null, settled: Boolean? = null, section: String? = null): JsonElement =
        client.post("/api/threads/flags", json("key" to key, "pinned" to pinned, "settled" to settled, "section" to section))

    // ---- 审批 ----
    fun approvals(): List<JsonObject> = list(client.get("/api/approvals"))
    fun decide(requestId: String, allow: Boolean, scope: String, mode: String? = null, feedback: String? = null): JsonElement =
        client.post("/api/approvals/" + enc(requestId), json("allow" to allow, "scope" to scope, "mode" to mode, "feedback" to feedback?.trim()?.takeIf { it.isNotEmpty() }))

    // ---- 检查点 ----
    fun checkpoints(rid: String, sid: String): List<JsonObject> = (client.get("/api/roles/${enc(rid)}/checkpoints?session=" + enc(sid)) as? JsonObject)?.objects("checkpoints") ?: emptyList()
    fun checkpointDiff(rid: String, cid: String): String = (client.get("/api/roles/${enc(rid)}/checkpoints/${enc(cid)}/diff") as? JsonObject)?.string("patch") ?: ""
    fun restoreCheckpoint(rid: String, cid: String, sid: String): JsonObject = client.post("/api/roles/${enc(rid)}/checkpoints/${enc(cid)}/restore", json("session" to sid)) as JsonObject

    // ---- 视频工作室 ----
    fun videoProjects(rid: String): List<JsonObject> = list(client.get("/api/roles/${enc(rid)}/video/projects"))
    fun videoProject(rid: String, pid: String): JsonObject = client.get("/api/roles/${enc(rid)}/video/projects/${enc(pid)}") as JsonObject
    fun createVideoProject(rid: String, brief: String): JsonObject = client.post("/api/roles/${enc(rid)}/video/projects", json("brief" to brief)) as JsonObject
    fun videoAction(rid: String, pid: String, action: String): JsonObject =
        client.call("POST", "/api/roles/${enc(rid)}/video/projects/${enc(pid)}/$action", json("action" to if (action == "edit") "render" else "optimize"), readTimeoutMs = 600_000) as JsonObject
    fun videoReview(rid: String, pid: String, assetId: String, approved: Boolean, notes: String): JsonObject =
        client.post("/api/roles/${enc(rid)}/video/projects/${enc(pid)}/review", json("approved" to approved, "assetId" to assetId, "notes" to notes)) as JsonObject
    fun videoAssetPath(rid: String, pid: String, aid: String) = "/api/roles/${enc(rid)}/video/projects/${enc(pid)}/assets/${enc(aid)}"

    // ---- 号池（API 渠道 / Key；用途创建时二选一，之后锁定） ----
    fun pool(): JsonObject = client.get("/api/pool") as JsonObject
    fun createChannel(spec: ChannelSpec): JsonObject = client.post("/api/pool", spec.toJson()) as JsonObject
    /** 改渠道：本地就拒绝任何 purpose 字段（Core 也会 409 purpose_locked）。 */
    fun patchChannel(id: String, patch: JsonObject): JsonObject {
        require(!patch.containsKey("purpose")) { "purpose_locked" }
        return client.patch("/api/pool/" + enc(id), patch) as JsonObject
    }
    fun deleteChannel(id: String): JsonElement = client.delete("/api/pool/" + enc(id))
    fun addKey(id: String, key: String, name: String?): JsonObject = client.post("/api/pool/${enc(id)}/keys", json("key" to key, "name" to name)) as JsonObject
    fun addKeysBatch(id: String, text: String): JsonObject = client.post("/api/pool/${enc(id)}/keys/batch", json("text" to text)) as JsonObject
    fun patchKey(id: String, kid: String, patch: JsonObject): JsonObject = client.patch("/api/pool/${enc(id)}/keys/${enc(kid)}", patch) as JsonObject
    fun deleteKey(id: String, kid: String): JsonElement = client.delete("/api/pool/${enc(id)}/keys/${enc(kid)}")
    fun testChannel(id: String, keyId: String? = null): JsonObject = client.call("POST", "/api/pool/${enc(id)}/test", json("keyId" to keyId), readTimeoutMs = 60_000) as JsonObject
    fun resetChannel(id: String, keyId: String? = null): JsonElement = client.post("/api/pool/${enc(id)}/reset", json("keyId" to keyId))
    fun providerInstances(): JsonElement = client.get("/api/provider-instances")
    fun unifiedQuotas(): JsonElement = client.get("/api/quotas/unified")

    // ---- CLI 账号（provider-instances）：用途创建时二选一，之后锁定；登录在电脑上完成 ----
    fun cliAccounts(): List<JsonObject> = (providerInstances() as? JsonObject)?.objects("instances") ?: emptyList()
    fun createCliAccount(agent: String, displayName: String?, purpose: String, defaultModel: String?, concurrencyLimit: Int?): JsonObject {
        require(purpose == "code" || purpose == "bot") { "purpose must be chosen: code or bot" }
        return client.post("/api/provider-instances", json("agent" to agent, "displayName" to displayName?.takeIf { it.isNotBlank() }, "purpose" to purpose,
            "defaultModel" to defaultModel?.takeIf { it.isNotBlank() }, "concurrencyLimit" to concurrencyLimit)) as JsonObject
    }
    /** 改 CLI 账号：与渠道一样本地就拒绝 purpose。 */
    fun patchCliAccount(id: String, patch: JsonObject): JsonObject {
        require(!patch.containsKey("purpose")) { "purpose_locked" }
        return client.patch("/api/provider-instances/" + enc(id), patch) as JsonObject
    }
    fun deleteCliAccount(id: String): JsonElement = client.delete("/api/provider-instances/" + enc(id))
    fun probeCliAccount(id: String): JsonElement = client.call("POST", "/api/provider-instances/${enc(id)}/probe", JsonObject(emptyMap()), readTimeoutMs = 90_000)
    /** 在电脑上打开该 CLI 的登录流程（手机只发起，登录本身在电脑完成）。 */
    fun loginCliAccount(id: String): JsonElement = client.post("/api/provider-instances/${enc(id)}/login", json("launch" to true))
    fun refreshQuotas(): JsonObject = client.call("POST", "/api/quotas/unified/refresh", json("probeInstances" to true), readTimeoutMs = 120_000) as JsonObject

    // ---- 首次引导：一键导入电脑上已有的 Claude Code / Codex / CC Switch 配置 ----
    fun localConfigs(): JsonObject = client.get("/api/import/local-configs") as JsonObject
    fun importLocalConfigs(ids: List<String>): JsonObject {
        require(ids.isNotEmpty() && ids.none(String::isBlank)) { "Choose a configuration to import." }
        return client.call("POST", "/api/import/local-configs", json("ids" to ids), readTimeoutMs = 60_000) as JsonObject
    }

    // ---- 代码工作区：工作树绑定 / git 状态 / diff / 暂存 / 提交 / 推送 / 终端 / PR ----
    private fun wt(key: String) = "/api/worktrees/" + enc(key)
    fun worktreeBindings(): List<JsonObject> = (client.get("/api/worktrees") as? JsonObject)?.objects("bindings") ?: emptyList()
    /** mode = "local"（直接在仓库里改）或 "worktree"（新建隔离工作树）。 */
    fun bindWorktree(threadKey: String, repoPath: String, mode: String): JsonObject =
        client.call("POST", "/api/worktrees/create", json("threadKey" to threadKey, "repoPath" to repoPath, "mode" to mode), readTimeoutMs = 60_000) as JsonObject
    fun gitStatus(key: String): JsonObject = client.get(wt(key) + "/status") as JsonObject
    fun gitDiff(key: String, path: String? = null, staged: Boolean = false): JsonObject =
        client.get(wt(key) + "/diff" + listOfNotNull(path?.let { "path=" + enc(it) }, if (staged) "staged=1" else null).joinToString("&").let { if (it.isEmpty()) "" else "?$it" }) as JsonObject
    fun stage(key: String, path: String?): JsonObject = client.post(wt(key) + "/stage", json("path" to path)) as JsonObject
    fun unstage(key: String, path: String?): JsonObject = client.post(wt(key) + "/unstage", json("path" to path)) as JsonObject
    fun commit(key: String, message: String): JsonObject = client.call("POST", wt(key) + "/commit", json("message" to message), readTimeoutMs = 60_000) as JsonObject
    fun push(key: String): JsonElement = client.call("POST", wt(key) + "/push", JsonObject(emptyMap()), readTimeoutMs = 120_000)
    /** 在电脑上跑一条一次性命令（工作树目录里），返回终端快照（id / running / lines）。 */
    fun runCommand(threadKey: String, command: String): JsonObject = client.post("/api/terminals", json("threadKey" to threadKey, "command" to command)) as JsonObject
    fun terminal(id: String, since: Long = 0): JsonObject = client.get("/api/terminals/${enc(id)}?since=$since") as JsonObject
    fun pullRequests(cwd: String?): JsonObject = client.call("GET", "/api/forge/prs" + (cwd?.let { "?cwd=" + enc(it) } ?: ""), readTimeoutMs = 30_000) as JsonObject
    fun createPullRequest(cwd: String?, title: String, body: String?, head: String, base: String): JsonObject =
        client.call("POST", "/api/forge/prs", json("cwd" to cwd, "title" to title, "body" to body, "head" to head, "base" to base), readTimeoutMs = 60_000) as JsonObject

    // ---- 设置 / 设备 / 连接 ----
    fun settings(): Settings = Settings.of(client.get("/api/settings") as JsonObject)
    /** revision 乐观锁：PATCH 只带 revision 与 values；被别处改过时 Core 回 409。 */
    fun patchSettings(revision: Long, values: JsonObject): Settings = Settings.of(client.patch("/api/settings", json("revision" to revision, "values" to values)) as JsonObject)
    fun devices(): List<JsonObject> = list(client.get("/api/devices"))
    fun renameDevice(id: String, name: String): JsonElement = client.patch("/api/devices/" + enc(id), json("name" to name))
    fun revokeDevice(id: String): JsonElement = client.delete("/api/devices/" + enc(id))
    fun connection(): JsonObject = client.get("/api/connection") as JsonObject
    fun security(): JsonElement = client.get("/api/security")

    // ---- 群聊房间 / Bot ----
    fun rooms(): List<JsonObject> = list(client.get("/api/rooms"))
    fun room(id: String): JsonObject = client.get("/api/rooms/" + enc(id)) as JsonObject
    fun roomEntries(id: String): JsonObject = client.get("/api/rooms/${enc(id)}/events?stream=0") as JsonObject
    fun postRoom(id: String, text: String): JsonElement = client.post("/api/rooms/${enc(id)}/messages", json("text" to text))
    fun cancelRoom(id: String): JsonElement = client.post("/api/rooms/${enc(id)}/cancel")
    fun bots(): List<JsonObject> = (client.get("/api/bots") as? JsonObject)?.objects("bots") ?: list(client.get("/api/bots"))
}

/** 与 Core 的 src/vision.ts 一致：每张图片最多 3.75 MB，每轮最多 4 张。 */
const val MAX_IMAGE_BYTES = 3_750_000
const val MAX_IMAGES = 4

/** 新建 API 渠道。purpose 必须由用户明确选「code」或「bot」，没有默认值；选定后不可修改。 */
data class ChannelSpec(val name: String, val purpose: String, val baseUrl: String?, val key: String?, val preset: String? = null, val defaultModel: String? = null) {
    init { require(purpose == "code" || purpose == "bot") { "purpose must be chosen: code or bot" } }
    fun toJson(): JsonObject = json("name" to name, "purpose" to purpose, "baseUrl" to baseUrl?.takeIf { it.isNotBlank() }, "key" to key?.takeIf { it.isNotBlank() }, "preset" to preset, "defaultModel" to defaultModel?.takeIf { it.isNotBlank() })
}

data class Settings(val revision: Long, val values: JsonObject) {
    fun value(key: String): String? = values.str(key)
    companion object { fun of(o: JsonObject) = Settings(o.long("revision") ?: 0, o.obj("values") ?: JsonObject(emptyMap())) }
}

/** 角色卡是否为空占位：没有 avatar，或带 `card-placeholder` 标签。 */
fun isBlankCard(role: JsonObject): Boolean = role.string("avatar").isEmpty() || role.strings("tags").contains("card-placeholder")

/** 视频导演：带 `video_project` 工具的角色。 */
fun isVideoDirector(role: JsonObject): Boolean = role.objects("tools").any { it.str("name") == "video_project" } || role.strings("tools").contains("video_project")

/** 快捷指令选角色（与老版一致）：含「视频/video/短片」选 video-director，否则第一个 runtime=agent 的非视频角色，都没有就第一个。 */
fun pickQuickRole(roles: List<JsonObject>, text: String): JsonObject? {
    val wantsVideo = text.contains("视频") || text.lowercase().contains("video") || text.contains("短片")
    for (r in roles) {
        if (wantsVideo && r.str("id") == "video-director") return r
        if (!wantsVideo && r.str("runtime") == "agent" && r.str("id") != "video-director") return r
    }
    return roles.firstOrNull()
}

internal fun JsonObject.primitive(key: String): JsonPrimitive? = this[key] as? JsonPrimitive
