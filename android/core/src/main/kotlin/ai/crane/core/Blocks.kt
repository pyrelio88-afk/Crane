package ai.crane.core

/** 富文本样式区间（相对 [Block.text]）。界面把它映射成 AnnotatedString，映射在后台线程做，不进组合阶段。 */
data class Span(val start: Int, val end: Int, val style: Style) {
    enum class Style { Bold, Code, CodeBlock, Heading }
}

enum class BlockKind { User, Assistant, Streaming, Tool, Approval, Notice, Error }

/**
 * 列表里真正的一项。一条长消息按段落切成若干块（每块 ≤ 约 [Blocks.TARGET] 字），这样：
 * 滚动时每次只排版一小块；流式输出时只有最后一块在变，前面的块不重排。
 */
data class Block(
    val key: String,
    val rowKey: String,
    val kind: BlockKind,
    val text: String,
    val spans: List<Span>,
    val first: Boolean,
    val last: Boolean,
    val row: Row?,
)

object Blocks {
    /** 一块累计到这么多字后，在下一个段落边界（代码块外）收尾。流式与定稿用同一规则，切法一致。 */
    const val TARGET = 800
    /** 单个段落（或代码块）超过这么长时按行硬切，避免一块里塞进几万字。 */
    const val HARD = 4000

    /**
     * 按段落切块。段落边界 = 连续 ≥2 个换行且其后还有非换行字符、且不在 ``` 代码块里。
     * [complete] = false（流式）时最后一段即使够长也不收尾，因为后面可能还会接着输出。
     * 返回 (已完成的块, 剩余尾巴的起点)。
     */
    fun split(text: String, complete: Boolean, from: Int = 0, inFenceAtStart: Boolean = false): Pair<List<String>, Int> {
        val out = ArrayList<String>()
        var chunkStart = from
        var i = from
        var inFence = inFenceAtStart
        var lineStart = from
        val n = text.length
        while (i < n) {
            val c = text[i]
            if (c == '\n') {
                if (text.startsWith("```", lineStart)) inFence = !inFence
                // 连续换行
                var j = i
                while (j < n && text[j] == '\n') j++
                val runEnd = j
                if (!inFence && runEnd - i >= 2 && runEnd < n && runEnd - chunkStart >= TARGET) {
                    out.add(text.substring(chunkStart, runEnd)); chunkStart = runEnd
                } else if (runEnd - chunkStart >= HARD && runEnd < n) {
                    out.add(text.substring(chunkStart, runEnd)); chunkStart = runEnd
                }
                i = runEnd; lineStart = runEnd
                continue
            }
            if (i - chunkStart >= HARD * 2) { out.add(text.substring(chunkStart, i)); chunkStart = i }
            i++
        }
        if (complete && chunkStart < n) { out.add(text.substring(chunkStart)); chunkStart = n }
        return out to chunkStart
    }

    fun chunks(text: String): List<String> = if (text.isEmpty()) listOf("") else split(text, true).first

    fun forRow(row: Row): List<Block> = when (row) {
        is Row.User -> build(row, BlockKind.User, row.text + (if (row.images.isNotEmpty()) "\n[" + row.images.size + " image(s)]" else ""))
        is Row.Assistant -> build(row, BlockKind.Assistant, row.text)
        is Row.Tool -> listOf(Block(row.key + "#0", row.key, BlockKind.Tool, row.name, emptyList(), true, true, row))
        is Row.Approval -> listOf(Block(row.key + "#0", row.key, BlockKind.Approval, row.tool, emptyList(), true, true, row))
        is Row.Notice -> listOf(Block(row.key + "#0", row.key, BlockKind.Notice, row.text.take(600), emptyList(), true, true, row))
        is Row.Error -> listOf(Block(row.key + "#0", row.key, BlockKind.Error, row.text, emptyList(), true, true, row))
    }

    private fun build(row: Row, kind: BlockKind, text: String): List<Block> {
        val parts = chunks(text)
        var fence = false
        return parts.mapIndexed { k, part ->
            val (display, spans, endFence) = Markdown.render(part, fence)
            fence = endFence
            Block(row.key + "#" + k, row.key, kind, display, spans, k == 0, k == parts.size - 1, row)
        }
    }
}

/** 流式输出的切块器：已完成的块不再变化，只有尾巴在长。 */
class StreamChunker(private val rowKey: String = "stream") {
    val completed = ArrayList<Block>()
    private var consumed = 0
    private var fence = false
    var tail: Block = Block("$rowKey#0", rowKey, BlockKind.Streaming, "", emptyList(), true, true, null); private set

    /** 用完整的当前流式文本更新；返回是否新增了已完成的块。 */
    fun update(full: String): Boolean {
        if (full.length < consumed) { completed.clear(); consumed = 0; fence = false }
        val (parts, next) = Blocks.split(full, complete = false, from = consumed, inFenceAtStart = fence)
        for (p in parts) {
            val (display, spans, endFence) = Markdown.render(p, fence)
            fence = endFence
            completed.add(Block(rowKey + "#" + completed.size, rowKey, BlockKind.Streaming, display, spans, completed.isEmpty(), false, null))
        }
        consumed = next
        val (display, spans, _) = Markdown.render(full.substring(consumed), fence)
        tail = Block(rowKey + "#" + completed.size, rowKey, BlockKind.Streaming, display, spans, completed.isEmpty(), true, null)
        return parts.isNotEmpty()
    }
}

/** 很小的 Markdown 子集：``` 代码块、`行内代码`、**粗体**、# 标题。只做显示，去掉标记符号。 */
object Markdown {
    data class Rendered(val text: String, val spans: List<Span>, val inFenceAtEnd: Boolean)

    fun render(src: String, inFenceAtStart: Boolean): Rendered {
        val out = StringBuilder(src.length)
        val spans = ArrayList<Span>()
        var inFence = inFenceAtStart
        var fenceStart = if (inFence) 0 else -1
        val lines = src.split('\n')
        for ((li, line) in lines.withIndex()) {
            val last = li == lines.size - 1
            if (line.trimStart().startsWith("```")) {
                if (inFence) { if (fenceStart >= 0 && out.length > fenceStart) spans.add(Span(fenceStart, trimNl(out, fenceStart), Span.Style.CodeBlock)); inFence = false; fenceStart = -1 }
                else { inFence = true; fenceStart = out.length }
                continue
            }
            if (inFence) { out.append(line); if (!last) out.append('\n'); continue }
            var body = line
            var heading = false
            val h = Regex("^#{1,6} ").find(body)
            if (h != null) { body = body.substring(h.value.length); heading = true }
            val start = out.length
            inline(body, out, spans)
            if (heading) spans.add(Span(start, out.length, Span.Style.Heading))
            if (!last) out.append('\n')
        }
        if (inFence && fenceStart >= 0 && out.length > fenceStart) spans.add(Span(fenceStart, out.length, Span.Style.CodeBlock))
        // 以 ``` 收尾的代码块会多出一个换行，原文没有结尾换行时去掉
        if (!src.endsWith("\n") && out.endsWith("\n")) out.setLength(out.length - 1)
        val n = out.length
        return Rendered(out.toString(), spans.mapNotNull { sp -> val e = minOf(sp.end, n); if (e > sp.start) sp.copy(end = e) else null }, inFence)
    }

    private fun trimNl(out: StringBuilder, from: Int): Int { var e = out.length; while (e > from && out[e - 1] == '\n') e--; return e }

    private fun inline(s: String, out: StringBuilder, spans: MutableList<Span>) {
        var i = 0
        while (i < s.length) {
            if (s[i] == '`') {
                val close = s.indexOf('`', i + 1)
                if (close > i + 1) { val st = out.length; out.append(s, i + 1, close); spans.add(Span(st, out.length, Span.Style.Code)); i = close + 1; continue }
            }
            if (s.startsWith("**", i)) {
                val close = s.indexOf("**", i + 2)
                if (close > i + 2) { val st = out.length; out.append(s, i + 2, close); spans.add(Span(st, out.length, Span.Style.Bold)); i = close + 2; continue }
            }
            out.append(s[i]); i++
        }
    }
}
