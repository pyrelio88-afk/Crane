import { createCipheriv, createDecipheriv, randomBytes, scryptSync, type CipherGCMTypes } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import type { Crane } from "./engine.ts";
import type { BotArkDiscoveryResult } from "./botark-migrator.ts";
import { isBotArchiveTime, isBotAvatarAccessory, isBotAvatarAccessoryList, isBotAvatarExpression, PLATFORM_BOT_PRESETS } from "./bots.ts";

const format = "crane-bot-workspace";
const algorithm: CipherGCMTypes = "aes-256-gcm";
const associated = Buffer.from(`${format}:1`);
const invalid = (message: string) => Object.assign(new Error(message), { status: 400 });
const MAX_JSON = 32_000_000;
const MAX_CIPHER = 3_500_000;

function key(passphrase: unknown, salt: Buffer) {
  if (typeof passphrase !== "string" || passphrase.length < 8 || passphrase.length > 256) throw invalid("use a passphrase of 8 to 256 characters");
  return scryptSync(passphrase, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}

function bytes(value: unknown, expected: number) {
  if (typeof value !== "string") throw invalid("invalid bundle");
  const buffer = Buffer.from(value, "base64");
  if (buffer.length !== expected) throw invalid("invalid bundle");
  return buffer;
}

export function exportBotWorkspace(crane: Crane, passphrase: unknown) {
  const bots = crane.bots.list().filter((bot) => bot.kind !== "persona").map((bot) => ({
    id: bot.id, name: bot.name, platformId: bot.presetId ?? "crane", presetId: bot.presetId ?? "", description: bot.description,
    group: bot.group, pinned: bot.pinned, avatarShape: bot.avatarShape, avatarColor: bot.avatarColor,
    avatarExpression: bot.avatarExpression, avatarAccessory: bot.avatarAccessory, avatarAccessories: bot.avatarAccessories,
    archivedAt: bot.archivedAt,
    accountIds: [],
    messages: crane.bots.getMessages(bot.id).flatMap((message) => message.type === "error" ? [] : [{
      id: String(message.id), role: message.type, text: message.text, createdAt: message.ts,
      ...(message.origin === "botark" ? { origin: message.origin } : {}),
    }]),
  }));
  const rooms = crane.rooms.list().map((room) => ({
    id: room.id, title: room.title, mode: room.mode, maxReplies: room.maxReplies, botIds: room.members,
    messages: crane.rooms.entries(room.id).map((entry) => ({ id: String(entry.id), from: entry.from, text: entry.text, ts: entry.ts })),
    ...(room.seal ? { seal: { ...room.seal, entryId: String(room.seal.entryId) } } : {}),
  }));
  const plaintext = Buffer.from(JSON.stringify({ bots, rooms }));
  if (plaintext.length > MAX_JSON) throw invalid("workspace is too large for one offline bundle");
  const salt = randomBytes(16), iv = randomBytes(12);
  const cipher = createCipheriv(algorithm, key(passphrase, salt), iv);
  cipher.setAAD(associated);
  const ciphertext = Buffer.concat([cipher.update(gzipSync(plaintext)), cipher.final()]);
  if (ciphertext.length > MAX_CIPHER) throw invalid("workspace is too large for one offline bundle");
  return { format, version: 1, salt: salt.toString("base64"), iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"), data: ciphertext.toString("base64") };
}

export function openBotWorkspace(value: unknown, passphrase: unknown): BotArkDiscoveryResult {
  if (!value || typeof value !== "object") throw invalid("invalid bundle");
  const bundle = value as Record<string, unknown>;
  const data = bundle.data;
  if (bundle.format !== format || bundle.version !== 1 || typeof data !== "string" || data.length > 4_700_000) throw invalid("invalid bundle");
  const cipher = createDecipheriv(algorithm, key(passphrase, bytes(bundle.salt, 16)), bytes(bundle.iv, 12));
  cipher.setAAD(associated);
  cipher.setAuthTag(bytes(bundle.tag, 16));
  try {
    const snapshot = JSON.parse(gunzipSync(Buffer.concat([cipher.update(Buffer.from(data, "base64")), cipher.final()]), { maxOutputLength: MAX_JSON }).toString("utf8"));
    if (!Array.isArray(snapshot.bots) || !Array.isArray(snapshot.rooms)) throw new Error("invalid snapshot");
    const presets = new Set(PLATFORM_BOT_PRESETS.map((preset) => preset.presetId));
    function string(value: unknown, limit = 160) {
      if (typeof value !== "string" || !value.trim() || value.length > limit) throw new Error("invalid string");
      return value;
    }
    const bots: BotArkDiscoveryResult["bots"] = snapshot.bots.map((bot: any) => ({
      id: string(bot.id), name: string(bot.name, 240), platformId: string(bot.platformId),
      presetId: presets.has(bot.presetId) ? bot.presetId : "", accountIds: [],
      ...(typeof bot.description === "string" ? { description: bot.description.slice(0, 2000) } : {}),
      ...(typeof bot.group === "string" ? { group: bot.group.slice(0, 64) } : {}),
      ...(typeof bot.avatarShape === "string" ? { avatarShape: bot.avatarShape.slice(0, 40) } : {}),
      ...(typeof bot.avatarColor === "string" ? { avatarColor: bot.avatarColor.slice(0, 40) } : {}),
      ...(isBotAvatarExpression(bot.avatarExpression) ? { avatarExpression: bot.avatarExpression } : {}),
      ...(isBotAvatarAccessory(bot.avatarAccessory) ? { avatarAccessory: bot.avatarAccessory } : {}),
      ...(isBotAvatarAccessoryList(bot.avatarAccessories) ? { avatarAccessories: bot.avatarAccessories } : {}),
      ...(isBotArchiveTime(bot.archivedAt) ? { archivedAt: bot.archivedAt } : {}),
      pinned: bot.pinned === true,
      messages: (Array.isArray(bot.messages) ? bot.messages : []).map((message: any) => {
        if (message.role !== "user" && message.role !== "assistant") throw new Error("invalid message");
        return { id: string(message.id), role: message.role, text: typeof message.text === "string" ? message.text : "", createdAt: Number(message.createdAt) || 0,
          ...(message.origin === "botark" ? { origin: "botark" as const } : {}) };
      }),
    }));
    const rooms: BotArkDiscoveryResult["rooms"] = snapshot.rooms.map((room: any) => ({
      id: string(room.id), title: string(room.title), mode: room.mode === "manual" ? "manual" : "auto",
      maxReplies: Number.isInteger(room.maxReplies) ? room.maxReplies : undefined,
      botIds: (Array.isArray(room.botIds) ? room.botIds : []).map((id: unknown) => string(id)),
      messages: (Array.isArray(room.messages) ? room.messages : []).map((message: any) => ({
        id: string(message.id), from: string(message.from), text: typeof message.text === "string" ? message.text : "", ts: Number(message.ts) || 0,
      })),
      ...(room.seal ? { seal: {
        entryId: string(room.seal.entryId), from: string(room.seal.from),
        title: string(room.seal.title, 1_000), content: string(room.seal.content, MAX_JSON), sealedAt: Number(room.seal.sealedAt) || 0,
      } } : {}),
    }));
    return { bothubDir: null, dotAccountsPath: null, accounts: [], trustedDirectories: [], bots, rooms };
  } catch {
    throw invalid("cannot open the bundle with this passphrase");
  }
}
