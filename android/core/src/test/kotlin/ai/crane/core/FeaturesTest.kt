package ai.crane.core

import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 与网页端同口径的纯逻辑：首次引导三步、执行方式选择、统一额度解析、git 状态与 diff 着色。 */
class FeaturesTest {
    private fun o(s: String) = parseJson(s) as JsonObject

    @Test fun localImportDistinguishesEmptyUnavailableAndPreviouslyImported() {
        val none = LocalImportPreview(o("""{"candidates":[],"problems":[]}"""))
        assertTrue(none.empty)
        assertTrue(none.selectedIds(listOf("stale")).isEmpty())
        val malformed = LocalImportPreview(o("""{"candidates":null}"""))
        assertFalse(malformed.valid)
        assertFalse(malformed.empty)
        val failed = LocalImportPreview(o("""{"candidates":[],"problems":[{"source":"cc-switch","message":"denied"}]}"""))
        assertFalse(failed.empty)
        assertEquals("denied", failed.problems.single().str("message"))
        assertTrue(failed.selectableIds.isEmpty())
        val duplicate = LocalImportPreview(o("""{"candidates":[{"id":"old","importable":true,"duplicate":true}]}"""))
        assertFalse(duplicate.empty)
        assertTrue(duplicate.selectableIds.isEmpty())
    }

    @Test fun localImportSubmitsOnlyDistinctEligibleIdsFromCurrentScan() {
        val scan = LocalImportPreview(o("""{"candidates":[{"id":"a","importable":true},{"id":"a","importable":true},
            {"id":"b","importable":true},{"id":"c","importable":false},{"id":"d","importable":true,"duplicate":true},
            {"id":" ","importable":true},{"importable":true}],"problems":[{"message":"partial"}]}"""))
        assertEquals(setOf("a", "b"), scan.selectableIds)
        assertEquals(listOf("b"), scan.selectedIds(listOf("stale", "b", "b", "c", "d", " ")))
        assertTrue(scan.selectedIds(emptyList()).isEmpty())
        assertEquals("partial", scan.problems.single().str("message"))
    }

    @Test fun firstRunStepsFollowCoreFacts() {
        val fresh = FirstRun.steps(0, 0, emptyList())
        assertEquals(listOf(false, false, false), fresh.map { it.done })
        // 新建的空会话已算「建了会话」，但没有一轮 done 不算发过消息
        val created = FirstRun.steps(1, 0, listOf(o("""{"kind":"dm","answered":true,"turnStatus":"idle"}""")))
        assertEquals(listOf(true, true, false), created.map { it.done })
        assertTrue(FirstRun.allDone(FirstRun.steps(1, 0, listOf(o("""{"kind":"dm","turnStatus":"done"}""")))))
        // 群聊：有人回了话（answered）才算
        assertFalse(FirstRun.steps(0, 1, listOf(o("""{"kind":"room","answered":false}""")))[2].done)
        assertTrue(FirstRun.steps(0, 1, listOf(o("""{"kind":"room","answered":true}""")))[2].done)
    }

    private val pool = listOf(
        o("""{"providerId":"p1","providerLabel":"渠道一","accountId":"k1","label":"Key 1","models":["m-a","m-b"],"state":"ok"}"""),
        o("""{"providerId":"p1","providerLabel":"渠道一","accountId":"k2","label":"Key 2","models":["m-b","m-c"],"state":"cooldown"}"""),
    )
    private val cli = listOf(
        o("""{"id":"codex","agent":"codex","displayName":"Codex 主号","enabled":true,"authStatus":"signed_in","defaultModel":"gpt-x","discoveredModels":["gpt-x","gpt-y"]}"""),
        o("""{"id":"codex-2","agent":"codex","displayName":"Codex 副号","enabled":true,"authStatus":"signed_out"}"""),
        o("""{"id":"cc","agent":"claude-code","displayName":"CC","enabled":false,"authStatus":"signed_in"}"""),
    )

    @Test fun executionProvidersModelsAndSelection() {
        val ps = Execution.providers(pool, cli)
        assertEquals(listOf("pool:p1", "cli:codex"), ps.map { it.value }) // 停用的 CLI 不列
        assertEquals("Codex · CLI", ps[1].label)
        assertEquals(listOf("m-a", "m-b", "m-c"), Execution.models("pool:p1", "", pool, cli))
        assertEquals(listOf("m-b", "m-c"), Execution.models("pool:p1", "k2", pool, cli))
        assertEquals(listOf("gpt-x", "gpt-y"), Execution.models("cli:codex", "codex", pool, cli))

        assertNull(Execution.selection("", "", "", cli).getOrThrow()) // 回到默认
        assertEquals("model_required", Execution.selection("pool:p1", "", " ", cli).exceptionOrNull()?.message)
        val p = Execution.selection("pool:p1", "k1", "m-a", cli).getOrThrow()!!
        assertEquals("""{"kind":"pool","providerId":"p1","accountId":"k1","model":"m-a"}""", p.toString())
        assertEquals("""{"kind":"pool","providerId":"p1","model":"m-b"}""", Execution.selection("pool:p1", "", "m-b", cli).getOrThrow().toString())
        assertEquals("cli_signed_out", Execution.selection("cli:codex", "codex-2", "", cli).exceptionOrNull()?.message)
        assertEquals("cli_account_required", Execution.selection("cli:codex", "cc", "", cli).exceptionOrNull()?.message)
        assertEquals("""{"kind":"cli","providerInstanceId":"codex"}""", Execution.selection("cli:codex", "codex", "", cli).getOrThrow().toString())
    }

    @Test fun executionSummary() {
        assertEquals("默认", Execution.summary(null, cli, "默认"))
        assertEquals("默认", Execution.summary(o("{}"), cli, "默认"))
        assertEquals("Codex · Codex 主号 · gpt-x", Execution.summary(o("""{"providerInstanceId":"codex","model":"gpt-x"}"""), cli, "默认"))
        assertEquals("渠道一 · Key 1 · m-a", Execution.summary(o("""{"providerLabel":"渠道一","accountLabel":"Key 1","model":"m-a"}"""), cli, "默认"))
    }

    @Test fun quotaSnapshotParses() {
        val s = Quotas.parse(o("""{"version":1,"at":5,"summary":{"totalAccounts":3,"healthyAccounts":2,"activeLeases":1},
            "bars":[{"id":"openai:5h","vendor":"openai","vendorLabel":"OpenAI","windowKind":"5h","windowLabel":"5 小时","totalRemainingPercent":40,"healthyCount":1,"totalCount":2,
              "segments":[{"accountId":"a","label":"主号","remainingPercent":80,"healthy":true,"resetsAt":"2026-12-11T03:00:00Z"},{"accountId":"b","label":"副号","remainingPercent":null,"healthy":false,"balance":"$3"}]}]}"""))!!
        assertEquals(3, s.totalAccounts); assertEquals(2, s.healthyAccounts); assertEquals(1, s.activeLeases)
        assertEquals("OpenAI · 5 小时", s.bars[0].title)
        assertEquals(40, s.bars[0].remainingPercent)
        assertEquals(listOf("主号", "副号"), s.bars[0].segments.map { it.label })
        assertNull(s.bars[0].segments[1].remainingPercent)
        assertEquals("$3", s.bars[0].segments[1].balance)
        assertNull(Quotas.parse(null))
    }

    @Test fun gitEntriesAndDiffLineKinds() {
        val e = GitView.entries(o("""{"git":true,"entries":[{"path":"a.kt","x":"M","y":".","staged":true,"unstaged":false,"untracked":false},
            {"path":"n.txt","x":"?","y":"?","staged":false,"unstaged":false,"untracked":true}]}"""))
        assertEquals(listOf("M.", "??"), e.map { it.code })
        assertTrue(e[0].staged); assertTrue(e[1].untracked)
        assertEquals(listOf('@', '@', '@', '+', '-', ' '), listOf("diff --git a/x b/x", "+++ b/x", "@@ -1 +1 @@", "+new", "-old", " ctx").map { GitView.lineKind(it) })
    }
}
