package ai.crane.android

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.material3.LocalContentColor
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Fill
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

// Immutable after construction. Recycled message rows never parse geometry or cache theme colors.
private val paths = Glyph.entries.associateWith { PathParser().parsePathString(it.data).toPath() }
private val outline = Stroke(width = 1.65f, cap = StrokeCap.Round, join = StrokeJoin.Round)

@Composable
internal fun CraneGlyph(
    glyph: Glyph,
    description: String? = null,
    modifier: Modifier = Modifier,
    side: Int = 16,
    color: Color = LocalContentColor.current,
) {
    val image = modifier.size(side.dp)
    Canvas(if (description == null) image else image.semantics { contentDescription = description }) {
        scale(size.minDimension / 24f, pivot = Offset.Zero) {
            drawPath(paths.getValue(glyph), color, style = if (glyph == Glyph.More) Fill else outline)
        }
    }
}
