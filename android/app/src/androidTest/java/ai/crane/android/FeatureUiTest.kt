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
    @get:Rule val compose = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null

    @Before fun clean() { TestStore.wipe(); UiPrefs.zh = false }
    @After fun close() { scenario?.close() }

    private fun launch() { scenario = ActivityScenario.launch(MainActivity::class.java) }
    private fun waitTag(tag: String, ms: Long = 20_000) = compose.waitUntil(ms) { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
    private fun waitText(t: String, ms: Long = 30_000) = compose.waitUntil(ms) { compose.onAllNodesWithText(t, substring = true).fetchSemanticsNodes().isNotEmpty() }

    /** 不经界面直接配好一台电脑（写进 SecureStore），再启动应用点进去。 */
    private fun pairedLaunch(): ServerRecord {
        CiCore.require()
        val rec = Pairing.pair(CiCore.base!!, CiCore.newPairCode(), "", "CI UI").record
        SecureStore(TestStore.context).write(ServerList.of(listOf(rec)))
        launch()
        waitTag("server_" + rec.deviceId)
        compose.onNodeWithTag("server_" + rec.deviceId).performClick()
        waitTag("tab_0")
        return rec
    }

    @Test fun pairThroughUiChatModesCopyAndThreads() {
        CiCore.require()
        launch()
        waitTag("pair_open"); compose.onNodeWithTag("pair_open").performClick()
        compose.onNodeWithTag("pair_origin").performTextInput(CiCore.base!!)
        compose.onNodeWithTag("pair_code").performTextInput(CiCore.newPairCode())
        compose.onNodeWithTag("pair_submit").performClick()
        waitTag("pair_check_ok")
        compose.onNodeWithText("Paired").assertExists()
        compose.onNodeWithTag("pair_check_ok").performClick()
        // 角色 → coder → 新建对话 → 发送
        compose.onNodeWithTag("tab_1").performClick()
        waitTag("role_coder"); compose.onNodeWithTag("role_coder").performClick()
        waitTag("session_new"); compose.onNodeWithTag("session_new").performClick()
        waitTag("composer")
        compose.onNodeWithTag("composer").performTextInput("UI 测试你好")
        compose.onNodeWithTag("send").performClick()
        waitText("轮回复", 60_000)
        // 模式切换：Core 记一条 mode 事件，时间线显示
        compose.onNodeWithTag("mode_plan").performClick()
        waitText("Mode → plan")
        // 长按复制整条
        compose.onAllNodesWithText("轮回复", substring = true).onFirst().performTouchInput { longClick() }
        waitText("Copy message"); compose.onNodeWithText("Copy message").performClick()
        waitText("Copied", 5_000)
        // 统一会话列表能看到它，并能置顶
        repeat(2) { scenario!!.onActivity { it.onBackPressedDispatcher.onBackPressed() }; compose.waitForIdle() }
        compose.onNodeWithTag("tab_0").performClick()
        waitText("UI 测试你好")
    }

    @Test fun poolPurposeMustBeChosenAndIsLocked() {
        val rec = pairedLaunch()
        compose.onNodeWithTag("tab_2").performClick()
        waitTag("channel_new"); compose.onNodeWithTag("channel_new").performClick()
        waitTag("channel_create")
        compose.onNodeWithTag("channel_create").assertIsNotEnabled()
        compose.onNodeWithTag("channel_name").performTextInput("UI 渠道")
        compose.onNodeWithTag("channel_key").performTextInput("sk-ui-synthetic-placeholder-0000")
        compose.onNodeWithTag("channel_create").assertIsNotEnabled() // 用途默认不选
        compose.onNodeWithTag("purpose_bot").performClick()
        compose.onNodeWithTag("channel_create").assertIsEnabled().performClick()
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
        compose.onNodeWithTag("tab_3").performClick()
        waitTag("settings_server_name")
        Thread.sleep(2500) // 等设置读回来再改，避免被异步回填覆盖
        compose.onNodeWithTag("settings_server_name").performTextClearance()
        compose.onNodeWithTag("settings_server_name").performTextInput("UI-改名")
        compose.onNodeWithTag("settings_save").performClick()
        waitText("Saved", 10_000)
        assertEquals("UI-改名", CoreApi(CoreClient(rec)).settings().value("serverName"))
        compose.onNodeWithTag("forget").performClick()
        waitTag("confirm_forget"); compose.onNodeWithTag("confirm_forget").performClick()
        waitTag("pair_open")
        assertTrue(SecureStore(TestStore.context).read().records.none { it.deviceId == rec.deviceId })
    }

    @Test fun longSessionOpensAtLatestAndJumpsToEarliest() {
        pairedLaunch()
        compose.onNodeWithTag("tab_1").performClick()
        waitTag("role_coder"); compose.onNodeWithTag("role_coder").performClick()
        waitTag("session_long-a"); compose.onNodeWithTag("session_long-a").performClick()
        waitText("长会话A末条标记", 60_000)
        compose.onNodeWithTag("jump_earliest").performClick()
        waitText("长对话起点A", 20_000)
        waitTag("jump_latest")
        compose.onNodeWithTag("jump_latest").performClick()
        waitText("长会话A末条标记", 20_000)
    }

    @Test fun unreadableStoreShowsRecoveryAndNeverOverwrites() {
        TestStore.putRaw("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")
        val before = TestStore.fileDigest()
        launch()
        waitTag("recovery")
        Thread.sleep(1500)
        assertEquals("恢复页不得改动原数据", before, TestStore.fileDigest())
        compose.onNodeWithTag("recovery_repair").performClick()
        waitTag("recovery_confirm")
        assertEquals("确认前仍不改动", before, TestStore.fileDigest())
        compose.onNodeWithTag("recovery_confirm").performClick()
        waitTag("pair_origin")
        assertEquals(null, TestStore.rawBlob())
    }
}
