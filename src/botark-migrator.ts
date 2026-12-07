import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { readLevelDbLog, readLevelDbManifest } from "./botark-leveldb-log.ts";
import { redactText } from "./security/redact.ts";
import type { BotAvatarAccessory, BotAvatarExpression, BotRecord, BotRegistry, WorkspaceVault } from "./bots.ts";
import type { Rooms } from "./rooms.ts";

export interface DiscoveredBotArkAccount {
  id: string;
  platformId: string;
  presetId: string;
  displayName: string;
  handle?: string;
  status?: string;
  partitionExists: boolean;
}

export interface DiscoveredBotArkMessage {
  id: string;
  role: "user" | "assistant" | "system";
  text: string;
  createdAt: number;
  origin?: "botark";
}

export interface DiscoveredBotArkBot {
  id: string;
  name: string;
  platformId: string;
  presetId: string;
  description?: string;
  avatar?: string;
  avatarShape?: string;
  avatarColor?: string;
  avatarExpression?: BotAvatarExpression;
  avatarAccessory?: BotAvatarAccessory;
  avatarAccessories?: BotAvatarAccessory[];
  accountIds: string[];
  activeAccountId?: string;
  accountHandle?: string;
  group?: string;
  pinned?: boolean;
  archivedAt?: number;
  notes?: string;
  fromDotSidecar?: boolean;
  vaultDirectories?: string[];
  messages: DiscoveredBotArkMessage[];
}

export interface DiscoveredBotArkRoom {
  id: string;
  title: string;
  botIds: string[];
  mode?: "manual" | "auto";
  maxReplies?: number;
  vaultDirectories?: string[];
  messages: Array<{ id: string; from: string; text: string; ts?: number }>;
  seal?: { entryId: string; from: string; title: string; content: string; sealedAt: number };
}

export interface BotArkDiscoveryResult {
  bothubDir: string | null;
  dotAccountsPath: string | null;
  accounts: DiscoveredBotArkAccount[];
  bots: DiscoveredBotArkBot[];
  rooms: DiscoveredBotArkRoom[];
  trustedDirectories: string[];
}

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function trustedDirectory(path: string): string | undefined {
  if (!isAbsolute(path)) return undefined;
  try {
    const real = realpathSync(path);
    if (statSync(real).isDirectory()) return real;
  } catch {}
  return undefined;
}

export function applyBotArkDiscovery(
  disc: BotArkDiscoveryResult, bots: BotRegistry, rooms: Rooms, vault: WorkspaceVault, includeDirectories: boolean, sourceKind = "botark",
  availableRoles: ReadonlySet<string> = new Set(), targetBotId?: string,
) {
  const isBotArk = sourceKind === "botark";
  const existing = bots.list();
  const importedBots: BotRecord[] = [];
  const updatedBots: BotRecord[] = [];
  const botIdsByExternal = new Map<string, string>();
  const importedMounts: ReturnType<WorkspaceVault["listMounts"]> = [];
  const mountsByPath = new Map(vault.listMounts().map((mount) => [pathKey(mount.rootPath), mount.id]));
  if (includeDirectories && !targetBotId) {
    for (const path of disc.trustedDirectories) {
      const dir = trustedDirectory(path);
      if (!dir || mountsByPath.has(pathKey(dir))) continue;
      try {
        const mount = vault.addMount(dir);
        mountsByPath.set(pathKey(mount.rootPath), mount.id);
        importedMounts.push(mount);
      } catch {}
    }
  }
  const assignedMountIds = (dirs?: string[]) => includeDirectories
    ? (dirs ?? []).flatMap((dir) => mountsByPath.get(pathKey(dir)) ?? [])
    : [];
  let skippedBots = 0;
  let importedMessages = 0;
  for (const source of disc.bots) {
    const matching = existing.filter((bot) => (bot.migratedFrom === sourceKind && (bot.externalId === source.id || (!bot.externalId && bot.id === source.id)))
      || (sourceKind === "crane-backup" && bot.id === source.id && (bot.presetId ?? "") === source.presetId));
    let current = targetBotId ? matching.find((bot) => bot.id === targetBotId) : matching[0];
    const sourceDirectory = !source.fromDotSidecar ? disc.bothubDir : null;
    const previousDirectory = current && bots.getBotArkSourceDirectory(current.id);
    if ((targetBotId && !current) || (current && isBotArk && (
      current.presetId !== source.presetId
      || (previousDirectory && (!sourceDirectory || pathKey(previousDirectory) !== pathKey(sourceDirectory)))
    ))) {
      skippedBots++;
      continue;
    }

    const created = !current;
    if (!current) {
      const valid = /^[a-zA-Z0-9][\w.-]{0,127}$/.test(source.id) && !source.id.includes("..") && !bots.get(source.id);
      const id = valid ? source.id : `import-${createHash("sha256").update(sourceKind + ":" + source.id).digest("hex").slice(0, 24)}`;
      const poolBot = sourceKind === "crane-backup" && !source.presetId;
      current = bots.create({
        id, kind: poolBot ? "api" : "platform", presetId: source.presetId || undefined, transport: poolBot ? "native" : undefined, name: source.name, description: source.description,
        avatar: source.avatar, avatarShape: source.avatarShape, avatarColor: source.avatarColor,
        avatarExpression: source.avatarExpression, avatarAccessory: source.avatarAccessory, avatarAccessories: source.avatarAccessories,
        group: source.group, pinned: source.pinned,
        accountHandle: source.accountHandle, migratedFrom: sourceKind, externalId: source.id, externalAccountId: source.activeAccountId,
        botArkNotes: isBotArk ? source.notes : undefined,
        archivedAt: sourceKind === "crane-backup" ? source.archivedAt : undefined,
      });
    }

    const patch: Parameters<BotRegistry["update"]>[1] = {};
    if (!created && isBotArk && !current.externalId) patch.externalId = source.id;
    if (!created && isBotArk && !targetBotId) {
      if (source.name && current.name !== source.name) patch.name = source.name;
      if (source.description !== undefined && current.description !== source.description) patch.description = source.description;
      if (source.avatar !== undefined && current.avatar !== source.avatar) patch.avatar = source.avatar;
      if (source.avatarShape !== undefined && current.avatarShape !== source.avatarShape) patch.avatarShape = source.avatarShape;
      if (source.avatarColor !== undefined && current.avatarColor !== source.avatarColor) patch.avatarColor = source.avatarColor;
      if (source.group !== undefined && (current.group ?? "") !== source.group) patch.group = source.group;
      if (source.pinned !== undefined && current.pinned !== source.pinned) patch.pinned = source.pinned;
      if (source.accountHandle !== undefined && (current.accountHandle ?? "") !== source.accountHandle) patch.accountHandle = source.accountHandle;
      if (source.activeAccountId !== undefined && (current.externalAccountId ?? "") !== source.activeAccountId) patch.externalAccountId = source.activeAccountId;
      if (source.notes !== undefined && (current.botArkNotes ?? "") !== source.notes) patch.botArkNotes = source.notes;
    } else if (!created && !current.externalId && current.migratedFrom === sourceKind) {
      patch.externalId = source.id;
      patch.externalAccountId = source.activeAccountId;
    }
    const sourceMountIds = assignedMountIds(source.vaultDirectories);
    const currentMountIds = current.vaultMountIds ?? [];
    if (sourceMountIds.some((id) => !currentMountIds.includes(id))) {
      patch.vaultMountIds = [...new Set([...currentMountIds, ...sourceMountIds])];
    }
    const changed = Object.keys(patch).length > 0;
    if (changed) current = bots.update(current.id, patch);
    if (isBotArk && sourceDirectory && !previousDirectory) bots.setBotArkSourceDirectory(current.id, sourceDirectory);
    botIdsByExternal.set(source.id, current.id);
    importedMessages += bots.appendMessages(current.id, source.messages.flatMap((message) => message.role === "system" ? [] : [{
      id: message.id, type: message.role, text: message.text, ts: message.createdAt, ...(isBotArk || message.origin === "botark" ? { origin: "botark" as const } : {}),
    }]));

    const saved = bots.get(current.id) ?? current;
    if (created) {
      importedBots.push(saved);
      existing.push(saved);
    } else if (changed) {
      updatedBots.push(saved);
    } else {
      skippedBots++;
    }
  }
  const importedRooms = targetBotId ? [] : disc.rooms.map((room) => {
    const result = rooms.importBotArk({
      ...room, id: sourceKind === "crane-backup" ? `crane:${room.id}` : room.id,
      localId: sourceKind === "crane-backup" ? room.id : undefined,
      members: room.botIds.flatMap((id) => botIdsByExternal.get(id) ?? (availableRoles.has(id) ? [id] : [])),
      messages: room.messages.map((message) => ({ ...message, from: botIdsByExternal.get(message.from) ?? message.from })),
      seal: room.seal ? { ...room.seal, from: botIdsByExternal.get(room.seal.from) ?? room.seal.from } : undefined,
    });
    const currentMountIds = result.room.vaultMountIds ?? [];
    const sourceMountIds = assignedMountIds(room.vaultDirectories);
    if (!rooms.isRunning(result.room.id) && sourceMountIds.some((id) => !currentMountIds.includes(id))) {
      result.room = rooms.setVaultMounts(result.room.id, [...new Set([...currentMountIds, ...sourceMountIds])]);
    }
    return result;
  });
  return { importedBots, updatedBots, skippedBots, importedRooms, importedMessages, importedMounts, botIdsByExternal };
}

function mapBotArkPlatformToPreset(platformId?: string): string {
  const p = String(platformId ?? "").trim().toLowerCase();
  if (p === "meta-muse" || p === "muse") return "muse";
  if (p === "antigravity" || p === "antigravity-web") return "antigravity-web";
  if (p === "hark" || p === "dot" || p === "grok" || p === "hermes" || p === "cue") return p;
  return "hark";
}

/** Zero-dependency pure-JS Snappy block decompressor for Chromium LevelDB `.ldb` SSTables. */
function snappyUncompress(src: Buffer): Buffer {
  let pos = 0;
  let ulen = 0;
  let shift = 0;
  while (pos < src.length) {
    const b = src[pos++];
    ulen |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  const out = Buffer.alloc(ulen);
  let op = 0;
  while (pos < src.length && op < ulen) {
    const tag = src[pos++];
    const type = tag & 0x03;
    if (type === 0) {
      let len = (tag >> 2) + 1;
      if (len > 60) {
        const extra = len - 60;
        len = 0;
        for (let i = 0; i < extra; i++) len |= src[pos++] << (8 * i);
        len += 1;
      }
      src.copy(out, op, pos, pos + len);
      pos += len;
      op += len;
    } else {
      let len = 0;
      let offset = 0;
      if (type === 1) {
        len = ((tag >> 2) & 0x07) + 4;
        offset = ((tag & 0xe0) << 3) | src[pos++];
      } else if (type === 2) {
        len = (tag >> 2) + 1;
        offset = src[pos] | (src[pos + 1] << 8);
        pos += 2;
      } else {
        len = (tag >> 2) + 1;
        offset = (src[pos] | (src[pos + 1] << 8) | (src[pos + 2] << 16) | (src[pos + 3] << 24)) >>> 0;
        pos += 4;
      }
      if (offset <= 0 || offset > op) break;
      for (let i = 0; i < len && op < ulen; i++) {
        out[op] = out[op - offset];
        op++;
      }
    }
  }
  return out;
}

function readVarint64(b: Buffer, p: number): [number, number] {
  let val = 0n;
  let sh = 0n;
  while (p < b.length) {
    const byte = b[p++];
    val |= BigInt(byte & 0x7f) << sh;
    if ((byte & 0x80) === 0) break;
    sh += 7n;
  }
  return [Number(val), p];
}

function parseKvBlock(block: Buffer): Array<{ key: Buffer; val: Buffer; seq: bigint; valType: number }> {
  if (block.length < 4) return [];
  const restarts = block.readUInt32LE(block.length - 4);
  const end = block.length - 4 - restarts * 4;
  if (end <= 0 || end > block.length) return [];
  let p = 0;
  let lastKey = Buffer.alloc(0);
  const entries: Array<{ key: Buffer; val: Buffer; seq: bigint; valType: number }> = [];
  while (p < end) {
    let shared: number;
    let nonShared: number;
    let vlen: number;
    [shared, p] = readVarint64(block, p);
    [nonShared, p] = readVarint64(block, p);
    [vlen, p] = readVarint64(block, p);
    if (p + nonShared + vlen > end) break;
    const key = Buffer.concat([lastKey.subarray(0, shared), block.subarray(p, p + nonShared)]);
    p += nonShared;
    const val = block.subarray(p, p + vlen);
    p += vlen;
    lastKey = key;
    let seq = 0n;
    let valType = 1;
    if (key.length >= 8) {
      const trailer = key.readBigUInt64LE(key.length - 8);
      valType = Number(trailer & 0xffn);
      seq = trailer >> 8n;
    }
    entries.push({ key, val, seq, valType });
  }
  return entries;
}

function readLdbEntries(filePath: string) {
  const buf = readFileSync(filePath);
  if (buf.length < 48) return [];
  const magicLo = buf.readUInt32LE(buf.length - 8);
  const magicHi = buf.readUInt32LE(buf.length - 4);
  if (magicLo !== 0x8b80fb57 || magicHi !== 0xdb477524) return [];

  const [, p1] = readVarint64(buf, buf.length - 48);
  const [, p2] = readVarint64(buf, p1);
  const [idxOff, p3] = readVarint64(buf, p2);
  const [idxSize] = readVarint64(buf, p3);

  const decodeBlock = (off: number, sz: number): Buffer => {
    const compType = buf[off + sz];
    const raw = buf.subarray(off, off + sz);
    return compType === 1 ? snappyUncompress(raw) : raw;
  };

  const idxEntries = parseKvBlock(decodeBlock(idxOff, idxSize));
  const out: Array<{ key: Buffer; val: Buffer; seq: bigint; valType: number }> = [];
  for (const ie of idxEntries) {
    const [bOff, vp1] = readVarint64(ie.val, 0);
    const [bSize] = readVarint64(ie.val, vp1);
    try {
      for (const kv of parseKvBlock(decodeBlock(bOff, bSize))) out.push(kv);
    } catch {}
  }
  return out;
}

function decodeChromiumLocalStorageValue(val: Buffer): string {
  if (!val.length) return "";
  const prefix = val[0];
  if (prefix === 0) return val.subarray(1).toString("utf16le");
  if (prefix === 1) return val.subarray(1).toString("latin1");
  return val.toString("utf8");
}

type SnapshotKey = "workspace" | "rooms";

function chromiumStoreKey(key: Buffer): SnapshotKey | undefined {
  if (key[0] === 0x5f) { // Chromium prefix: "_" + serialized storage origin + NUL + DOMString.
    const separator = key.indexOf(0, 1);
    if (separator === -1) return undefined;
    key = key.subarray(separator + 1);
  }
  const name = decodeChromiumLocalStorageValue(key);
  if (name === "bothub-workspace-v1") return "workspace";
  if (name === "botark-collaboration-rooms" || /^bothub-rooms(?:-v\d+)?$/.test(name)) return "rooms";
  return undefined;
}

function readWorkspaceSnapshots(directory: string) {
  type Candidate = { seq: bigint; val: Buffer; valType: number };
  const latest = new Map<SnapshotKey, Candidate>();
  const collect = (key: Buffer, candidate: Candidate) => {
    const name = chromiumStoreKey(key);
    const previous = name && latest.get(name);
    if (name && (!previous || candidate.seq >= previous.seq)) latest.set(name, candidate);
  };

  const manifest = readLevelDbManifest(directory);
  let files: string[];
  try { files = readdirSync(directory).sort(); }
  catch { return latest; }
  for (const file of files) {
    const match = /^([0-9]+)\.(ldb|sst|log)$/.exec(file);
    if (!match) continue;
    const number = BigInt(match[1]);
    try {
      if (match[2] === "log") {
        if (manifest && number < manifest.log && number !== manifest.previousLog) continue;
        for (const entry of readLevelDbLog(join(directory, file), (key) => Boolean(chromiumStoreKey(key)))) {
          collect(entry.key, entry);
        }
      } else {
        if (manifest && !manifest.tables.has(number)) continue;
        for (const entry of readLdbEntries(join(directory, file))) {
          if (entry.key.length >= 8) collect(entry.key.subarray(0, -8), entry);
        }
      }
    } catch {
      // Compaction can retire a file between listing and opening it.
    }
  }
  return latest;
}

function parseSnapshot(candidate: { val: Buffer; valType: number } | undefined) {
  if (candidate?.valType !== 1) return null;
  try {
    const parsed = JSON.parse(decodeChromiumLocalStorageValue(candidate.val));
    return parsed?.state ?? parsed;
  } catch {
    return null;
  }
}

/**
 * Discovers local BotArk (`bothub` / `.botark`) accounts, bots, dynamic avatar shapes/colors,
 * persisted chat messages, rooms, and trusted directories without extracting or logging raw secrets.
 */
export function discoverBotArkData(
  opts: { userHome?: string; bothubDir?: string } = {},
): BotArkDiscoveryResult {
  const userHome = resolve(opts.userHome ?? process.env.CRANE_USER_HOME ?? homedir());
  const roamingCandidates = (opts.bothubDir ? [opts.bothubDir] : [
    process.env.CRANE_BOTARK_DIR,
    process.env.APPDATA ? join(process.env.APPDATA, "bothub") : undefined,
    process.env.APPDATA ? join(process.env.APPDATA, "BotArk") : undefined,
    join(userHome, "AppData", "Roaming", "bothub"),
    join(userHome, "Library", "Application Support", "bothub"),
    join(userHome, ".config", "bothub"),
  ]).filter((x): x is string => typeof x === "string" && x.trim().length > 0);

  let bothubDir: string | null = null;
  for (const cand of roamingCandidates) {
    const full = resolve(cand);
    if (
      existsSync(join(full, "Local Storage", "leveldb")) ||
      existsSync(join(full, "Partitions")) ||
      existsSync(join(full, "bothub-workspace-v1.json"))
    ) {
      try { bothubDir = realpathSync(full); } catch { continue; }
      break;
    }
  }

  const dotPath = join(userHome, ".botark", "dot-accounts.json");
  const dotAccountsPath = !opts.bothubDir && existsSync(dotPath) ? dotPath : null;

  const accountsMap = new Map<string, DiscoveredBotArkAccount>();
  const bots: DiscoveredBotArkBot[] = [];
  const rooms: DiscoveredBotArkRoom[] = [];
  const trustedDirectories: string[] = [];

  const partitionsDir = bothubDir ? join(bothubDir, "Partitions") : null;
  const hasPartition = (accId: string) =>
    Boolean(partitionsDir && existsSync(join(partitionsDir, `bothub-account-${accId}`)));

  // 1. Read the workspace and rooms persisted by BotArk’s renderer.
  if (bothubDir) {
    const snapshots = readWorkspaceSnapshots(join(bothubDir, "Local Storage", "leveldb"));
    let latestWorkspaceState = parseSnapshot(snapshots.get("workspace"));
    const latestRoomsState = parseSnapshot(snapshots.get("rooms"));

    const jsonSnapshotPath = join(bothubDir, "bothub-workspace-v1.json");
    if (!snapshots.has("workspace") && existsSync(jsonSnapshotPath)) {
      try {
        const snap = JSON.parse(readFileSync(jsonSnapshotPath, "utf8"));
        latestWorkspaceState = snap?.state ?? snap;
      } catch {}
    }

    if (Array.isArray(latestWorkspaceState?.bots)) {
      const rawAccounts = Array.isArray(latestWorkspaceState.accounts)
        ? latestWorkspaceState.accounts
        : latestWorkspaceState.accounts && typeof latestWorkspaceState.accounts === "object"
        ? Object.values<any>(latestWorkspaceState.accounts)
        : [];
      for (const acc of rawAccounts) {
        if (!acc || typeof acc.id !== "string") continue;
        const presetId = mapBotArkPlatformToPreset(acc.platformId);
        const rawLabel = String(acc.label || acc.displayName || acc.handle || acc.id).trim();
        const oauthMatch = rawLabel.match(/^(google-oauth2|auth0|github)\|(.+)$/i);
        const cleanDisplayName = oauthMatch
          ? `${presetId.toUpperCase()} · ${oauthMatch[1]} (${oauthMatch[2].slice(-6)})`
          : rawLabel;
        accountsMap.set(acc.id, {
          id: acc.id,
          platformId: String(acc.platformId ?? presetId),
          presetId,
          displayName: cleanDisplayName,
          ...(typeof acc.handle === "string" && acc.handle.trim() ? { handle: acc.handle.trim() } : {}),
          ...(typeof acc.status === "string" ? { status: acc.status } : {}),
          partitionExists: hasPartition(acc.id),
        });
      }

      const rawMessagesMap = latestWorkspaceState.messages && typeof latestWorkspaceState.messages === "object"
        ? latestWorkspaceState.messages
        : {};

      const groups = new Map<string, string>();
      for (const group of Array.isArray(latestWorkspaceState.groups) ? latestWorkspaceState.groups : []) {
        if (typeof group?.id === "string" && typeof group.name === "string") groups.set(group.id, group.name);
      }
      for (const b of latestWorkspaceState.bots) {
        if (!b || typeof b.id !== "string" || typeof b.name !== "string") continue;
        const presetId = mapBotArkPlatformToPreset(b.platformId);
        const accountIds: string[] = Array.isArray(b.accountIds) ? b.accountIds.filter((id: unknown): id is string => typeof id === "string" && Boolean(id)) : [];
        const activeAccId = typeof b.activeAccountId === "string" && b.activeAccountId
          ? b.activeAccountId
          : (typeof b.accountId === "string" ? b.accountId : undefined) || accountIds[0];
        if (activeAccId && !accountIds.includes(activeAccId)) accountIds.push(activeAccId);
        const associatedIds = [...new Set(accountIds)].filter((id) => (accountsMap.get(id)?.presetId ?? presetId) === presetId);
        const activeAccountId = activeAccId && associatedIds.includes(activeAccId) ? activeAccId : associatedIds[0];
        const accInfo = activeAccountId ? accountsMap.get(activeAccountId) : undefined;
        const rawMsgs: any[] = Array.isArray(rawMessagesMap[b.id])
          ? rawMessagesMap[b.id]
          : Array.isArray(b.messages)
          ? b.messages
          : [];
        const messages: DiscoveredBotArkMessage[] = rawMsgs
          .filter((m) => m && typeof (m.text ?? m.content) === "string" && String(m.text ?? m.content).trim())
          .map((m, idx) => ({
            id: String(m.id || `ba-msg-${idx}`),
            role: m.role === "user" ? "user" : m.role === "system" ? "system" : "assistant",
            text: String(m.text ?? m.content),
            createdAt: Number(m.createdAt || Date.now()),
          }));

        const group = typeof b.group === "string" ? b.group : typeof b.groupId === "string" ? groups.get(b.groupId) : undefined;
        const notes = typeof b.notes === "string" ? redactText(b.notes).trim().slice(0, 4_000) : undefined;
        const resolvedShape = typeof (b.avatarShape ?? b.shape) === "string" ? String(b.avatarShape ?? b.shape) : "";
        const resolvedColor = typeof (b.avatarColor ?? b.color) === "string" ? String(b.avatarColor ?? b.color) : "";

        bots.push({
          id: b.id,
          name: b.name.trim() || b.id,
          platformId: String(b.platformId ?? presetId),
          presetId,
          ...(typeof b.description === "string" && b.description.trim() ? { description: b.description.trim() } : {}),
          ...(typeof b.avatar === "string" && b.avatar.startsWith("data:image/") ? { avatar: b.avatar } : {}),
          ...(resolvedShape ? { avatarShape: resolvedShape } : {}),
          ...(resolvedColor ? { avatarColor: resolvedColor } : {}),
          accountIds: associatedIds,
          ...(group !== undefined ? { group: group.trim().slice(0, 64) } : {}),
          pinned: b.pinned === true,
          ...(notes !== undefined ? { notes } : {}),
          ...(activeAccountId ? { activeAccountId } : {}),
          ...(accInfo?.handle || accInfo?.displayName ? { accountHandle: accInfo.handle || accInfo.displayName } : {}),
          messages,
        });
      }
    }

    if (latestRoomsState && Array.isArray(latestRoomsState.rooms)) {
      for (const r of latestRoomsState.rooms) {
        if (!r || typeof r.id !== "string") continue;
        rooms.push({
          id: r.id,
          title: String(r.name || r.title || r.id),
          botIds: Array.isArray(r.members)
            ? r.members.flatMap((member: any) => typeof member?.botId === "string" ? [member.botId] : [])
            : Array.isArray(r.botIds) ? r.botIds.filter((id: unknown) => typeof id === "string") : [],
          mode: r.mode === "manual" ? "manual" : "auto",
          ...(Number.isInteger(r.limit) ? { maxReplies: r.limit } : {}),
          messages: Array.isArray(r.messages) ? r.messages.flatMap((message: any, index: number) => {
            if (typeof message?.text !== "string" || !message.text.trim()) return [];
            const from = message.notice ? "system" : typeof message.authorBotId === "string" ? message.authorBotId : "user";
            return [{ id: String(message.id ?? index), from, text: message.final && !message.text.trimStart().startsWith("[FINAL]") ? `[FINAL] ${message.text}` : message.text,
              ...(typeof message.createdAt === "number" ? { ts: message.createdAt } : {}) }];
          }) : [],
        });
      }
    }

    // 2. Trusted directories from mcp-registry.json
    const mcpRegPath = join(bothubDir, "mcp-registry.json");
    if (existsSync(mcpRegPath)) {
      try {
        const reg = JSON.parse(readFileSync(mcpRegPath, "utf8"));
        const directories = new Set<string>();
        if (reg?.trustedDirectories && typeof reg.trustedDirectories === "object") {
          for (const [dirKey, meta] of Object.entries<any>(reg.trustedDirectories)) {
            const path = typeof meta?.realpath === "string" ? meta.realpath : dirKey;
            const dir = trustedDirectory(path);
            if (dir && !directories.has(pathKey(dir))) {
              directories.add(pathKey(dir));
              trustedDirectories.push(dir);
            }
          }
        }
        for (const item of [...bots, ...rooms]) {
          const scope = Object.hasOwn(reg?.scopes ?? {}, item.id) ? reg.scopes[item.id] : undefined;
          const dir = typeof scope?.directory === "string" ? trustedDirectory(scope.directory) : undefined;
          if (dir && directories.has(pathKey(dir))) item.vaultDirectories = [dir];
        }
      } catch {}
    }
  }

  // 3. Also check ~/.botark/dot-accounts.json for ChatGPT Dot accounts
  if (dotAccountsPath) {
    try {
      const rawDot = JSON.parse(readFileSync(dotAccountsPath, "utf8"));
      const entries = Array.isArray(rawDot)
        ? rawDot.map((v, i) => [String(v?.id ?? `dot-${i + 1}`), v] as const)
        : rawDot && typeof rawDot === "object"
        ? Object.entries<any>(rawDot.accounts && typeof rawDot.accounts === "object" ? rawDot.accounts : rawDot)
        : [];
      for (const [accId, info] of entries) {
        if (!accId || accountsMap.has(accId)) continue;
        const rawLabel = String(info?.label || info?.displayName || "");
        const emailPrefix = typeof info?.email === "string" && info.email.includes("@") ? info.email.split("@")[0] : "";
        const distinctSuffix =
          emailPrefix ||
          (typeof info?.name === "string" && info.name !== "Dot" ? info.name : "") ||
          (accId.replace(/^(?:acc[-_]?)?dot[-_]?/i, "") || accId.slice(-6));
        const label = !rawLabel || rawLabel === "Dot" ? distinctSuffix || "Dot" : rawLabel;
        accountsMap.set(accId, {
          id: accId,
          platformId: "dot",
          presetId: "dot",
          displayName: label,
          ...(typeof info?.email === "string" ? { handle: info.email } : {}),
          partitionExists: hasPartition(accId),
        });
        if (!bots.some((b) => b.accountIds.includes(accId))) {
          bots.push({
            id: `bot_dot_${accId.replace(/[^a-zA-Z0-9_-]/g, "")}`,
            name: `ChatGPT Dot · ${label}`,
            platformId: "dot",
            presetId: "dot",
            accountIds: [accId],
            activeAccountId: accId,
            fromDotSidecar: true,
            ...(typeof info?.email === "string" ? { accountHandle: info.email } : {}),
            messages: [],
          });
        }
      }
    } catch {}
  }

  return {
    bothubDir,
    dotAccountsPath,
    accounts: [...accountsMap.values()],
    bots,
    rooms,
    trustedDirectories,
  };
}
