package ai.crane.android

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.HttpAuthHandler
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature

/**
 * 网页 Bot 的页面。每个「进程槽」是一个独立进程（:web0…:web3），各自一份 WebView 数据目录；
 * `ProxyController.setProxyOverride` 只作用于本进程的全部 WebView，所以「一种代理配置 = 一个进程槽」，
 * 不同代理的 Bot 互不影响，也不需要本机中转代理。代理设置失败或系统 WebView 不支持时不加载页面（fail-closed）。
 */
open class BotWebActivity : ComponentActivity() {
    private lateinit var status: TextView
    private lateinit var web: WebView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val slot = intent.getIntExtra(EXTRA_SLOT, 0)
        // 同一应用多个进程用 WebView，必须各用各的数据目录；必须在本进程第一次用 WebView 之前设
        try { WebView.setDataDirectorySuffix("web$slot") } catch (_: IllegalStateException) {}
        val url = intent.getStringExtra(EXTRA_URL) ?: "about:blank"
        val rule = intent.getStringExtra(EXTRA_PROXY)
        val user = intent.getStringExtra(EXTRA_USER)
        val pass = intent.getStringExtra(EXTRA_PASS)
        title = intent.getStringExtra(EXTRA_TITLE) ?: "Crane"

        status = TextView(this).apply { setTextColor(Color.DKGRAY); textSize = 12f; contentDescription = "bot_status"; text = "slot=$slot starting" }
        web = WebView(this)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.webViewClient = object : WebViewClient() {
            override fun onReceivedHttpAuthRequest(view: WebView, handler: HttpAuthHandler, host: String, realm: String) {
                // 代理的 407 也走这里（host 是代理主机）；只把这一槽自己的凭据交给它
                if (user != null && pass != null) handler.proceed(user, pass) else handler.cancel()
            }
            override fun onPageFinished(view: WebView, url: String) {
                view.evaluateJavascript("document.body ? document.body.innerText : ''") { v -> status.text = "slot=$slot loaded:" + v.trim('"').replace("\\n", " ") }
            }
        }
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            addView(status, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
            addView(web, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        }
        setContentView(root)

        if (rule == null) {
            // 不需要代理的槽：明确清掉可能残留的代理设置后再加载
            if (WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
                ProxyController.getInstance().clearProxyOverride(mainExecutor) { status.text = "slot=$slot direct"; web.loadUrl(url) }
            } else web.loadUrl(url)
            return
        }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
            status.text = "slot=$slot PROXY_OVERRIDE unsupported; not loading"
            return
        }
        try {
            // 不加 direct 兜底：代理不通就失败，绝不绕过代理
            val config = ProxyConfig.Builder().addProxyRule(rule).build()
            ProxyController.getInstance().setProxyOverride(config, mainExecutor) {
                status.text = "slot=$slot proxy set"
                web.loadUrl(url)
            }
        } catch (e: Exception) {
            status.text = "slot=$slot proxy failed: ${e.javaClass.simpleName}; not loading"
        }
    }

    override fun onDestroy() { web.destroy(); super.onDestroy() }

    companion object {
        const val EXTRA_SLOT = "slot"; const val EXTRA_URL = "url"; const val EXTRA_PROXY = "proxy"
        const val EXTRA_USER = "user"; const val EXTRA_PASS = "pass"; const val EXTRA_TITLE = "title"
        const val SLOTS = 4

        fun activityClass(slot: Int): Class<out BotWebActivity> = when (slot) {
            0 -> BotWebSlot0::class.java
            1 -> BotWebSlot1::class.java
            2 -> BotWebSlot2::class.java
            else -> BotWebSlot3::class.java
        }

        fun intent(context: Context, slot: Int, url: String, proxyRule: String?, user: String?, pass: String?, title: String?): Intent =
            Intent(context, activityClass(slot)).apply {
                putExtra(EXTRA_SLOT, slot); putExtra(EXTRA_URL, url); putExtra(EXTRA_TITLE, title)
                if (proxyRule != null) putExtra(EXTRA_PROXY, proxyRule)
                if (user != null) putExtra(EXTRA_USER, user)
                if (pass != null) putExtra(EXTRA_PASS, pass)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_MULTIPLE_TASK)
            }
    }
}

class BotWebSlot0 : BotWebActivity()
class BotWebSlot1 : BotWebActivity()
class BotWebSlot2 : BotWebActivity()
class BotWebSlot3 : BotWebActivity()
