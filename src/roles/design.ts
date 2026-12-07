/**
 * 设计师角色的客观门禁（纯函数）。参照 nexu-io/open-design：每次产出都受 DESIGN.md / tokens.css 约束；
 * 检查硬编码颜色和尺寸、WCAG 对比度。
 */

/** CSS 里不在 tokens 文件中的硬编码颜色（#hex、rgb()、hsl()）和裸 px 尺寸，逐行列出。0 / 1px 发丝线允许。 */
export function tokenLint(css: string, file = "style.css"): string[] {
  const out: string[] = [];
  String(css ?? "").split("\n").forEach((ln, i) => {
    const code = ln.replace(/\/\*.*?\*\//g, "").replace(/--[\w-]+\s*:[^;}]*;?/g, "");   // token definitions themselves are allowed
    if (/#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(/i.test(code)) out.push(`${file}:${i + 1} 硬编码颜色：${code.trim()}`);
    else if (/(?<![\w-])(?!0px|1px)\d+(\.\d+)?px\b/.test(code)) out.push(`${file}:${i + 1} 硬编码尺寸：${code.trim()}`);
  });
  return out;
}

/** WCAG 2.x 对比度（相对亮度公式）。正文需 ≥4.5，大字 / 图形需 ≥3。 */
export function contrastRatio(fg: string, bg: string): number {
  const lum = (hex: string) => {
    let h = hex.replace("#", ""); if (h.length === 3) h = [...h].map((c) => c + c).join("");
    const [r, g, b] = [0, 2, 4].map((i) => { const c = parseInt(h.slice(i, i + 2), 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
  return Math.round(((a + 0.05) / (b + 0.05)) * 100) / 100;
}
export function contrastOk(fg: string, bg: string, large = false): boolean { return contrastRatio(fg, bg) >= (large ? 3 : 4.5); }
