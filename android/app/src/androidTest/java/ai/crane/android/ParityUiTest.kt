package ai.crane.android

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performImeAction
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import ai.crane.core.CoreApi
import ai.crane.core.CoreClient
import ai.crane.core.FirstRun
import ai.crane.core.Pairing
import ai.crane.core.ServerList
import ai.crane.core.ServerRecord
import ai.crane.core.bool
import ai.crane.core.obj
import ai.crane.core.objects
import ai.crane.core.str
import ai.crane.core.string
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 功能对齐（与网页端）在模拟器上对真实 CI Core 的 Compose UI 测试：
 * 图片附件、执行方式、CLI 账号与统一额度、首次引导与一键导入、代码工作区（改动 / diff / 暂存 / 提交 / 终端 / PR）。
 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class ParityUiTest {
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    @get:Rule(order = 0) val dump = DumpOnFailure { compose }
    private var scenario: ActivityScenario<MainActivity>? = null

    @Before fun clean() { TestStore.wipe(); UiPrefs.zh = false; ImagePickerHook.override = null }
    @After fun close() { scenario?.close(); ImagePickerHook.override = null }

    private fun waitTag(tag: String, ms: Long = 20_000) = compose.waitOrDump(ms, "tag $tag") { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
    private fun goneTag(tag: String, ms: Long = 20_000) = compose.waitOrDump(ms, "tag 消失 $tag") { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isEmpty() }
    private fun waitText(t: String, ms: Long = 30_000) = compose.waitOrDump(ms, "文字 $t") { compose.onAllNodesWithText(t, substring = true).fetchSemanticsNodes().isNotEmpty() }

    private fun pairedLaunch(): ServerRecord {
        CiCore.require()
        val rec = Pairing.pair(CiCore.base!!, CiCore.newPairCode(), "", "CI 对齐").record
        SecureStore(TestStore.context).write(ServerList.of(listOf(rec)))
        scenario = ActivityScenario.launch(MainActivity::class.java)
        waitTag("server_" + rec.deviceId)
        compose.onNodeWithTag("server_" + rec.deviceId).performClick()
        waitTag("tab_0")
        return rec
    }

    /** 角色 coder → 新建会话，返回会话 id（从 Core 读最新一个）。 */
    private fun newCoderChat(api: CoreApi): String {
        val before = api.sessions("coder").map { it.string("id") }.toSet()
        compose.tap("tab_1")
        waitTag("role_coder"); compose.tap("role_coder")
        waitTag("session_new"); compose.tap("session_new")
        waitTag("composer")
        var sid: String? = null
        compose.waitUntil(15_000) { sid = api.sessions("coder").map { it.string("id") }.firstOrNull { it !in before }; sid != null }
        return sid!!
    }

    @Test fun imageAttachmentUploadsAndIsSentWithTheMessage() {
        val rec = pairedLaunch()
        val api = CoreApi(CoreClient(rec))
        val sid = newCoderChat(api)
        val png = android.util.Base64.decode(TINY_PNG, android.util.Base64.DEFAULT)
        ImagePickerHook.override = { listOf("ci-shot.png" to png) }
        compose.tap("attach_image")
        waitTag("attachment_0")
        ImagePickerHook.override = { listOf("notes.txt" to "x".toByteArray()) }
        compose.tap("attach_image")
        waitText("png, jpg, gif or webp only", 5_000) // 非图片本地就拒绝
        compose.onNodeWithTag("composer").performTextInput("看这张图")
        compose.tap("send")
        // reverseLayout 的 LazyColumn 在助手长回复时会把用户气泡滚出组合树；先滚到含图片计数的用户气泡。
        compose.waitUntil(30_000) {
            try {
                compose.onNodeWithTag("chat_list").performScrollToNode(hasText("1 image(s)", substring = true))
                true
            } catch (_: Throwable) { false }
        }
        waitText("1 image(s)", 30_000)
        goneTag("attachment_0")
        // Core 收到的 user 事件带着工作区里的图片路径
        compose.waitUntil(30_000) {
            api.client.get("/api/roles/coder/sessions/$sid/events?stream=0&since=0&limit=150").let { it as kotlinx.serialization.json.JsonObject }
                .objects("events").any { it.str("type") == "user" && it.toString().contains("uploads/") }
        }
    }

    @Test fun executionPickerSwitchesThisConversationToAPoolChannel() {
        val rec = pairedLaunch()
        val api = CoreApi(CoreClient(rec))
        val sid = newCoderChat(api)
        val ch = api.pool().objects("providers").first { it.string("name") == "CI 假模型" }
        val pid = ch.string("id")
        waitTag("exec_picker"); compose.tap("exec_picker")
        waitTag("exec_dialog")
        waitTag("exec_provider_pool_$pid"); compose.tap("exec_provider_pool_$pid")
        waitTag("exec_model_e2e-model"); compose.tap("exec_model_e2e-model")
        compose.tap("exec_apply")
        goneTag("exec_dialog")
        val rt = api.threadRuntime("coder", sid)
        val exec = rt.obj("execution") ?: rt.obj("pendingExecution")
        assertEquals("pool", exec?.str("kind"))
        assertEquals(pid, exec?.str("providerId"))
        assertEquals("e2e-model", exec?.str("model"))
        compose.waitUntil(10_000) { compose.onAllNodesWithText("e2e-model", substring = true).fetchSemanticsNodes().isNotEmpty() }
        // 切回默认
        compose.tap("exec_picker")
        waitTag("exec_provider_default"); compose.tap("exec_provider_default")
        compose.tap("exec_apply")
        goneTag("exec_dialog")
        val back = api.threadRuntime("coder", sid)
        assertTrue("回到默认后不再有会话级执行设置", back.obj("execution") == null || back.str("executionSource") != "thread")
    }

    @Test fun cliAccountsLifecycleAndUnifiedQuotas() {
        val rec = pairedLaunch()
        val api = CoreApi(CoreClient(rec))
        compose.tap("tab_2")
        waitTag("pool_list")
        compose.tapInList("pool_list", "cli_new")
        waitTag("cli_create")
        compose.onNodeWithTag("cli_create").assertIsNotEnabled()
        compose.tap("cli_agent_codex")
        compose.onNodeWithTag("cli_name").performTextInput("CI Codex 账号")
        compose.onNodeWithTag("cli_create").assertIsNotEnabled() // 用途默认不选
        compose.tap("cli_purpose_code")
        compose.onNodeWithTag("cli_create").assertIsEnabled(); compose.tap("cli_create")
        waitTag("pool_list")
        var inst: kotlinx.serialization.json.JsonObject? = null
        compose.waitUntil(15_000) { inst = api.cliAccounts().firstOrNull { it.string("displayName") == "CI Codex 账号" }; inst != null }
        val id = inst!!.string("id")
        assertEquals("code", inst!!.str("purpose") ?: "code")
        compose.tapInList("pool_list", "cli_$id")
        waitTag("cli_dialog")
        compose.tap("cli_toggle")
        compose.waitUntil(10_000) { api.cliAccounts().first { it.string("id") == id }.bool("enabled") == false }
        // 用途锁定：客户端本地就拒绝
        org.junit.Assert.assertThrows(IllegalArgumentException::class.java) { api.patchCliAccount(id, ai.crane.core.json("purpose" to "bot")) }
        // 统一额度：列出并能刷新
        compose.onNodeWithTag("pool_list").performScrollToNode(hasTestTag("quota_section"))
        waitTag("quota_summary")
        compose.tap("quota_refresh")
        waitTag("quota_summary")
        // 删除
        compose.tapInList("pool_list", "cli_$id")
        waitTag("cli_delete"); compose.tap("cli_delete")
        waitTag("cli_delete_confirm"); compose.tap("cli_delete_confirm")
        compose.waitUntil(10_000) { api.cliAccounts().none { it.string("id") == id } }
    }

    @Test fun localConfigImportPreviewFromPool() {
        pairedLaunch()
        compose.tap("tab_2")
        waitTag("pool_import"); compose.tap("pool_import")
        waitTag("import_dialog")
        // CI 的 Core 用户目录是空的：预览如实说没有可导入的配置
        waitTag("import_empty")
        compose.onNodeWithTag("import_confirm").assertDoesNotExist()
        compose.tap("import_retry")
        waitTag("import_empty")
        compose.onNodeWithTag("import_confirm").assertDoesNotExist()
        compose.tap("import_add_channel")
        goneTag("import_dialog")
        waitTag("channel_create")
        compose.onNodeWithTag("channel_create").assertIsNotEnabled()
    }

    @Test fun firstRunCardFollowsCoreFactsAndSkipIsRemembered() {
        val rec = pairedLaunch()
        val api = CoreApi(CoreClient(rec))
        val steps = FirstRun.steps(api.pool().objects("providers").size + api.cliAccounts().size, api.bots().size, api.threads())
        if (FirstRun.allDone(steps)) {
            Thread.sleep(2500)
            assertTrue("三步都完成时不显示引导", compose.onAllNodesWithTag("first_run").fetchSemanticsNodes().isEmpty())
            return
        }
        waitTag("first_run")
        for (s in steps) waitTag("first_run_" + s.id + if (s.done) "_done" else "_todo")
        compose.tap("first_run_skip")
        goneTag("first_run")
        assertTrue(FirstRunPrefs.skipped(TestStore.context, rec.deviceId))
    }

    private companion object {
        const val TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC"
    }
}

/** 引导卡本体：步骤状态、按钮回调、跳过（不连 Core，纯界面）。 */
@RunWith(AndroidJUnit4::class)
class FirstRunGuideUiTest {
    @get:Rule val compose = createComposeRule()

    @Test fun disconnectedScanCanRetryWithoutPretendingTheComputerIsEmpty() {
        lateinit var model: AppModel
        var closed = false
        compose.setContent {
            model = androidx.lifecycle.viewmodel.compose.viewModel()
            CraneTheme(false) { LocalImportDialog(model) { closed = true } }
        }
        compose.onNodeWithTag("import_error").assertExists()
        compose.onNodeWithTag("import_empty").assertDoesNotExist()
        compose.onNodeWithTag("import_confirm").assertDoesNotExist()
        compose.tap("import_retry")
        compose.onNodeWithTag("import_error").assertExists()
        compose.onNodeWithTag("import_add_channel").assertDoesNotExist()
        compose.runOnIdle {
            assertNull(model.message)
            assertFalse(closed)
            assertEquals(Screen.Servers, model.top)
        }
    }

    @Test fun showsEachStepStateAndRoutesActions() {
        UiPrefs.zh = false
        var skipped = false; var imported = false; val tabs = ArrayList<Int>()
        compose.setContent {
            CraneTheme(false) {
                FirstRunGuide(listOf(FirstRun.Step("account", false), FirstRun.Step("create", true), FirstRun.Step("message", false)),
                    onSkip = { skipped = true }, onImport = { imported = true }, goTab = { tabs.add(it) })
            }
        }
        compose.onNodeWithTag("first_run_account_todo").assertExists()
        compose.onNodeWithTag("first_run_create_done").assertExists()
        compose.onNodeWithTag("first_run_message_todo").assertExists()
        assertTrue(compose.onAllNodesWithTag("first_run_roles").fetchSemanticsNodes().isEmpty()) // 已完成的步骤不再给按钮
        compose.tap("first_run_import")
        compose.tap("first_run_pool")
        compose.tap("first_run_skip")
        assertTrue(imported); assertTrue(skipped); assertEquals(listOf(2), tabs)
    }

    @Test fun skipIsStoredPerComputerInItsOwnPrefsFile() {
        val ctx = TestStore.context
        ctx.getSharedPreferences("crane_onboarding", android.content.Context.MODE_PRIVATE).edit().clear().commit()
        assertFalse(FirstRunPrefs.skipped(ctx, "dev-a"))
        FirstRunPrefs.skip(ctx, "dev-a")
        compose.waitForIdle()
        assertTrue(FirstRunPrefs.skipped(ctx, "dev-a"))
        assertFalse(FirstRunPrefs.skipped(ctx, "dev-b"))
    }
}

/** 代码工作区：绑定 CI 仓库 → 改动 / diff → 暂存 → 提交 → 终端 → PR（无 origin 如实说明）。 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class CodeWorkspaceUiTest {
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    @get:Rule(order = 0) val dump = DumpOnFailure { compose }
    private var scenario: ActivityScenario<MainActivity>? = null

    @Before fun clean() { TestStore.wipe(); UiPrefs.zh = false }
    @After fun close() { scenario?.close() }

    private fun waitTag(tag: String, ms: Long = 20_000) = compose.waitOrDump(ms, "tag $tag") { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
    private fun waitText(t: String, ms: Long = 30_000) = compose.waitOrDump(ms, "文字 $t") { compose.onAllNodesWithText(t, substring = true).fetchSemanticsNodes().isNotEmpty() }

    @Test fun bindRepoReviewStageCommitRunCommandAndPr() {
        CiCore.require()
        assumeTrue("CI 没传 craneRepo", CiCore.repo != null)
        val rec = Pairing.pair(CiCore.base!!, CiCore.newPairCode(), "", "CI 代码").record
        SecureStore(TestStore.context).write(ServerList.of(listOf(rec)))
        val api = CoreApi(CoreClient(rec))
        scenario = ActivityScenario.launch(MainActivity::class.java)
        waitTag("server_" + rec.deviceId); compose.onNodeWithTag("server_" + rec.deviceId).performClick()
        waitTag("tab_1"); compose.tap("tab_1")
        waitTag("role_coder"); compose.tap("role_coder")
        waitTag("session_new"); compose.tap("session_new")
        waitTag("chat_more"); compose.tap("chat_more")
        waitTag("open_code"); compose.tap("open_code")
        waitTag("code_bind")
        compose.onNodeWithTag("code_repo").performTextInput(CiCore.repo!!)
        compose.tap("code_mode_local")
        compose.tap("code_bind_submit")
        waitTag("code_binding")
        waitTag("code_file_README.md"); waitTag("code_file_notes.txt")
        // diff
        compose.tap("code_open_README.md")
        waitTag("code_diff"); waitText("changed by CI")
        compose.tap("code_diff_close")
        // 暂存 README，提交
        compose.tap("code_stage_README.md")
        waitTag("code_unstage_README.md")
        compose.onNodeWithTag("code_changes").performScrollToNode(hasTestTag("code_commit_message"))
        compose.onNodeWithTag("code_commit_message").performTextInput("ci: 手机上提交")
        // Commit 按钮在 message 非空且有已暂存项时才 enable；未写入 state 时 tap 会空点。
        compose.waitUntil(10_000) {
            try { compose.onNodeWithTag("code_commit").assertIsEnabled(); true } catch (_: Throwable) { false }
        }
        // 320×640 小屏上输入法盖住底部 Commit，点击会落空；走 IME Done（产品侧 onDone 同 Commit）。
        compose.onNodeWithTag("code_commit_message").performImeAction()
        compose.waitUntil(20_000) { compose.onAllNodesWithTag("code_file_README.md").fetchSemanticsNodes().isEmpty() }
        waitTag("code_file_notes.txt")
        // 终端：在电脑上跑命令，看到刚才的提交
        compose.tap("code_tab_terminal")
        waitTag("code_command"); compose.onNodeWithTag("code_command").performTextInput("git log --oneline -2")
        compose.tap("code_run")
        waitTag("code_exit", 60_000)
        waitText("手机上提交"); waitText("ci: init")
        // PR：没有 origin 远端时如实说明
        compose.tap("code_tab_pr")
        waitTag("code_pr_noremote")
        val binding = api.worktreeBindings().firstOrNull { it.string("worktreePath") == CiCore.repo || it.string("repoPath") == CiCore.repo }
        assertTrue("Core 记下了绑定", binding != null)
    }
}

