package ai.crane.android

import android.util.Log
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.printToString
import org.junit.rules.TestWatcher
import org.junit.runner.Description

/**
 * 小屏模拟器（320×640 dp）上点击：先把节点滚进可见区域再点（输入法弹出后，竖向滚动容器底部的按钮常在屏幕外，
 * 测试框架注入的点击落在屏幕外就没有命中）。没有可滚动的祖先时直接点。
 */
fun ComposeTestRule.tap(tag: String) {
    val n = onNodeWithTag(tag)
    try { n.performScrollTo() } catch (_: AssertionError) {} catch (_: IllegalStateException) {}
    n.performClick()
}

/** 懒加载列表里的项：先等列表把它加载进数据（滚到它），再点。 */
fun ComposeTestRule.tapInList(list: String, tag: String, ms: Long = 30_000) {
    waitUntil(ms) {
        onAllNodesWithTag(list).fetchSemanticsNodes().isNotEmpty() &&
            try { onNodeWithTag(list).performScrollToNode(hasTestTag(tag)); true } catch (_: AssertionError) { false } catch (_: IllegalStateException) { false }
    }
    onNodeWithTag(tag).performClick()
}

/** 等条件成立；超时先把当前语义树打到 logcat 再抛（规则层的 TestWatcher 触发时界面已被 @After 关掉，打不出来）。 */
fun ComposeTestRule.waitOrDump(ms: Long, what: String, cond: () -> Boolean) {
    try { waitUntil(ms, cond) } catch (e: Throwable) {
        try {
            Log.e("CraneUiDump", "等不到：$what")
            onRoot(useUnmergedTree = true).printToString(maxDepth = 60).chunked(3500).forEach { Log.e("CraneUiDump", it) }
        } catch (t: Throwable) { Log.e("CraneUiDump", "dump failed: $t") }
        throw AssertionError("等不到：$what", e)
    }
}

/** 测试失败时把当前界面的语义树打到 logcat（CI 的测试结果里带着 logcat），便于定位。 */
class DumpOnFailure(private val compose: () -> ComposeTestRule) : TestWatcher() {
    override fun failed(e: Throwable?, description: Description?) {
        try {
            val tree = compose().onRoot(useUnmergedTree = true).printToString(maxDepth = 60)
            tree.chunked(3500).forEach { Log.e("CraneUiDump", it) }
        } catch (t: Throwable) { Log.e("CraneUiDump", "dump failed: $t") }
    }
}
