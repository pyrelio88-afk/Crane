package ai.crane.perfdriver

import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.Direction
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import java.io.File
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Test
import org.junit.runner.RunWith

/**
 * 对话区性能门槛的黑盒驱动：同一套场景分别驱动新版（Compose）与老版（Java 手搭 View），只报实测值。
 * 参数：target=new|legacy、craneCore、cranePairCode、label、sessA/sessB/tagA/tagB。结果写到驱动自己的 files/perf-<label>.json（CI 用 run-as 取）。
 * 计时口径：从点击（或发出操作）到目标文字出现在屏幕上（UiAutomator 每 50 ms 查一次无障碍树）。
 */
@RunWith(AndroidJUnit4::class)
class PerfTest {
    private val inst = InstrumentationRegistry.getInstrumentation()
    private val args = InstrumentationRegistry.getArguments()
    private val device = UiDevice.getInstance(inst)
    private val pkg = "ai.crane.android"
    private val target = args.getString("target") ?: "new"
    private val legacy = target == "legacy"
    private val out = JSONObject().put("target", target)
    private val notes = JSONArray()

    private fun sh(cmd: String): String = device.executeShellCommand(cmd)

    private fun save() {
        out.put("notes", notes)
        File(inst.targetContext.filesDir, "perf-${args.getString("label") ?: target}.json").writeText(out.toString(2))
        println("CRANE-PERF " + out.toString())
    }

    /** 等到 selector 出现；返回耗时毫秒，超时返回 -1。 */
    private fun waitFor(sel: BySelector, timeoutMs: Long, pollMs: Long = 50): Long {
        val t0 = SystemClock.elapsedRealtime()
        while (SystemClock.elapsedRealtime() - t0 < timeoutMs) {
            val o = try { device.findObject(sel) } catch (_: Exception) { null }
            if (o != null && visible(o)) return SystemClock.elapsedRealtime() - t0
            SystemClock.sleep(pollMs)
        }
        return -1
    }

    private fun visible(o: UiObject2): Boolean = try { val r = o.visibleBounds; r.width() > 0 && r.height() > 0 } catch (_: Exception) { false }

    private fun must(sel: BySelector, timeoutMs: Long, what: String): UiObject2 {
        if (waitFor(sel, timeoutMs, 200) < 0) throw AssertionError("等不到：$what")
        return device.findObject(sel)
    }

    private fun timed(name: String, timeoutMs: Long, action: () -> Unit, until: BySelector): Long {
        val t0 = SystemClock.elapsedRealtime()
        action()
        val waited = waitFor(until, timeoutMs)
        val ms = if (waited < 0) -1 else SystemClock.elapsedRealtime() - t0
        if (ms < 0) notes.put("$name 超时（>${timeoutMs} ms）")
        return ms
    }

    private fun gfx(): JSONObject {
        val txt = sh("dumpsys gfxinfo $pkg")
        val o = JSONObject()
        fun num(re: String) = Regex(re).find(txt)?.groupValues?.get(1)
        o.put("totalFrames", num("Total frames rendered: (\\d+)")?.toInt() ?: -1)
        o.put("jankyFrames", num("Janky frames: (\\d+)")?.toInt() ?: -1)
        o.put("p50Ms", num("50th percentile: (\\d+)ms")?.toInt() ?: -1)
        o.put("p90Ms", num("90th percentile: (\\d+)ms")?.toInt() ?: -1)
        o.put("p95Ms", num("95th percentile: (\\d+)ms")?.toInt() ?: -1)
        o.put("p99Ms", num("99th percentile: (\\d+)ms")?.toInt() ?: -1)
        // 直方图：统计 > 33 ms 的帧数
        val hist = Regex("HISTOGRAM: (.*)").find(txt)?.groupValues?.get(1) ?: ""
        var over33 = 0
        for (m in Regex("(\\d+)ms=(\\d+)").findAll(hist)) if (m.groupValues[1].toInt() > 33) over33 += m.groupValues[2].toInt()
        o.put("framesOver33ms", over33)
        return o
    }

    private fun pssKb(): Int {
        val txt = sh("dumpsys meminfo $pkg")
        return (Regex("TOTAL PSS:\\s+(\\d+)").find(txt) ?: Regex("\\n\\s*TOTAL\\s+(\\d+)").find(txt))?.groupValues?.get(1)?.toInt() ?: -1
    }

    // ---------------- 两个版本各自的操作 ----------------

    private fun launchFresh() {
        sh("am force-stop $pkg"); SystemClock.sleep(800)
        sh("am start -W -n $pkg/.MainActivity")
        must(By.pkg(pkg).depth(0), 15_000, "应用首屏")
    }

    /** Compose OutlinedTextField 的 state 不会吃 UiAutomator 的 `obj.text = …`；要点进框再 shell input。 */
    private fun typeInto(res: String, value: String, what: String) {
        val o = must(By.res(res), 10_000, what)
        o.click()
        SystemClock.sleep(200)
        // 清空：全选 + 删除（Compose 上 clear()/text= 经常无效）
        sh("input keyevent 123") // move end
        repeat(40) { sh("input keyevent 67") } // DEL
        // 空格等特殊字符用 %s；http:// 里的 : / 也要 escape
        val escaped = value.replace(" ", "%s").replace("'", "")
        sh("input text $escaped")
        SystemClock.sleep(200)
    }

    private fun pair(core: String, code: String) {
        if (legacy) {
            must(By.text("Pair with QR / code"), 15_000, "老版配对入口").click()
            val fields = device.wait(Until.findObjects(By.clazz("android.widget.EditText")), 10_000)
            require(fields != null && fields.size >= 2) { "老版配对页缺少输入框" }
            fields[0].click(); fields[0].text = core
            fields[1].click(); fields[1].text = code
            device.findObject(By.text("Pair this phone")).click()
            must(By.text("They match"), 30_000, "老版核对码弹窗").click()
            must(By.text("Open"), 30_000, "老版角色列表")
        } else {
            must(By.res("pair_open"), 15_000, "配对入口").click()
            typeInto("pair_origin", core, "地址输入框")
            typeInto("pair_code", code, "配对码输入框")
            must(By.res("pair_submit"), 5_000, "提交配对").click()
            // 配对中有 BusyOverlay；成功后 AlertDialog 按钮 testTag=pair_check_ok
            must(By.res("pair_check_ok"), 30_000, "核对码弹窗").click()
            must(By.res("tab_1"), 15_000, "主页").click()
        }
    }

    private fun openRole() {
        if (legacy) {
            val title = must(By.textStartsWith("码匠"), 20_000, "老版 coder 角色卡")
            title.parent.findObject(By.clazz("android.widget.Button")).click()
            must(By.text("New conversation"), 20_000, "老版会话列表")
        } else {
            must(By.res("role_coder"), 20_000, "coder 角色").click()
            must(By.res("session_$sA"), 20_000, "会话列表")
        }
    }

    private fun clickSession(sid: String, title: String) {
        if (legacy) {
            val t = must(By.text(title), 30_000, "老版会话卡 $title")
            t.parent.findObject(By.clazz("android.widget.Button")).click()
        } else must(By.res("session_$sid"), 30_000, "会话 $sid").click()
    }

    private fun backToSessions(sid: String, title: String) {
        device.pressBack()
        if (legacy) must(By.text(title), 30_000, "老版回到会话列表") else must(By.res("session_$sid"), 30_000, "回到会话列表")
    }

    private val sA = args.getString("sessA") ?: "long-a"
    private val sB = args.getString("sessB") ?: "long-b"
    private val tA = args.getString("tagA") ?: "A"
    private val tB = args.getString("tagB") ?: "B"
    private val titleA = "长会话 $tA"
    private val titleB = "长会话 $tB"
    private val markerA = By.textContains("长会话${tA}末条标记")
    private val markerB = By.textContains("长会话${tB}末条标记")
    private val firstA = By.textContains("长对话起点$tA")

    @Test fun conversationGate() {
        val core = args.getString("craneCore")!!
        val code = args.getString("cranePairCode")!!
        try {
            launchFresh()
            pair(core, code)
            openRole()
            out.put("firstScreenPssKbAfterPair", pssKb())

            // 1) 打开长会话（12,500 事件）到最新一条可见
            val openA = timed("打开长会话", 180_000, { clickSession(sA, titleA) }, markerA)
            out.put("openLongSessionMs", openA)
            out.put("pssAfterOpenKb", pssKb())

            // 2) 跳到最早的历史
            val jump = if (legacy) {
                // 老版没有「最早」按钮：用户只能往上甩；连续快速上甩直到首条可见
                val t0 = SystemClock.elapsedRealtime()
                var ms = -1L
                val sv = device.findObject(By.clazz("android.widget.ScrollView"))
                while (SystemClock.elapsedRealtime() - t0 < 180_000) {
                    val o = device.findObject(firstA)
                    if (o != null && visible(o)) { ms = SystemClock.elapsedRealtime() - t0; break }
                    try { sv.fling(Direction.UP, 20000) } catch (_: Exception) { SystemClock.sleep(100) }
                }
                if (ms < 0) notes.put("跳到最早 超时（>180000 ms）")
                ms
            } else timed("跳到最早", 60_000, { device.findObject(By.res("jump_earliest")).click() }, firstA)
            out.put("jumpToEarliestMs", jump)

            // 3) 两个长会话来回切换 10 次（每次：返回 → 点另一个会话 → 等它的最新一条出现）
            val switches = JSONArray()
            var onA = true
            for (i in 0 until 10) {
                backToSessions(if (onA) sB else sA, if (onA) titleB else titleA)
                val ms = if (onA) timed("切换 $i", 180_000, { clickSession(sB, titleB) }, markerB)
                         else timed("切换 $i", 180_000, { clickSession(sA, titleA) }, markerA)
                switches.put(ms)
                onA = !onA
                if (ms < 0 || ms > 60_000) { if (ms > 60_000) notes.put("单次切换超过 60 秒，停止后续切换"); break }
            }
            out.put("switchMs", switches)
            val ok = (0 until switches.length()).map { switches.getLong(it) }.filter { it >= 0 }.sorted()
            if (ok.isNotEmpty()) { out.put("switchMedianMs", ok[ok.size / 2]); out.put("switchMaxMs", ok.last()) }

            // 4) 在长会话 A 里流式输出 600 段（假模型每 60 ms 一段）
            if (!onA) { backToSessions(sA, titleA); clickSession(sA, titleA); waitFor(markerA, 180_000) }
            val composer = if (legacy) device.findObjects(By.clazz("android.widget.EditText")).last() else device.findObject(By.res("composer"))
            composer.text = "E2E-SLOW:600"
            sh("dumpsys gfxinfo $pkg reset")
            val t0 = SystemClock.elapsedRealtime()
            (if (legacy) device.findObject(By.text("Send")) else device.findObject(By.res("send"))).click()
            val firstDelta = waitFor(By.textContains("流式第 1 段"), 180_000)
            val all = waitFor(By.textContains("流式第 600 段"), 240_000, 200)
            out.put("streamFirstSegmentMs", firstDelta)
            out.put("streamAllSegmentsMs", if (all < 0) -1 else SystemClock.elapsedRealtime() - t0)
            out.put("streamFrames", gfx())
            SystemClock.sleep(1500)
            out.put("pssAfterStreamKb", pssKb())
        } catch (e: Throwable) {
            notes.put("中止：" + e.javaClass.simpleName + " " + (e.message ?: ""))
            throw e
        } finally { save() }
    }
}
