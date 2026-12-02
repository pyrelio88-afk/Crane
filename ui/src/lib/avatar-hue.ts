import { parseBotAvatarSpec, resolveBotFillHex } from "./bot-appearance.ts";

export interface AvatarFace { seed: string; color?: string | null; shape?: string | null; avatar?: string | null }

/** The body colour a Crane avatar paints with (light palette), or null for photo / seal artwork. */
export function avatarFillHex(face: AvatarFace): string | null {
  if (face.avatar && (face.avatar.startsWith("data:image/") || face.avatar.startsWith("crane-seal:"))) return null;
  const spec = parseBotAvatarSpec(face.avatar ?? null);
  return resolveBotFillHex(face.seed, face.color ?? spec?.color, face.shape ?? spec?.shape, false);
}

function hueOf(hex: string): { h: number; s: number } {
  const n = parseInt(hex.replace("#", "").slice(0, 6), 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d) h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return { h: (h * 60 + 360) % 360, s };
}

/**
 * Two neighbouring faces read as one blob when their body colours sit close on the hue wheel
 * (red next to pink-red), or when both are near-grey. Used to separate overlapping avatar pairs.
 */
export function sameAvatarHue(a: AvatarFace, b: AvatarFace, tolerance = 28): boolean {
  const ha = avatarFillHex(a), hb = avatarFillHex(b);
  if (!ha || !hb) return false;
  const x = hueOf(ha), y = hueOf(hb);
  if (x.s < 0.15 && y.s < 0.15) return true;
  if (x.s < 0.15 || y.s < 0.15) return false;
  const diff = Math.abs(x.h - y.h);
  return Math.min(diff, 360 - diff) <= tolerance;
}
