package ai.crane.core

import java.io.IOException
import java.net.URLEncoder
import kotlinx.serialization.json.JsonObject

/** 时间线游标：最后一个已收到的持久事件 id + Core 给的 epoch（换代时 409 cursor_reset）。 */
data class TimelineCursor(val id: Long, val epoch: String? = null)

class TimelinePage(val events: List<JsonObject>, val running: Boolean, val epoch: String?, val hasMore: Boolean)

class InvalidTimeline(message: String) : IOException(message)

/**
 * 时间线同步，与网页端 `syncSessionTimeline` 同规则：`?stream=0&since=&limit=150[&epoch=]` 一页一页拉，
 * 每页校验 id 严格递增、hasMore 必须有进展、epoch 不得变；遇到 409 cursor_reset 只从 0 重来一次（replace=true）。
 */
object TimelineSync {
    const val PAGE = 150

    fun page(client: CoreClient, sessionPath: String, cursor: TimelineCursor, limit: Int = PAGE): TimelinePage {
        val q = StringBuilder("?stream=0&since=").append(cursor.id).append("&limit=").append(limit)
        if (cursor.epoch != null) q.append("&epoch=").append(URLEncoder.encode(cursor.epoch, "UTF-8"))
        val o = client.get("$sessionPath/events$q") as? JsonObject ?: throw InvalidTimeline("Invalid session event page")
        val events = o.arr("events")?.map { it as? JsonObject ?: throw InvalidTimeline("Invalid session event page") } ?: throw InvalidTimeline("Invalid session event page")
        if (o["running"] == null) throw InvalidTimeline("Invalid session event page")
        val epoch = o.str("epoch")
        if (cursor.epoch != null && cursor.epoch != epoch) throw InvalidTimeline("Invalid session event page")
        return TimelinePage(events, o.bool("running"), epoch, o.bool("hasMore"))
    }

    /** 从 cursor 起同步到最新。apply(events, 新游标, replace) 每页调用一次；返回最终游标与 running。 */
    fun sync(client: CoreClient, sessionPath: String, start: TimelineCursor, apply: (List<JsonObject>, TimelineCursor, Boolean) -> Unit): Pair<TimelineCursor, Boolean> {
        var next = start
        var replace = false
        var resetOnce = false
        while (true) {
            val page = try { page(client, sessionPath, next) } catch (e: ApiError) {
                if (!resetOnce && e.status == 409 && e.error == "cursor_reset") { next = TimelineCursor(0); replace = true; resetOnce = true; continue }
                throw e
            }
            var id = next.id
            for (ev in page.events) {
                val eid = ev.long("id") ?: throw InvalidTimeline("Invalid session event order")
                if (eid <= id) throw InvalidTimeline("Invalid session event order")
                id = eid
            }
            if (page.hasMore && id == next.id) throw InvalidTimeline("Session event page made no progress")
            next = TimelineCursor(id, page.epoch)
            apply(page.events, next, replace)
            replace = false
            if (!page.hasMore) return next to page.running
        }
    }

    /**
     * 打开会话：先一次不分页拉全量（一次往返，长会话比 84 次分页快得多），再从末尾按分页接口补齐并拿到 epoch，
     * 之后的实时流带上 epoch，Core 换代时就会收到 cursor_reset。
     */
    fun open(client: CoreClient, sessionPath: String, apply: (List<JsonObject>, TimelineCursor, Boolean) -> Unit): Pair<TimelineCursor, Boolean> {
        val o = client.call("GET", "$sessionPath/events?since=0&stream=0", readTimeoutMs = 60_000) as? JsonObject ?: throw InvalidTimeline("Invalid session events")
        val events = o.arr("events")?.mapNotNull { it as? JsonObject } ?: emptyList()
        var id = 0L
        val ordered = ArrayList<JsonObject>(events.size)
        for (ev in events) { val eid = ev.long("id") ?: continue; if (eid > id) { ordered.add(ev); id = eid } }
        apply(ordered, TimelineCursor(id), true)
        return sync(client, sessionPath, TimelineCursor(id), apply)
    }
}
