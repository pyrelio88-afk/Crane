// Images sent to models. A user message can carry images that live in the role's workspace (uploads/…).
// Only the newest few are read and sent, and only to a slot whose model can see: `vision` on the account wins,
// otherwise a guess from the model name. A slot that cannot see gets a short text note in place of each image,
// so the model knows there is a picture and can say so, instead of the request failing.
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import type { AccountConfig, Message, ModelRequest } from "./types.ts";

/** Image types a model API takes (no SVG: it is code, not pixels). */
export const VISION_MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
/** At most this many images per message, and this many bytes per image. */
export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 3_750_000;
/** Only the images of the newest messages are read; older ones become a text note. */
export const RECENT_IMAGES = 4;

// Model families known to accept images. Deliberately conservative: an unknown model is treated as text-only,
// and the user can turn `vision` on for it in the pool.
const SEES = /(gpt-4o|gpt-4\.1|gpt-4-turbo|gpt-4-vision|gpt-5|chatgpt-4o|\bo[134](-|$)|claude-(3|sonnet|opus|haiku)|claude-[a-z]*-?4|gemini|gemma-3|qwen[\w.-]*-?vl|qvq|qwen3?-omni|qwen-?max-?latest|glm-4(\.\d)?v|glm-4\.5v|glm-5v|-vision|vision-|llava|pixtral|mistral-(small|medium)-(2|3)|grok-(2-vision|4)|kimi-(vl|k2\.5|latest)|moonshot-v1-\d+k-vision|minicpm-v|internvl|doubao[\w.-]*vision|doubao-seed|step-1v|yi-vision|llama-?3\.2-?\d+b-?vision|llama-?4)/i;
const BLIND = /(embedding|whisper|tts|-audio|deepseek-(chat|reasoner|coder|v\d)|codestral|o1-mini|o3-mini|gpt-3\.5)/i;

/** Can this account's model take images? The account's own `vision` flag wins over the name guess. */
export function visionCapable(cfg: Pick<AccountConfig, "vision"> | undefined, model: string | undefined): boolean {
  const m = String(model || "");
  if (cfg && typeof cfg.vision === "boolean") return cfg.vision;
  if (cfg && cfg.vision && typeof cfg.vision === "object" && typeof cfg.vision[m] === "boolean") return cfg.vision[m];
  return visionGuess(m);
}
/** The name guess alone (what 「自动」 means in the pool). */
export function visionGuess(model: string | undefined): boolean {
  const m = String(model || "");
  return !!m && SEES.test(m) && !BLIND.test(m);
}

/** A pool PATCH of per-model 看图 flags: { model: true | false | null }; null clears back to the guess. */
export function mergeVisionFlags(cur: Record<string, boolean> | undefined, patch: unknown): Record<string, boolean> | null {
  if (patch === null) return {};
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null;
  const out: Record<string, boolean> = { ...(cur ?? {}) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (!k || k.length > 200) return null;
    if (v === null) delete out[k]; else if (typeof v === "boolean") out[k] = v; else return null;
  }
  return Object.keys(out).length > 300 ? null : out;
}

/** Normalise the image paths a client sent: workspace-relative, a known image type, no "..", at most MAX_IMAGES. */
export function cleanImagePaths(input: unknown): string[] | null {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input) || input.length > MAX_IMAGES) return null;
  const out: string[] = [];
  for (const raw of input) {
    if (typeof raw !== "string") return null;
    const p = raw.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    if (!p || p.startsWith("/") || /^[a-z]:/i.test(p) || /(^|\/)\.\.(\/|$)/.test(p) || p.length > 300) return null;
    if (!VISION_MIME[extname(p).toLowerCase()]) return null;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/** The note a model reads where an image is not sent. */
export function imageNote(path: string, why: "blind" | "old" | "missing"): string {
  if (why === "blind") return `[附图 ${path}：当前模型不能看图，图片没有随消息发送。可请用户换一个能看图的模型。]`;
  if (why === "old") return `[附图 ${path}：较早的图片，未再次发送；需要时请用户重新附上。]`;
  return `[附图 ${path}：文件已不在工作区。]`;
}

const withNotes = (m: Message, paths: string[], why: "blind" | "old" | "missing"): Message => ({
  ...m, images: undefined, content: [m.content, ...paths.map((p) => imageNote(p, why))].filter(Boolean).join("\n"),
});

/**
 * Read the images of the newest messages from the workspace (base64); older or missing ones become notes.
 * Messages without images are returned as they are (same objects).
 */
export function attachImages(messages: Message[], workspace: string): Message[] {
  let budget = RECENT_IMAGES;
  const root = resolve(workspace);
  const out = messages.slice();
  for (let i = out.length - 1; i >= 0; i--) {
    const m = out[i];
    if (!m.images?.length) continue;
    const keep: NonNullable<Message["images"]> = [], old: string[] = [], missing: string[] = [];
    for (const img of m.images) {
      if (img.data) { keep.push(img); budget--; continue; }
      const full = resolve(root, img.path);
      if (!(full === root || full.startsWith(root + sep)) || !existsSync(full)) { missing.push(img.path); continue; }
      if (budget <= 0) { old.push(img.path); continue; }
      try {
        if (statSync(full).size > MAX_IMAGE_BYTES) { missing.push(img.path); continue; }
        keep.push({ path: img.path, mime: img.mime || VISION_MIME[extname(full).toLowerCase()] || "image/png", data: readFileSync(full).toString("base64") });
        budget--;
      } catch { missing.push(img.path); }
    }
    let next: Message = { ...m, images: keep.length ? keep : undefined };
    if (old.length) next = { ...withNotes(next, old, "old"), images: next.images };
    if (missing.length) next = { ...withNotes(next, missing, "missing"), images: next.images };
    out[i] = next;
  }
  return out;
}

/** The request one slot gets: unchanged when its model can see (or there are no images), else images → notes. */
export function requestForSlot<R extends Pick<ModelRequest, "messages">>(req: R, capable: boolean): R {
  if (capable || !req.messages.some((m) => m.images?.length)) return req;
  return { ...req, messages: req.messages.map((m) => (m.images?.length ? withNotes(m, m.images.map((x) => x.path), "blind") : m)) };
}

/** A safe file name for an upload: letters, digits, CJK, dot, dash, underscore; keeps the extension. */
export function uploadName(name: string, now = new Date()): string | null {
  const ext = extname(String(name || "")).toLowerCase();
  if (!VISION_MIME[ext]) return null;
  const base = String(name).slice(0, -ext.length).replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[-.]+|[-.]+$/g, "").slice(0, 40) || "image";
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `uploads/${stamp}-${base}${ext}`;
}
