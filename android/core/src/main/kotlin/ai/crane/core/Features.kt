package ai.crane.core

import kotlinx.serialization.json.JsonObject

/**
 * 与网页端对齐的纯逻辑（无 Android 依赖，JVM 单测覆盖）：首次引导三步、执行方式选项、统一额度条、git 状态行。
 * 判定口径逐条对照 ui/src：features/onboarding/first-run.ts、modes/agent/ExecutionPicker.tsx、components/QuotaConsoleModal.tsx。
 */
object FirstRun {
    data class Step(val id: String, val done: Boolean)

    /** 哪一步完成由 Core 的真实数据决定：有渠道或 CLI 账号；有 Bot 或任一会话；有一轮 done（群聊：有人回了话）。 */
    fun steps(providers: Int, bots: Int, threads: List<JsonObject>): List<Step> = listOf(
        Step("account", providers > 0),
        Step("create", bots > 0 || threads.isNotEmpty()),
        Step("message", threads.any { if (it.str("kind") == "room") it.bool("answered") else it.str("turnStatus") == "done" }),
    )

    fun allDone(steps: List<Step>) = steps.all { it.done }
}

/** 只有扫描成功且没有来源异常时，空列表才表示“没找到”。 */
class LocalImportPreview(data: JsonObject) {
    val candidates = data.objects("candidates")
    val problems = data.objects("problems")
    val valid = data.arr("candidates")?.size == candidates.size
    val empty = valid && candidates.isEmpty() && problems.isEmpty()
    val selectableIds = candidates.filter { it.bool("importable") && !it.bool("duplicate") }
        .mapNotNull { it.str("id")?.takeIf(String::isNotBlank) }.toSet()

    fun selectedIds(chosen: Collection<String>): List<String> = selectableIds.filter { it in chosen }
}

/** 执行方式：供应商（API 渠道 pool:… 或 CLI cli:…）→ 账号 → 模型。 */
object Execution {
    val usableAuth = setOf("signed_in", "unknown")

    fun cliName(agent: String): String = when (agent) {
        "claude-code" -> "Claude Code"; "codex", "codex-app-server" -> "Codex"; "kimi-cli" -> "Kimi Code"; "gemini-cli" -> "Gemini CLI"; else -> agent
    }

    data class Provider(val value: String, val label: String)

    /** 供应商下拉：execution-options 里的渠道（去重），加上启用中的 CLI 账号的种类。 */
    fun providers(poolAccounts: List<JsonObject>, cliAccounts: List<JsonObject>): List<Provider> {
        val out = LinkedHashMap<String, String>()
        for (a in poolAccounts) { val id = a.str("providerId") ?: continue; out.putIfAbsent("pool:$id", a.str("providerLabel") ?: id) }
        for (i in cliAccounts) if (i.bool("enabled")) { val ag = i.string("agent"); out.putIfAbsent("cli:$ag", cliName(ag) + " · CLI") }
        return out.map { Provider(it.key, it.value) }
    }

    /** 选中供应商下的模型候选：CLI 取该账号默认模型 + 已发现模型；渠道取（该账号或全部账号的）models。 */
    fun models(provider: String, accountId: String, poolAccounts: List<JsonObject>, cliAccounts: List<JsonObject>): List<String> {
        val src = provider.substringAfter(':')
        return if (provider.startsWith("cli:")) {
            val p = cliAccounts.firstOrNull { it.str("id") == accountId }
            (listOfNotNull(p?.str("defaultModel")) + (p?.strings("discoveredModels") ?: emptyList())).filter { it.isNotBlank() }.distinct()
        } else poolAccounts.filter { it.str("providerId") == src && (accountId.isEmpty() || it.str("accountId") == accountId) }.flatMap { it.strings("models") }.distinct()
    }

    /** 组 switch-runtime 的 execution；provider 为空表示回到默认（null）。CLI 账号未登录不可选；渠道必须给模型。 */
    fun selection(provider: String, accountId: String, model: String, cliAccounts: List<JsonObject>): Result<JsonObject?> {
        if (provider.isEmpty()) return Result.success(null)
        val src = provider.substringAfter(':')
        return if (provider.startsWith("cli:")) {
            val p = cliAccounts.firstOrNull { it.str("id") == accountId && it.str("agent") == src }
                ?: return Result.failure(IllegalArgumentException("cli_account_required"))
            if (p.string("authStatus", "unknown") !in usableAuth) return Result.failure(IllegalArgumentException("cli_signed_out"))
            Result.success(json("kind" to "cli", "providerInstanceId" to accountId, "model" to model.trim().ifEmpty { null }))
        } else {
            if (model.isBlank()) return Result.failure(IllegalArgumentException("model_required"))
            Result.success(json("kind" to "pool", "providerId" to src, "accountId" to accountId.ifEmpty { null }, "model" to model.trim()))
        }
    }

    /** 顶部摘要：供应商 · 账号 · 模型；都没有时「默认」。 */
    fun summary(runtime: JsonObject?, cliAccounts: List<JsonObject>, fallback: String): String {
        if (runtime == null) return fallback
        val ext = cliAccounts.firstOrNull { it.str("id") == runtime.str("providerInstanceId") }
        val parts = listOfNotNull(
            runtime.str("providerLabel")?.let { cliName(it) } ?: ext?.let { cliName(it.string("agent")) },
            runtime.str("accountLabel") ?: ext?.str("displayName"),
            runtime.str("model"),
        ).filter { it.isNotBlank() }
        return if (parts.isEmpty()) fallback else parts.joinToString(" · ")
    }
}

/** 统一额度：每条额度条（厂商 × 窗口）一行；剩余百分比、健康账号数、每个账号段。 */
object Quotas {
    data class Segment(val label: String, val remainingPercent: Int?, val healthy: Boolean, val resetsAt: String?, val unlimited: Boolean, val balance: String?)
    data class Bar(val id: String, val title: String, val remainingPercent: Int?, val healthy: Int, val total: Int, val segments: List<Segment>)
    data class Snapshot(val at: Long, val bars: List<Bar>, val totalAccounts: Int, val healthyAccounts: Int, val activeLeases: Int)

    fun parse(o: JsonObject?): Snapshot? {
        if (o == null) return null
        val bars = o.objects("bars").map { b ->
            Bar(
                b.string("id"),
                listOf(b.string("vendorLabel", b.string("vendor")), b.string("windowLabel")).filter { it.isNotBlank() }.joinToString(" · "),
                b.long("totalRemainingPercent")?.toInt(),
                b.int("healthyCount"), b.int("totalCount"),
                b.objects("segments").map { s -> Segment(s.string("label", s.string("accountId")), s.long("remainingPercent")?.toInt(), s.bool("healthy"), s.str("resetsAt"), s.bool("unlimited"), s.str("balance")) },
            )
        }
        val sum = o.obj("summary")
        return Snapshot(o.long("at") ?: 0, bars, sum?.int("totalAccounts") ?: 0, sum?.int("healthyAccounts") ?: 0, sum?.int("activeLeases") ?: 0)
    }
}

/** git 状态行：XY 两位（暂存区 / 工作区），未跟踪记「??」。 */
object GitView {
    data class Entry(val path: String, val code: String, val staged: Boolean, val unstaged: Boolean, val untracked: Boolean)

    fun entries(status: JsonObject?): List<Entry> = status?.objects("entries")?.map {
        val untracked = it.bool("untracked")
        Entry(it.string("path"), if (untracked) "??" else (it.string("x", ".") + it.string("y", ".")), it.bool("staged"), it.bool("unstaged"), untracked)
    } ?: emptyList()

    /** diff 行着色类别：+ 新增，- 删除，@ 段头，空格为上下文；文件头（+++ / ---）算段头。 */
    fun lineKind(line: String): Char = when {
        line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("@@") -> '@'
        line.startsWith("+") -> '+'
        line.startsWith("-") -> '-'
        else -> ' '
    }
}
