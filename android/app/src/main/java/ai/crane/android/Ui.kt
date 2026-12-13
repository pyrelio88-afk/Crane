package ai.crane.android

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale

/** 界面语言与深浅色；只在用户切换时写入单独的 `crane_ui` 偏好文件（与安全存储无关）。 */
object UiPrefs {
    var zh by mutableStateOf(Locale.getDefault().language.lowercase(Locale.ROOT).startsWith("zh"))
    var dark by mutableStateOf<Boolean?>(null)

    fun load(context: Context) {
        val p = context.getSharedPreferences("crane_ui", Context.MODE_PRIVATE)
        if (p.contains("zh")) zh = p.getBoolean("zh", zh)
        if (p.contains("dark")) dark = p.getBoolean("dark", false)
    }

    fun save(context: Context) {
        val e = context.getSharedPreferences("crane_ui", Context.MODE_PRIVATE).edit().putBoolean("zh", zh)
        dark?.let { e.putBoolean("dark", it) }
        e.apply()
    }
}

/** 中英双语：所有界面文字走这里。 */
fun tr(zh: String, en: String): String = if (UiPrefs.zh) zh else en

object CraneColors {
    val Accent = Color(0xFFD9381E)
    val AccentDark = Color(0xFFE5553B)
    val Ok = Color(0xFF2F7D4F)
}

@Composable
fun CraneTheme(dark: Boolean, content: @Composable () -> Unit) {
    val scheme = if (dark) darkColorScheme(
        primary = CraneColors.AccentDark, onPrimary = Color.White,
        background = Color(0xFF1C1C1C), surface = Color(0xFF1C1C1C), surfaceVariant = Color(0xFF262626),
        onBackground = Color(0xFFECECEC), onSurface = Color(0xFFECECEC), onSurfaceVariant = Color(0xFF9A9A9A),
        outline = Color(0xFF3A3A3A), outlineVariant = Color(0xFF2E2E2E), error = Color(0xFFFF6B5B),
    ) else lightColorScheme(
        primary = CraneColors.Accent, onPrimary = Color.White,
        background = Color.White, surface = Color.White, surfaceVariant = Color(0xFFF3F3F3),
        onBackground = Color(0xFF1A1A1A), onSurface = Color(0xFF1A1A1A), onSurfaceVariant = Color(0xFF6E6E6E),
        outline = Color(0xFFD5D5D5), outlineVariant = Color(0xFFE7E7E7), error = Color(0xFFB3261E),
    )
    MaterialTheme(colorScheme = scheme, content = content)
}

@Composable
fun Muted(text: String, modifier: Modifier = Modifier, size: Int = 13) =
    Text(text, modifier = modifier, color = MaterialTheme.colorScheme.onSurfaceVariant, fontSize = size.sp)

@Composable
fun SectionTitle(text: String) =
    Text(text, modifier = Modifier.padding(top = 14.dp, bottom = 6.dp), fontWeight = FontWeight.SemiBold, fontSize = 13.sp, color = MaterialTheme.colorScheme.onSurfaceVariant)

/** 列表卡片：标题 + 说明 + 右侧小字，整张可点。 */
@Composable
fun ListCard(title: String, detail: String?, modifier: Modifier = Modifier, trailing: String? = null, tag: String? = null, disclosure: Boolean = false, actionSpace: Boolean = false, onClick: () -> Unit) {
    val m = modifier.fillMaxWidth().padding(vertical = 4.dp)
        .border(1.dp, MaterialTheme.colorScheme.outlineVariant, RoundedCornerShape(10.dp))
        .clickable(onClick = onClick)
        .padding(horizontal = 14.dp, vertical = 12.dp)
    Row(if (tag != null) m.testTag(tag) else m, verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(title, fontWeight = FontWeight.SemiBold, fontSize = 16.sp)
            if (!detail.isNullOrEmpty()) Muted(detail, Modifier.padding(top = 2.dp))
        }
        if (disclosure) CraneGlyph(Glyph.Next, modifier = Modifier.padding(start = 8.dp), color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (actionSpace) Spacer(Modifier.width(48.dp))
        if (trailing != null) Text(trailing, color = MaterialTheme.colorScheme.primary, fontSize = 13.sp, modifier = Modifier.padding(start = 8.dp))
    }
}

@Composable
fun Chip(label: String, selected: Boolean, modifier: Modifier = Modifier, removable: Boolean = false, onClick: () -> Unit) {
    val c = MaterialTheme.colorScheme
    Row(
        modifier
            .background(if (selected) c.primary else c.surfaceVariant, RoundedCornerShape(16.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, color = if (selected) c.onPrimary else c.onSurface, fontSize = 13.sp)
        if (removable) CraneGlyph(Glyph.Close, tr("移除附件", "Remove attachment"), Modifier.padding(start = 4.dp), side = 14)
    }
}

@Composable
fun SmallButton(label: String, modifier: Modifier = Modifier, enabled: Boolean = true, onClick: () -> Unit) =
    OutlinedButton(onClick = onClick, enabled = enabled, modifier = modifier, contentPadding = ButtonDefaults.TextButtonContentPadding) { Text(label, fontSize = 13.sp) }

@Composable
fun Gap(h: Int = 8) = Spacer(Modifier.height(h.dp))

@Composable
fun RowGap(content: @Composable () -> Unit) = Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) { content() }
