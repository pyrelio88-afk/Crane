package ai.crane.android

import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextClearance
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import ai.crane.core.ApiError
import ai.crane.core.CoreApi
import ai.crane.core.CoreClient
import ai.crane.core.Pairing
import ai.crane.core.ServerList
import ai.crane.core.ServerRecord
import ai.crane.core.json
import ai.crane.core.objects
import ai.crane.core.str
import ai.crane.core.string
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** 模拟器上对真实 CI Core 的 Compose UI 测试：配对、对话、模式、复制、会话列表、号池用途锁定、设置、遗忘、恢复页。 */
@OptIn(ExperimentalTestApi::class)
@RunWith(AndroidJUnit4::class)
class FeatureUiTest {
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    @get:Rule(order = 0) val dump = DumpOnFailure { compose }
    private var scenario: ActivityScenario<MainActivity>? = null

    @Before fun clean() { TestStore.wipe(); UiPrefs.zh = false }
    @After fun close() { scenario?.close() }

    private fun launch() { scenario = ActivityScenario.launch(MainActivity::class.java) }
    private fun waitTag(tag: String, ms: Long = 20_000) = compose.waitOrDump(ms, "tag $tag") { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
    private fun waitText(t: String, ms: Long = 30_000) = compose.waitOrDump(ms, "文字 $t") { compose.onAllNodesWithText(t, substring = true).fetchSemanticsNodes().isNotEmpty() }

    /** 不经界面直接配好一台电脑（写进 SecureStore），再启动应用点进去。 */
    private fun pairedLaunch(): ServerRecord {
        CiCore.require()
        val rec = Pairing.pair(CiCore.base!!, CiCore.newPairCode(), "", "CI UI").record
        SecureStore(TestStore.context).write(ServerList.of(listOf(rec)))
        launch()
        waitTag("server_" + rec.deviceId)
        compose.tap("server_" + rec.deviceId)
        waitTag("tab_0")
        return rec
    }

    @Test fun pairThroughUiChatModesCopyAndThreads() {
        CiCore.require()
        launch()
        waitTag("pair_open"); compose.tap("pair_open")
        compose.onNodeWithTag("pair_origin").performTextInput(CiCore.base!!)
        compose.onNodeWithTag("pair_code").performTextInput(CiCore.newPairCode())
        compose.tap("pair_submit")
        waitTag("pair_check_ok")
        compose.onNodeWithText("Paired").assertExists()
        compose.tap("pair_check_ok")
        // 角色 → coder → 新建对话 → 发送
        compose.tap("tab_1")
        waitTag("role_coder"); compose.tap("role_coder")
        waitTag("session_new"); compose.tap("session_new")
        waitTag("composer")
        compose.onNodeWithTag("composer").performTextInput("UI 测试你好")
        compose.tap("send")
        waitText("轮回复", 60_000)
        // 模式切换：Core 记一条 mode 事件，时间线显示
        compose.tap("mode_plan")
        waitText("Mode → plan")
        // 长按复制整条
        compose.onAllNodesWithText("轮回复", substring = true).onFirst().performTouchInput { longClick() }
        waitText("Copy message"); compose.onNodeWithText("Copy message").performClick()
        waitText("Copied", 5_000)
        // 统一会话列表能看到它，并能置顶
        repeat(2) { scenario!!.onActivity { it.onBackPressedDispatcher.onBackPressed() }; compose.waitForIdle() }
        compose.tap("tab_0")
        waitText("UI 测试你好")
    }

    @Test fun poolPurposeMustBeChosenAndIsLocked() {
        val rec = pairedLaunch()
        compose.tap("tab_2")
        waitTag("channel_new"); compose.tap("channel_new")
        waitTag("channel_create")
        compose.onNodeWithTag("channel_create").assertIsNotEnabled()
        compose.onNodeWithTag("channel_name").performTextInput("UI 渠道")
        compose.onNodeWithTag("channel_key").performTextInput("sk-ui-synthetic-placeholder-0000")
        compose.onNodeWithTag("channel_base").performTextInput("http://127.0.0.1:9/v1") // Core 要求 http(s) baseUrl（不填 400）
        compose.onNodeWithTag("channel_create").assertIsNotEnabled() // 用途默认不选
        compose.tap("purpose_bot")
        compose.onNodeWithTag("channel_create").assertIsEnabled(); compose.tap("channel_create")
        waitTag("channel_purpose")
        waitText("For Bots")
        waitText("locked after creation")
        // Core 端同样锁定：改用途 409 purpose_locked；客户端封装本地就拒绝
        val api = CoreApi(CoreClient(rec))
        val ch = api.pool().objects("providers").first { it.string("name") == "UI 渠道" }
        assertEquals("bot", ch.str("purpose"))
        val e = assertThrows(ApiError::class.java) { api.client.patch("/api/pool/" + ch.string("id"), json("purpose" to "code")) }
        assertEquals(409, e.status)
        assertThrows(IllegalArgumentException::class.java) { api.patchChannel(ch.string("id"), json("purpose" to "code")) }
    }

    @Test fun settingsServerNameAndForget() {
        val rec = pairedLaunch()
        compose.tap("tab_3")
        waitTag("settings_server_name")
        Thread.sleep(2500) // 等设置读回来再改，避免被异步回填覆盖
        compose.onNodeWithTag("settings_server_name").performTextClearance()
        compose.onNodeWithTag("settings_server_name").performTextInput("UI-改名")
        compose.tap("settings_save")
        waitText("Saved", 10_000)
        assertEquals("UI-改名", CoreApi(CoreClient(rec)).settings().value("serverName"))
        compose.tap("forget")
        waitTag("confirm_forget"); compose.tap("confirm_forget")
        waitTag("pair_open")
        assertTrue(SecureStore(TestStore.context).read().records.none { it.deviceId == rec.deviceId })
    }

    @Test fun longSessionOpensAtLatestAndJumpsToEarliest() {
        pairedLaunch()
        compose.tap("tab_1")
        waitTag("role_coder"); compose.tap("role_coder")
        compose.tapInList("sessions_list", "session_long-a")
        waitText("长会话A末条标记", 60_000)
        compose.tap("jump_earliest")
        waitText("长对话起点A", 20_000)
        waitTag("jump_latest")
        compose.tap("jump_latest")
        waitText("长会话A末条标记", 20_000)
    }

    @Test fun unreadableStoreShowsRecoveryAndNeverOverwrites() {
        TestStore.putRaw("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        val before = TestStore.fileDigest()
        launch()
        waitTag("recovery")
        Thread.sleep(1500)
        assertEquals("恢复页不得改动原数据", before, TestStore.fileDigest())
        compose.tap("recovery_repair")
        waitTag("recovery_confirm")
        assertEquals("确认前仍不改动", before, TestStore.fileDigest())
        compose.tap("recovery_confirm")
        waitTag("pair_origin")
        assertEquals(null, TestStore.rawBlob())
    }
}
