package ai.crane.android

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

/** Crane 的 Android 原生客户端（Kotlin + Jetpack Compose），通过 Core 的 HTTP + SSE 接口连接用户自己电脑上的 Crane。 */
class MainActivity : ComponentActivity() {
    private val model: AppModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        UiPrefs.load(this)
        enableEdgeToEdge(statusBarStyle = SystemBarStyle.auto(0x00000000, 0x00000000), navigationBarStyle = SystemBarStyle.auto(0x00000000, 0x00000000))
        if (savedInstanceState == null) model.handleIntentLink(intent?.dataString)
        setContent { CraneRoot(model) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        model.handleIntentLink(intent.dataString)
    }
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
fun CraneRoot(model: AppModel) {
    val dark = UiPrefs.dark ?: isSystemInDarkTheme()
    CraneTheme(dark) {
        Surface(Modifier.fillMaxSize().semantics { testTagsAsResourceId = true }, color = MaterialTheme.colorScheme.background) {
            Box(Modifier.fillMaxSize().safeDrawingPadding()) {
                when (val st = model.storeState) {
                    is StoreState.Loading -> LoadingScreen()
                    is StoreState.Unreadable -> RecoveryScreen(model, st.reason)
                    is StoreState.Ready -> {
                        BackHandler(enabled = model.stack.size > 1) { model.back() }
                        when (val s = model.top) {
                            is Screen.Servers -> ServersScreen(model)
                            is Screen.Pair -> PairScreen(model, s)
                            is Screen.Home -> HomeScreen(model, s)
                            is Screen.Sessions -> SessionsScreen(model, s)
                            is Screen.Chat -> ChatScreen(model, s)
                            is Screen.Video -> VideoStudioScreen(model, s)
                            is Screen.VideoProject -> VideoProjectScreen(model, s)
                            is Screen.Channel -> ChannelScreen(model, s)
                            is Screen.NewChannel -> NewChannelScreen(model)
                            is Screen.Room -> RoomScreen(model, s)
                            is Screen.WebBot -> WebBotScreen(model, s)
                            is Screen.Code -> CodeWorkspaceScreen(model, s)
                            is Screen.NewCliAccount -> NewCliAccountScreen(model)
                        }
                    }
                }
                model.busy?.let { BusyOverlay(it) }
            }
            model.message?.let { msg ->
                LaunchedEffect(msg) { delay(3500); if (model.message == msg) model.message = null }
                Box(Modifier.fillMaxSize().padding(16.dp), contentAlignment = Alignment.BottomCenter) {
                    Surface(color = MaterialTheme.colorScheme.inverseSurface, shape = MaterialTheme.shapes.medium, modifier = Modifier.testTag("toast")) {
                        Text(msg, color = MaterialTheme.colorScheme.inverseOnSurface, modifier = Modifier.padding(12.dp), fontSize = 14.sp)
                    }
                }
            }
            model.pairCheck?.let { PairCheckDialog(model, it.shownCheck, it.mismatch) }
        }
    }
}

@Composable
private fun LoadingScreen() {
    Column(Modifier.fillMaxSize().padding(16.dp)) {
        Text("Crane", fontSize = 22.sp, color = MaterialTheme.colorScheme.onBackground)
    }
}

@Composable
private fun BusyOverlay(text: String) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Surface(shape = MaterialTheme.shapes.medium, tonalElevation = 6.dp, shadowElevation = 6.dp) {
            Column(Modifier.padding(20.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                CircularProgressIndicator()
                Text(text, modifier = Modifier.padding(top = 10.dp))
            }
        }
    }
}

/** 配对后：显示核对码，与电脑上配对码下方的比对；手机算出的与电脑返回的不一致时明说。 */
@Composable
fun PairCheckDialog(model: AppModel, check: String, mismatch: Boolean) {
    if (check.isEmpty()) { model.pairCheck = null; return }
    val body = if (mismatch)
        tr("核对码 $check\n\n手机算出的核对码与电脑返回的不一致。请在电脑「设置 › 设备与局域网接入」里吊销这台手机，再重新配对。", "Check code $check\n\nThe code this phone derived does not match the one the computer sent. Revoke this phone in Settings -> 设备与局域网接入 (Devices & LAN access) on the computer, then pair again.")
    else tr("核对码 $check\n\n应与电脑上配对码下方显示的一致。不一致就在电脑上吊销这台手机。", "Check code $check\n\nIt should match the one under the pairing code on your computer. If it does not, revoke this phone on the computer.")
    AlertDialog(
        onDismissRequest = { model.pairCheck = null },
        title = { Text(if (mismatch) tr("核对码不一致", "Check codes differ") else tr("已配对", "Paired")) },
        text = { Text(body) },
        confirmButton = { TextButton(onClick = { model.pairCheck = null }, modifier = Modifier.testTag("pair_check_ok")) { Text(if (mismatch) tr("知道了", "OK") else tr("一致", "They match")) } },
    )
}

@Suppress("unused")
private fun colorInt(c: androidx.compose.ui.graphics.Color) = c.toArgb()
