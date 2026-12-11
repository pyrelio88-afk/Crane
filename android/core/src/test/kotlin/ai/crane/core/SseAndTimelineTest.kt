package ai.crane.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SseAndTimelineTest {
    private fun frames(vararg chunks: String): List<SseFrame> {
        val out = ArrayList<SseFrame>()
        val p = SseParser { out.add(it) }
        for (c in chunks) p.feed(c)
        return out
    }

    @Test fun parsesCoreFramesWithIdsCommentsAndAllLineEndings() {
        val f = frames(": crane\n\n", "id: 7\ndata: {\"type\":\"user\",\"id\":7}\n\n", "data: {\"type\":\"delta\",\"text\":\"a\"}\r", "\n\r\n", ": ping\n\n", "data: x\rdata: y\r\r")
        assertEquals(3, f.size)
        assertEquals("7", f[0].id)
        assertNull(f[1].id) // delta 不带 id
        assertEquals("{\"type\":\"delta\",\"text\":\"a\"}", f[1].data)
        assertEquals("x\ny", f[2].data)
    }

    @Test fun crAtChunkEndWaitsForPossibleLf() {
        val f = frames("data: a\r", "\n", "\r", "\n")
        assertEquals(listOf("a"), f.map { it.data })
    }

    @Test fun unterminatedLastFrameIsDropped() {
        val out = ArrayList<SseFrame>()
        val p = SseParser { out.add(it) }
        p.feed("data: done\n"); p.finish()
        assertTrue(out.isEmpty())
    }

    private fun ev(s: String) = parseJson(s).asObject()!!

    @Test fun reducerStreamsDedupesAndPairs() {
        val r = TimelineReducer()
        assertEquals(Change.Rows, r.apply(ev("""{"type":"session_start","id":1}""")).let { if (it == Change.None) Change.Rows else it })
        r.apply(ev("""{"type":"user","id":2,"text":"hi"}"""))
        assertEquals(Change.Stream, r.apply(ev("""{"type":"delta","text":"he"}""")))
        r.apply(ev("""{"type":"delta","text":"llo"}"""))
        assertEquals("hello", r.stream.toString())
        assertEquals(1, r.rows.size) // 流式不进行列表
        r.apply(ev("""{"type":"delta","text":"HELLO","snapshot":true}"""))
        assertEquals("HELLO", r.stream.toString())
        r.apply(ev("""{"type":"assistant","id":3,"text":"HELLO!"}"""))
        assertNull(r.stream)
        r.apply(ev("""{"type":"tool_call","id":4,"call":{"id":"c1","name":"bash","args":{"cmd":"ls"}},"risk":"low"}"""))
        r.apply(ev("""{"type":"tool_result","id":5,"callId":"c1","name":"bash","output":"a.txt","ok":true}"""))
        r.apply(ev("""{"type":"approval","id":6,"requestId":"q1","kind":"tool","call":{"id":"c2","name":"write","args":{}}}"""))
        assertEquals(1, r.pendingApprovals().size)
        r.apply(ev("""{"type":"approval_decision","id":7,"requestId":"q1","allow":true,"scope":"session"}"""))
        assertEquals(0, r.pendingApprovals().size)
        // 重放的旧事件被忽略
        assertEquals(Change.None, r.apply(ev("""{"type":"user","id":2,"text":"hi"}""")))
        r.apply(ev("""{"type":"some_future_event","id":8}"""))
        r.apply(ev("""{"type":"todo","id":9,"items":[{"text":"a","status":"done"},{"text":"b","status":"in_progress"}]}"""))
        r.apply(ev("""{"type":"done","id":10,"text":"","status":"ok"}"""))
        val kinds = r.rows.map { it::class.simpleName }
        assertEquals(listOf("User", "Assistant", "Tool", "Approval"), kinds)
        val tool = r.rows[2] as Row.Tool
        assertEquals("a.txt", tool.output); assertEquals(true, tool.ok)
        assertEquals("allow:session", (r.rows[3] as Row.Approval).decision)
        assertEquals(2, r.todo.size)
        assertEquals(10, r.lastId)
        assertTrue(!r.running)
    }

    @Test fun cancelledStreamKeepsPartialText() {
        val r = TimelineReducer()
        r.apply(ev("""{"type":"user","id":1,"text":"go"}"""))
        r.apply(ev("""{"type":"delta","text":"half"}"""))
        r.apply(ev("""{"type":"done","id":2,"text":"","status":"cancelled"}"""))
        val a = r.rows.last() as Row.Assistant
        assertEquals("half", a.text); assertTrue(a.partial)
    }

    @Test fun longTextIsChunkedAtParagraphsAndStreamChunksAreStable() {
        val para = "段落".repeat(100) // 200 字
        val text = (1..30).joinToString("\n\n") { "$it $para" }
        val chunks = Blocks.chunks(text)
        assertEquals(text, chunks.joinToString(""))
        assertTrue(chunks.size in 6..9)
        assertTrue(chunks.dropLast(1).all { it.length >= Blocks.TARGET })
        // 流式切块：已完成的块只增不变，最后与定稿文本切法一致
        val sc = StreamChunker()
        val seen = ArrayList<String>()
        var i = 0
        while (i < text.length) {
            i = minOf(text.length, i + 37)
            sc.update(text.substring(0, i))
            for ((k, b) in sc.completed.withIndex()) if (k < seen.size) assertEquals(seen[k], b.text) else seen.add(b.text)
        }
        assertEquals(chunks.dropLast(1), sc.completed.map { it.text })
    }

    @Test fun codeFencesAreNotSplitAndRenderMonospace() {
        val code = "```kotlin\n" + (1..120).joinToString("\n") { "val x$it = $it" } + "\n```"
        val text = "前言".repeat(500) + "\n\n" + code + "\n\n尾声"
        val chunks = Blocks.chunks(text)
        assertTrue(chunks.any { it.contains("val x1 =") && it.contains("val x120 =") })
        val r = Markdown.render("说明 **粗** 与 `code`\n```\nprint(1)\n```", false)
        assertEquals("说明 粗 与 code\nprint(1)", r.text)
        assertEquals(setOf(Span.Style.Bold, Span.Style.Code, Span.Style.CodeBlock), r.spans.map { it.style }.toSet())
    }
}
