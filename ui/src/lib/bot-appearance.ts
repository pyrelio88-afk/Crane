/**
 * Bot 外观的唯一数据来源（R1-12）：形状表、别名、颜色表、表情/配饰标签、旧头像前缀解析与 fnv1a 种子散列。
 * 形状表与 fnv1a 原在 components/botFaceMark.ts（Canvas 头像），逐字迁入，计算结果不变。
 */

/** The 13 recorded face silhouettes (Grok Bot「创建新 Bot」picker: 5+5+3). */
export const BOT_FACE_SHAPES = [
  "blob",
  "pebble",
  "square",
  "sparkle",
  "clover",
  "heart",
  "flower",
  "drop",
  "capsule",
  "triangle",
  "house",
  "star",
  "hexagon",
] as const;

export type BotFaceShape = (typeof BOT_FACE_SHAPES)[number];

const BOT_FACE_LABELS: Record<BotFaceShape, string> = {
  blob: "圆形",
  pebble: "鹅卵",
  square: "方块",
  sparkle: "四角星",
  clover: "四叶",
  heart: "心形",
  flower: "花朵",
  drop: "水滴",
  capsule: "胶囊",
  triangle: "三角",
  house: "房子",
  star: "星星",
  hexagon: "六边",
};

/**
 * Legacy / BotArk / R16 ids that are not on the recorded 13-shape grid.
 * Mapped onto the closest recorded silhouette so saved appearances still resolve.
 */
const SHAPE_ALIASES: Record<string, BotFaceShape> = {
  circle: "blob",
  ball: "blob",
  pumpkin: "blob",
  companion: "blob",
  feather: "blob",
  tea: "blob",
  cloud: "pebble",
  bean: "pebble",
  designer: "clover",
  ink: "clover",
  diamond: "square",
  squircle: "square",
  plus: "sparkle",
  pentagram: "sparkle",
  flower4: "clover",
  programmer: "capsule",
  brush: "capsule",
  bone: "capsule",
  eye: "capsule",
  tablet: "capsule",
  pill: "capsule",
  teardrop: "drop",
  droplet: "drop",
  director: "star",
  burst: "star",
  guard: "hexagon",
  shield: "hexagon",
  seal: "hexagon",
  scholar: "house",
  scroll: "house",
  pentagon: "house",
  gem: "square",
  diamondcube: "square",
  octagon: "hexagon",
  hourglass: "drop",
  crescent: "pebble",
};

function isBotFaceShape(value: string | null | undefined): value is BotFaceShape {
  return !!value && (BOT_FACE_SHAPES as readonly string[]).includes(value);
}

export function fnv1a(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * The one parser for stored avatar specs: `crane:<shape>:<color>` and the legacy
 * `hebao:` / `botark:` prefixes (old data must stay readable). Returns the raw parts
 * (not yet resolved), or null when the value is not a spec (photo data URI, seal, empty).
 */
const AVATAR_SPEC_PREFIX = /^(crane|hebao|botark):/;
function splitBotAvatarSpec(avatar?: string | null): { shape?: string; color?: string } | null {
  if (!avatar || !AVATAR_SPEC_PREFIX.test(avatar)) return null;
  const [, shape, color] = avatar.split(":");
  return { shape, color };
}

function resolveBotFaceShape(
  seed: string,
  shape?: string | null,
  hints?: { name?: string | null; presetId?: string | null; avatar?: string | null },
): BotFaceShape {
  const direct = shape?.trim();
  if (direct && isBotFaceShape(direct)) return direct;
  if (direct && SHAPE_ALIASES[direct]) return SHAPE_ALIASES[direct];

  const raw = splitBotAvatarSpec(hints?.avatar?.trim())?.shape;
  if (raw && isBotFaceShape(raw)) return raw;
  if (raw && SHAPE_ALIASES[raw]) return SHAPE_ALIASES[raw];

  const hint = `${hints?.presetId ?? ""} ${hints?.name ?? ""}`.toLowerCase();
  if (/house|家|屋/.test(hint)) return "house";
  if (/heart|心/.test(hint)) return "heart";
  if (/star|星/.test(hint)) return "star";
  if (/cloud|云/.test(hint)) return "pebble";
  if (/flower|花/.test(hint)) return "flower";

  return BOT_FACE_SHAPES[fnv1a(`${seed || "crane-bot"}:shape`) % BOT_FACE_SHAPES.length];
}


const ORIGINAL_SHAPE_LABELS = {
  // 云栖台 (2026-12-03): the 「鹤」 shape, modelled on the app icon, first in the picker and a new Bot's default.
  crane: "鹤",
  "tide-pod": "潮芽", sprout: "卷芽", "rounded-diamond": "圆菱", sail: "小帆", mitten: "手套",
} as const;
export type BotShapeId = BotFaceShape | keyof typeof ORIGINAL_SHAPE_LABELS;
export const AVATAR_SHAPE_LABELS: Record<BotShapeId, string> = { ...BOT_FACE_LABELS, ...ORIGINAL_SHAPE_LABELS };
const ORIGINAL_SHAPES = Object.keys(ORIGINAL_SHAPE_LABELS) as Array<keyof typeof ORIGINAL_SHAPE_LABELS>;
export const AVATAR_SHAPES = [...ORIGINAL_SHAPES, ...BOT_FACE_SHAPES];

export const BOT_COLORS = [
  { id: "black", label: "黑", light: "#000000", dark: "#FFFFFF" },
  // 云栖台 (2026-12-03): 白 for the white felt crane of the app icon; added after 黑 (stored ids unchanged).
  { id: "white", label: "白", light: "#f3f1ec", dark: "#f3f1ec" },
  { id: "brown", label: "棕", light: "#bd9680", dark: "#d0aa94" },
  { id: "red", label: "红", light: "#d98b91", dark: "#e8a1a7" },
  { id: "orange", label: "橙", light: "#e5a175", dark: "#efb58e" },
  { id: "yellow", label: "琥珀", light: "#dcb76f", dark: "#edcb86" },
  { id: "green", label: "绿", light: "#9ab785", dark: "#b1cc9b" },
  { id: "cyan", label: "青", light: "#80b9ae", dark: "#9bcec2" },
  { id: "blue", label: "蓝", light: "#88b2d4", dark: "#a1c7e4" },
  { id: "violet", label: "紫", light: "#ad9ccc", dark: "#c4b3e0" },
  { id: "magenta", label: "粉", light: "#d19bb9", dark: "#e3b1cc" },
  { id: "gray", label: "灰", light: "#9c9ea7", dark: "#b8bac3" },
] as const satisfies ReadonlyArray<{ id: string; label: string; light: string; dark: string }>;

export type BotColorId = (typeof BOT_COLORS)[number]["id"];
export const AVATAR_EXPRESSIONS = { calm: "平静", curious: "好奇", cheery: "开心", sleepy: "困倦", surprised: "惊喜", wink: "眨眼" } as const;
export const AVATAR_ACCESSORIES = {
  crown: "丹顶", crest: "冠羽", "crane-wing-left": "左单翼", "crane-wing": "右单翼", "crane-wings": "双翼",
  tail: "尾羽", feather: "鹤羽", cap: "折帽", glasses: "眼镜", bow: "蝴蝶结",
} as const;
export type AvatarExpression = keyof typeof AVATAR_EXPRESSIONS;
export type AvatarAccessory = keyof typeof AVATAR_ACCESSORIES;
export function isCraneWingAccessory(accessory: AvatarAccessory): boolean {
  return accessory === "crane-wing" || accessory === "crane-wing-left" || accessory === "crane-wings";
}
/**
 * Wing rule: "crane-wings" = both sides; "crane-wing" = right only (legacy id kept for stored data, labelled 右单翼
 * so the picker reads 左单翼 / 右单翼 / 双翼; the ids cannot be renamed — data compat allows only new optional fields);
 * "crane-wing-left" = left only. Picking left + right normalises to "crane-wings";
 * picking "crane-wings" replaces any single wing.
 */
export function toggleAvatarAccessory(current: readonly AvatarAccessory[], option: AvatarAccessory): AvatarAccessory[] {
  if (current.includes(option)) {
    if (option === "crane-wings") return current.filter((item) => item !== option);
    return current.filter((item) => item !== option);
  }
  if (!isCraneWingAccessory(option)) return [...current, option];
  const others = current.filter((item) => !isCraneWingAccessory(item));
  const hasSingle = current.find((item) => item === "crane-wing" || item === "crane-wing-left");
  if (option !== "crane-wings" && hasSingle && hasSingle !== option) return [...others, "crane-wings"];
  return [...others, option];
}
export function wingSides(list: readonly AvatarAccessory[]): { left: boolean; right: boolean } {
  const both = list.includes("crane-wings");
  return { left: both || list.includes("crane-wing-left"), right: both || list.includes("crane-wing") };
}
export type AvatarStyle = {
  avatarExpression?: AvatarExpression;
  avatarAccessory?: AvatarAccessory;
  avatarAccessories?: AvatarAccessory[];
};

const DEFAULT_COLOR_POOL: BotColorId[] = ["orange", "yellow", "green", "cyan", "blue", "violet", "magenta", "red"];
const COLOR_ALIASES: Record<string, BotColorId> = {
  purple: "violet", pink: "magenta", teal: "cyan", amber: "yellow", gold: "yellow", grey: "gray",
};

export function resolveBotShape(
  seed: string,
  shape?: string | null,
  hints?: { name?: string | null; presetId?: string | null; avatar?: string | null },
): BotShapeId {
  const direct = shape?.trim();
  if (direct === "diamond") return "rounded-diamond";
  if (direct === "crane-head" || direct === "crane-neck" || direct === "folded-wing") return "tide-pod";
  if (direct && Object.hasOwn(ORIGINAL_SHAPE_LABELS, direct)) return direct as keyof typeof ORIGINAL_SHAPE_LABELS;
  return resolveBotFaceShape(seed, shape, hints);
}

/** `#rgb` / `#rrggbb` (any case) → lowercase `#rrggbb`, else null. */
export function normalizeBotHex(color?: string | null): string | null {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec((color ?? "").trim());
  if (!m) return null;
  const h = m[1].length === 3 ? [...m[1]].map((c) => c + c).join("") : m[1];
  return `#${h.toLowerCase()}`;
}

export function nearestBotColorId(hex: string): BotColorId {
  const n = Number.parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  let best: BotColorId = "orange";
  let bestDistance = Infinity;
  for (const color of BOT_COLORS) {
    const next = Number.parseInt(color.light.slice(1), 16);
    const nextR = (next >> 16) & 255;
    const deltaR = r - nextR;
    const deltaG = g - ((next >> 8) & 255);
    const deltaB = b - (next & 255);
    const redMean = (r + nextR) / 2;
    const distance = (2 + redMean / 256) * deltaR ** 2 + 4 * deltaG ** 2 + (2 + (255 - redMean) / 256) * deltaB ** 2;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = color.id;
    }
  }
  return best;
}

export function resolveBotColor(seed: string, color?: string | null, shape?: string | null): BotColorId {
  const paletteColor = BOT_COLORS.find((entry) => entry.id === color);
  if (paletteColor) return paletteColor.id;
  if (color && Object.hasOwn(COLOR_ALIASES, color)) return COLOR_ALIASES[color];
  const hex = normalizeBotHex(color);
  if (hex) return nearestBotColorId(hex);
  if (shape === "pumpkin") return "orange";
  return DEFAULT_COLOR_POOL[fnv1a(`${seed || "crane-bot"}:color`) % DEFAULT_COLOR_POOL.length];
}

export function getBotColorHex(colorId: string, isDark: boolean): string {
  // Unknown ids fall back to 琥珀 by id (it was BOT_COLORS[4] before 白 was inserted).
  const found = BOT_COLORS.find((color) => color.id === colorId) ?? BOT_COLORS.find((color) => color.id === "yellow")!;
  return isDark ? found.dark : found.light;
}

export function resolveBotFillHex(seed: string, color: string | null | undefined, shape: string | null | undefined, isDark: boolean): string {
  return normalizeBotHex(color) ?? getBotColorHex(resolveBotColor(seed, color, shape), isDark);
}

export function encodeBotAvatarSpec(shape: BotShapeId, color: BotColorId): string {
  return `crane:${shape}:${color}`;
}

export function parseBotAvatarSpec(avatar?: string | null): { shape: BotShapeId; color: BotColorId } | null {
  const spec = splitBotAvatarSpec(avatar);
  if (!spec) return null;
  const { shape, color } = spec;
  return { shape: resolveBotShape("crane", shape, { avatar }), color: resolveBotColor("crane", color, shape) };
}

/**
 * A new Bot starts as the white 「鹤」 (云栖台, 2026-12-03: the user's app-icon crane is the recommended look);
 * the seed is kept in the signature for callers, every other look is one click away in the appearance picker.
 */
export function newBotAppearance(_seed: string): { shape: BotShapeId; color: BotColorId } {
  return { shape: "crane", color: "white" };
}
