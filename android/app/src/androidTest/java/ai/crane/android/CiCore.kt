package ai.crane.android

import androidx.test.platform.app.InstrumentationRegistry
import ai.crane.core.CoreClient
import ai.crane.core.Pairing
import ai.crane.core.ServerRecord
import ai.crane.core.json
import ai.crane.core.str
import org.junit.Assume.assumeTrue

/**
 * CI 在 runner 上起的真实 Core（模拟器经 10.0.2.2 访问）。CI 只给一枚一次性配对码；
 * 第一次用它换到一个「引导设备」令牌，之后各测试需要的新配对码都由这个设备 POST /api/devices/pair 现场生成（2 分钟有效，用多少要多少）。
 */
object CiCore {
    val base: String? get() = InstrumentationRegistry.getArguments().getString("craneCore")
    private val firstCode: String? get() = InstrumentationRegistry.getArguments().getString("cranePairCode")
    @Volatile private var bootstrap: ServerRecord? = null

    fun require() = assumeTrue("没有传 craneCore / cranePairCode，跳过（CI 会传）", base != null && firstCode != null)

    @Synchronized fun bootstrapRecord(): ServerRecord {
        bootstrap?.let { return it }
        require()
        val r = Pairing.pair(base!!, firstCode!!, "", "CI 引导设备").record
        bootstrap = r
        return r
    }

    /** 现场生成一枚新的一次性配对码。 */
    fun newPairCode(): String = (CoreClient(bootstrapRecord()).post("/api/devices/pair", json()) as kotlinx.serialization.json.JsonObject).str("code")!!

    /** runner 上为代码工作区测试准备的 git 仓库路径（Core 所在机器上的路径）。 */
    val repo: String? get() = InstrumentationRegistry.getArguments().getString("craneRepo")

    fun origin(): String = ai.crane.core.Origins.validate(base!!)
}
