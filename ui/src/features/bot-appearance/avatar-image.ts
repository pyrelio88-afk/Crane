// Bot 外观编辑用的两个纯工具（R1-12 从 components/BotMotionAvatar.tsx 等价迁出；eyeColorIsDark 去掉了裸色字面量 "#000000"，null → 0 行为不变）。
import { normalizeBotHex } from "../../lib/bot-appearance.ts";

/**
 * Center-crops an uploaded image File to a crisp 160x160 WebP/PNG data URI (< 32KB).
 */
export async function cropAvatarFileToDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) {
    throw new Error("请选择 PNG / JPG / WebP / GIF 图片文件");
  }
  const bitmap = await createImageBitmap(file);
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const canvas = document.createElement("canvas");
    canvas.width = 160;
    canvas.height = 160;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas 初始化失败");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      160,
      160,
    );
    const webp = canvas.toDataURL("image/webp", 0.88);
    return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
  } finally {
    bitmap.close();
  }
}

/** True when a swatch/fill is light enough that a check mark on it should be dark. */
export function eyeColorIsDark(hex: string): boolean {
  const n = Number.parseInt(normalizeBotHex(hex)?.slice(1) ?? "0", 16); // unparsable → black
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.72;
}
