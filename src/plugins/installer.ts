import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { gunzipSync, inflateRawSync } from "node:zlib";
import {
  normalizeEgressList,
  selectAcpDistribution,
  type CatalogPlugin,
  type InstalledPlugin,
  type PluginRegistry,
} from "./registry.ts";
import { redactText, sanitizeUrlForError } from "../security/redact.ts";
import { CRANE_USER_AGENT } from "../version.ts";

export interface InstallPluginOptions {
  /** Override fetch implementation (for deterministic unit tests). */
  fetch?: typeof fetch;
  /** Pin exact version when installing an npm package. */
  version?: string;
  /** Override platform detection for testing ACP distributions. */
  platform?: NodeJS.Platform;
  arch?: string;
  isMusl?: boolean;
  /** Custom npm registry base (defaults to https://registry.npmjs.org). */
  npmRegistryUrl?: string;
  /** Agent/role/bot IDs allowed to load this plugin (defaults to ["*"]). */
  agents?: string[];
  /** Custom URL/path source when installing ad-hoc packages. */
  sourceOverride?: CatalogPlugin["source"];
  /** Explicit plugin kind or capability flags when installing ad-hoc local/custom plugins. */
  kind?: CatalogPlugin["kind"];
  supportsCheckIn?: boolean;
  supportsWarmup?: boolean;
  supportsQuotaProbe?: boolean;
}

export class PluginInstallError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "PluginInstallError";
    this.status = status;
  }
}

const MAX_TARBALL_BYTES = 80 * 1024 * 1024;
const MAX_EXTRACT_ENTRIES = 10_000;
const MAX_NPM_DEPS = 64;

function isSafeArchiveEntryPath(rawPath: string): string | null {
  if (!rawPath || typeof rawPath !== "string" || rawPath.includes("\0")) return null;
  let cleaned = rawPath.replace(/\\/g, "/");
  // Trim trailing slash only for normalization check, handle empty
  cleaned = cleaned.replace(/\/+$/, "");
  if (!cleaned || cleaned === ".") return "";
  if (cleaned.startsWith("/") || /^[a-zA-Z]:/.test(cleaned)) return null;
  const parts = cleaned.split("/").filter((p) => p.length > 0 && p !== ".");
  if (parts.some((p) => p === "..")) return null;
  return parts.join("/");
}

function assertInsideRoot(rootDir: string, relPath: string): string {
  const base = resolve(rootDir);
  const full = resolve(base, ...relPath.split("/").filter(Boolean));
  const rel = relative(base, full);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    throw new PluginInstallError(`Archive path escapes target directory: ${relPath}`, 400);
  }
  return full;
}

export function verifySriIntegrity(bytes: Uint8Array, integrity: string): boolean {
  const trimmed = String(integrity || "").trim();
  if (!trimmed) return false;
  // Support whitespace-separated SRI hashes (any matching strong algo succeeds, prefer sha512/sha256)
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    const dash = tok.indexOf("-");
    if (dash <= 0) continue;
    const algo = tok.slice(0, dash).toLowerCase();
    const expectedB64 = tok.slice(dash + 1);
    if (algo !== "sha512" && algo !== "sha384" && algo !== "sha256") continue;
    const actualB64 = createHash(algo).update(bytes).digest("base64");
    if (actualB64 === expectedB64) return true;
  }
  return false;
}

export function verifySha256Hex(bytes: Uint8Array, expectedHex: string): boolean {
  const clean = String(expectedHex || "").trim().toLowerCase().replace(/^sha256:/, "");
  if (!/^[0-9a-f]{64}$/.test(clean)) return false;
  const actual = createHash("sha256").update(bytes).digest("hex");
  return actual === clean;
}

function readTarString(buf: Uint8Array, start: number, len: number): string {
  let end = start;
  const limit = Math.min(buf.length, start + len);
  while (end < limit && buf[end] !== 0) end++;
  return Buffer.from(buf.subarray(start, end)).toString("utf8");
}

function readTarOctal(buf: Uint8Array, start: number, len: number): number {
  const raw = readTarString(buf, start, len).trim();
  if (!raw) return 0;
  // Handle GNU base-256 sizes if high bit set
  if ((buf[start] & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < len; i++) val = val * 256 + buf[start + i];
    return val;
  }
  const n = parseInt(raw, 8);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  const text = Buffer.from(data).toString("utf8");
  let pos = 0;
  while (pos < text.length) {
    const sp = text.indexOf(" ", pos);
    if (sp < 0) break;
    const len = parseInt(text.slice(pos, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = text.slice(sp + 1, pos + len);
    const eq = rec.indexOf("=");
    if (eq > 0) {
      out[rec.slice(0, eq)] = rec.slice(eq + 1).replace(/\n$/, "");
    }
    pos += len;
  }
  return out;
}

export interface ExtractedArchiveSummary {
  files: string[];
}

/**
 * Pure TypeScript POSIX/ustar/PAX `.tar` / `.tar.gz` extractor.
 * Rejects path traversal (`..`), absolute paths, and symlink/hardlink entries.
 */
export function extractTarGzBuffer(
  tgzBytes: Uint8Array,
  destDir: string,
  opts: { stripComponents?: number; isGzipped?: boolean } = {},
): ExtractedArchiveSummary {
  const strip = opts.stripComponents ?? 0;
  const tar = opts.isGzipped !== false ? gunzipSync(tgzBytes) : tgzBytes;
  mkdirSync(destDir, { recursive: true, mode: 0o755 });

  const files: string[] = [];
  let offset = 0;
  let paxNext: Record<string, string> | null = null;
  let gnuLongName: string | null = null;
  let count = 0;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;

    // Two consecutive zero blocks mark end of archive
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    if (++count > MAX_EXTRACT_ENTRIES) {
      throw new PluginInstallError("Archive exceeds maximum entry count", 400);
    }

    const typeByte = header[156];
    const typeFlag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const size = paxNext?.size ? Number(paxNext.size) : readTarOctal(header, 124, 12);
    const mode = readTarOctal(header, 100, 8) || 0o644;

    const paddedSize = Math.ceil(size / 512) * 512;
    if (offset + paddedSize > tar.length) {
      throw new PluginInstallError("Truncated tar archive entry", 400);
    }
    const content = tar.subarray(offset, offset + size);
    offset += paddedSize;

    if (typeFlag === "x") {
      paxNext = parsePaxRecords(content);
      continue;
    }
    if (typeFlag === "g") {
      continue;
    }
    if (typeFlag === "L") {
      gnuLongName = Buffer.from(content).toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (typeFlag === "K") {
      continue;
    }

    const prefix = readTarString(header, 345, 155);
    const baseName = readTarString(header, 0, 100);
    let rawName = paxNext?.path ?? gnuLongName ?? (prefix ? `${prefix}/${baseName}` : baseName);
    paxNext = null;
    gnuLongName = null;

    if (typeFlag === "1" || typeFlag === "2") {
      throw new PluginInstallError(`Unsafe archive link entry rejected: ${rawName}`, 400);
    }

    const safe = isSafeArchiveEntryPath(rawName);
    if (safe === null) {
      throw new PluginInstallError(`Unsafe archive path rejected: ${rawName}`, 400);
    }
    if (!safe) continue;

    let parts = safe.split("/").filter(Boolean);
    if (strip > 0) {
      if (parts.length <= strip) continue;
      parts = parts.slice(strip);
    }
    const rel = parts.join("/");
    if (!rel) continue;

    const targetPath = assertInsideRoot(destDir, rel);
    if (typeFlag === "5") {
      mkdirSync(targetPath, { recursive: true, mode: 0o755 });
      continue;
    }
    if (typeFlag === "0") {
      mkdirSync(dirname(targetPath), { recursive: true, mode: 0o755 });
      writeFileSync(targetPath, content);
      if (process.platform !== "win32" && (mode & 0o111) !== 0) {
        try { chmodSync(targetPath, 0o755); } catch {}
      }
      files.push(rel);
    }
  }

  return { files };
}

/**
 * Pure TypeScript ZIP extractor supporting STORED (0) and DEFLATE (8).
 * Rejects zip-slip path traversal (`..`), absolute paths, and symlink attributes.
 */
export function extractZipBuffer(zipBytes: Uint8Array, destDir: string): ExtractedArchiveSummary {
  const buf = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes);
  // Locate End of Central Directory (0x06054b50) from tail
  let eocdOffset = -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new PluginInstallError("Invalid ZIP archive (missing EOCD)", 400);

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (entryCount > MAX_EXTRACT_ENTRIES) {
    throw new PluginInstallError("ZIP archive exceeds maximum entry count", 400);
  }

  mkdirSync(destDir, { recursive: true, mode: 0o755 });
  const files: string[] = [];
  let ptr = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    if (ptr + 46 > buf.length || buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new PluginInstallError("Corrupt ZIP central directory header", 400);
    }
    const method = buf.readUInt16LE(ptr + 10);
    const compressedSize = buf.readUInt32LE(ptr + 20);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const extAttrs = buf.readUInt32LE(ptr + 38);
    const localHeaderOffset = buf.readUInt32LE(ptr + 42);
    const rawName = buf.toString("utf8", ptr + 46, ptr + 46 + nameLen);
    ptr += 46 + nameLen + extraLen + commentLen;

    // Reject POSIX symlinks (S_IFLNK = 0o120000 in upper 16 bits)
    const unixMode = (extAttrs >>> 16) & 0xffff;
    if ((unixMode & 0o170000) === 0o120000) {
      throw new PluginInstallError(`Unsafe ZIP symlink entry rejected: ${rawName}`, 400);
    }

    const safe = isSafeArchiveEntryPath(rawName);
    if (safe === null) throw new PluginInstallError(`Unsafe ZIP path rejected: ${rawName}`, 400);
    if (!safe) continue;

    if (rawName.endsWith("/")) {
      mkdirSync(assertInsideRoot(destDir, safe), { recursive: true, mode: 0o755 });
      continue;
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new PluginInstallError("Corrupt ZIP local file header", 400);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) throw new PluginInstallError("Truncated ZIP file payload", 400);

    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Uint8Array;
    if (method === 0) {
      data = compressed;
    } else if (method === 8) {
      data = inflateRawSync(compressed);
    } else {
      throw new PluginInstallError(`Unsupported ZIP compression method: ${method}`, 400);
    }

    const outPath = assertInsideRoot(destDir, safe);
    mkdirSync(dirname(outPath), { recursive: true, mode: 0o755 });
    writeFileSync(outPath, data);
    if (process.platform !== "win32" && (unixMode & 0o111) !== 0) {
      try { chmodSync(outPath, 0o755); } catch {}
    }
    files.push(safe);
  }

  return { files };
}

const URL_IN_ERROR_RE = /https?:\/\/[^\s"'<>]+/gi;

function sanitizeInstallerError(err: unknown, ...urls: string[]): string {
  const raw = err instanceof Error
    ? err.message
    : err && typeof (err as any).message === "string"
      ? String((err as any).message)
      : typeof err === "string"
        ? err
        : "";
  if (!raw) return "";
  let msg = raw.replace(URL_IN_ERROR_RE, (match) => sanitizeUrlForError(match));
  for (const url of urls) {
    if (url && msg.includes(url)) msg = msg.split(url).join(sanitizeUrlForError(url));
  }
  return redactText(msg);
}

function buildNpmMetaUrl(registryBase: string, encodedPackage: string): string {
  try {
    const u = new URL(registryBase);
    u.search = "";
    u.hash = "";
    const basePath = u.pathname.replace(/\/+$/, "");
    u.pathname = `${basePath}/${encodedPackage}`;
    return u.toString();
  } catch {
    return `${registryBase.split(/[?#]/)[0].replace(/\/+$/, "")}/${encodedPackage}`;
  }
}

async function fetchBoundedBytes(url: string, doFetch: typeof fetch, maxBytes = MAX_TARBALL_BYTES): Promise<Uint8Array> {
  let res: Response;
  try {
    res = await doFetch(url, {
      method: "GET",
      headers: { "user-agent": CRANE_USER_AGENT },
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err: any) {
    if (err instanceof PluginInstallError) throw err;
    const safeUrl = sanitizeUrlForError(url);
    const sanitized = sanitizeInstallerError(err, url);
    const detail = sanitized ? `: ${sanitized}` : "";
    throw new PluginInstallError(`Download failed for ${safeUrl}${detail}`, 502);
  }
  if (!res.ok) {
    throw new PluginInstallError(`Download failed (${res.status}) for ${sanitizeUrlForError(url)}`, 502);
  }
  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    throw new PluginInstallError(`Downloaded archive exceeds limit (${maxBytes} bytes)`, 413);
  }
  return new Uint8Array(ab);
}

function sanitizePkgSlug(name: string): string {
  return name.replace(/^@/, "").replace(/[/\\]+/g, "__").replace(/[^a-zA-Z0-9._-]/g, "_");
}

function resolveEntryFromPackageDir(pkgDir: string): string | undefined {
  const pkgFile = join(pkgDir, "package.json");
  if (existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
      let candidate: string | undefined;
      if (typeof pkg.main === "string" && pkg.main.trim()) {
        candidate = pkg.main.trim();
      } else if (typeof pkg.exports === "string" && pkg.exports.trim()) {
        candidate = pkg.exports.trim();
      } else if (pkg.exports && typeof pkg.exports === "object") {
        const dot = pkg.exports["."];
        if (typeof dot === "string") candidate = dot;
        else if (dot && typeof dot === "object") {
          candidate = dot.import ?? dot.default ?? dot.node;
        }
      }
      if (candidate) {
        const full = resolve(pkgDir, candidate);
        const rel = relative(resolve(pkgDir), full);
        if (!rel.startsWith("..") && !isAbsolute(rel) && existsSync(full)) return full;
      }
    } catch {}
  }
  for (const fallback of ["index.mjs", "index.js", "dist/index.mjs", "dist/index.js"]) {
    const p = join(pkgDir, fallback);
    if (existsSync(p)) return p;
  }
  return undefined;
}

function findExecutableInDir(rootDir: string, cmdName: string): string | undefined {
  const cleanCmd = cmdName.replace(/^\.\//, "");
  const direct = resolve(rootDir, cleanCmd);
  if (!relative(resolve(rootDir), direct).startsWith("..") && existsSync(direct) && statSync(direct).isFile()) {
    return direct;
  }
  const baseName = cleanCmd.split(/[\\/]/).pop() || cleanCmd;
  const walk = (dir: string, depth: number): string | undefined => {
    if (depth > 4) return undefined;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isFile() && entry.name.toLowerCase() === baseName.toLowerCase()) return full;
      if (entry.isDirectory()) {
        const hit = walk(full, depth + 1);
        if (hit) return hit;
      }
    }
    return undefined;
  };
  return walk(rootDir, 0);
}

export class PluginInstaller {
  private registry: PluginRegistry;
  private fetchImpl: typeof fetch;
  private npmRegistryUrl: string;

  constructor(registry: PluginRegistry, opts: { fetch?: typeof fetch; npmRegistryUrl?: string } = {}) {
    this.registry = registry;
    this.fetchImpl = opts.fetch ?? fetch;
    this.npmRegistryUrl = (opts.npmRegistryUrl ?? process.env.CRANE_NPM_REGISTRY ?? "https://registry.npmjs.org").replace(/\/+$/, "");
  }

  /** Keep an imported provider's package in Crane so the source app can be removed after migration. */
  stageImportedProvider(id: string, sourceDir: string, sourceEntry: string) {
    const source = realpathSync(sourceDir);
    const entry = relative(source, realpathSync(sourceEntry));
    if (!entry || entry === ".." || entry.startsWith(`..${sep}`) || isAbsolute(entry))
      throw new PluginInstallError("Imported provider entry is outside its package");
    const manifest = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
    const version: string = typeof manifest.version === "string" ? manifest.version : "0.0.0";
    const egressAllow = normalizeEgressList(manifest?.permissions?.egressAllow ?? manifest?.crane?.egressAllow).filter((host) => host !== "*");
    const root = join(this.registry.pluginsDir, "imported");
    const previous = this.registry.getInstalled(id);
    if (previous && previous.version === version && dirname(previous.installDir) === root && previous.entryPath && existsSync(previous.entryPath))
      return { installDir: previous.installDir, entryPath: previous.entryPath, version, egressAllow };

    mkdirSync(root, { recursive: true });
    const installDir = mkdtempSync(join(root, `${sanitizePkgSlug(id)}-`));
    try {
      cpSync(source, installDir, {
        recursive: true,
        filter: (file) => {
          if (lstatSync(file).isSymbolicLink()) throw new PluginInstallError("Imported provider package contains a symbolic link");
          return true;
        },
      });
      return { installDir, entryPath: join(installDir, entry), version, egressAllow };
    } catch (error) {
      rmSync(installDir, { recursive: true, force: true });
      throw error;
    }
  }

  /**
   * Install a catalog plugin (or ad-hoc npm/ACP/skill/MCP item) on demand.
   * Always enforces PluginCircuitBreakerError on withdrawn plugins before downloading anything.
   */
  async install(idOrPackage: string, opts: InstallPluginOptions = {}): Promise<InstalledPlugin> {
    const doFetch = opts.fetch ?? this.fetchImpl;
    let item = await this.registry.getCatalogItem(idOrPackage, { fetch: doFetch });

    if (!item && opts.sourceOverride) {
      item = {
        id: idOrPackage,
        kind: opts.kind ?? (opts.sourceOverride.type === "acp-registry" ? "acp-agent" : "provider-auth"),
        name: idOrPackage,
        description: "Custom on-demand plugin",
        version: opts.version ?? "0.0.0",
        source: opts.sourceOverride,
        riskStatus: "active",
        ...(opts.supportsCheckIn ? { supportsCheckIn: true } : {}),
        ...(opts.supportsWarmup ? { supportsWarmup: true } : {}),
        ...(opts.supportsQuotaProbe ? { supportsQuotaProbe: true } : {}),
      };
    } else if (!item && /^(@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i.test(idOrPackage)) {
      item = {
        id: sanitizePkgSlug(idOrPackage),
        kind: "provider-auth",
        name: idOrPackage,
        description: `On-demand npm plugin (${idOrPackage})`,
        version: opts.version ?? "latest",
        source: { type: "npm", packageName: idOrPackage, ...(opts.version ? { version: opts.version } : {}) },
        riskStatus: "active",
      };
    }

    if (!item) {
      throw new PluginInstallError(`Unknown plugin "${idOrPackage}"`, 404);
    }

    // Circuit breaker BEFORE any network download
    this.registry.assertInstallAllowed(item);

    const agents = opts.agents ?? ["*"];
    const source = item.source;
    const now = Date.now();

    if (source.type === "npm") {
      return await this.installNpmPlugin(item, source, { ...opts, fetch: doFetch, agents, now });
    }
    if (source.type === "acp-registry") {
      return await this.installAcpPlugin(item, source, { ...opts, fetch: doFetch, agents, now });
    }
    if (source.type === "github") {
      return await this.installGithubPack(item, source, { ...opts, fetch: doFetch, agents, now });
    }
    if (source.type === "local") {
      return await this.installLocalPack(item, source, { agents, now });
    }
    throw new PluginInstallError(`Unsupported plugin source type: ${(source as any).type}`, 400);
  }

  private async fetchNpmVersionMeta(
    packageName: string,
    versionSpec: string | undefined,
    registryBase: string,
    doFetch: typeof fetch,
  ): Promise<{ version: string; tarballUrl: string; integrity?: string; dependencies: Record<string, string> }> {
    const encoded = packageName.startsWith("@") ? `@${encodeURIComponent(packageName.slice(1))}` : encodeURIComponent(packageName);
    const metaUrl = buildNpmMetaUrl(registryBase, encoded);
    let res: Response;
    try {
      res = await doFetch(metaUrl, {
        method: "GET",
        headers: { accept: "application/json", "user-agent": CRANE_USER_AGENT },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err: any) {
      if (err instanceof PluginInstallError) throw err;
      const safeMsg = sanitizeInstallerError(err, metaUrl, registryBase) || "network error";
      throw new PluginInstallError(`Failed to fetch npm metadata for "${packageName}": ${safeMsg}`, 502);
    }
    if (!res.ok) {
      throw new PluginInstallError(`Failed to fetch npm metadata for "${packageName}": HTTP ${res.status}`, 502);
    }
    const doc: any = await res.json();
    const targetVer = (!versionSpec || versionSpec === "latest")
      ? String(doc?.["dist-tags"]?.latest ?? "")
      : String(versionSpec).replace(/^[\^~>=<=\s]+/, "");
    const verObj = doc?.versions?.[targetVer] ?? doc?.versions?.[String(doc?.["dist-tags"]?.latest ?? "")];
    if (!verObj || !verObj.dist?.tarball) {
      throw new PluginInstallError(`npm package "${packageName}" has no installable version "${versionSpec ?? "latest"}"`, 404);
    }
    const integrity = typeof verObj.dist.integrity === "string"
      ? verObj.dist.integrity
      : typeof verObj.dist.shasum === "string"
        ? undefined
        : undefined;
    const deps: Record<string, string> = verObj.dependencies && typeof verObj.dependencies === "object"
      ? Object.fromEntries(Object.entries(verObj.dependencies).filter(([, v]) => typeof v === "string") as [string, string][])
      : {};
    return {
      version: String(verObj.version ?? targetVer),
      tarballUrl: String(verObj.dist.tarball),
      integrity,
      dependencies: deps,
    };
  }

  private async installNpmPlugin(
    item: CatalogPlugin,
    source: Extract<CatalogPlugin["source"], { type: "npm" }>,
    opts: InstallPluginOptions & { fetch: typeof fetch; agents: string[]; now: number },
  ): Promise<InstalledPlugin> {
    const registryBase = (source.registryUrl ?? opts.npmRegistryUrl ?? this.npmRegistryUrl).replace(/\/+$/, "");
    const rootMeta = await this.fetchNpmVersionMeta(source.packageName, opts.version ?? source.version, registryBase, opts.fetch);
    const expectedIntegrity = source.integrity ?? rootMeta.integrity;
    if (!expectedIntegrity) {
      throw new PluginInstallError(`Refusing npm install without SRI integrity hash for "${source.packageName}@${rootMeta.version}"`, 400);
    }

    const tgzBytes = await fetchBoundedBytes(rootMeta.tarballUrl, opts.fetch);
    if (!verifySriIntegrity(tgzBytes, expectedIntegrity)) {
      throw new PluginInstallError(`SRI integrity verification failed for "${source.packageName}@${rootMeta.version}"`, 400);
    }

    const slug = sanitizePkgSlug(source.packageName);
    const installDir = join(this.registry.pluginsDir, "npm", `${slug}@${rootMeta.version}`);
    const stagingDir = `${installDir}.staging-${process.pid}-${Date.now()}`;
    try {
      rmSync(stagingDir, { recursive: true, force: true });
      extractTarGzBuffer(tgzBytes, stagingDir, { stripComponents: 1, isGzipped: true });

      // Recursively install runtime npm dependencies into plugin-local node_modules
      const queue = Object.entries(rootMeta.dependencies).map(([name, ver]) => ({ name, ver }));
      const visited = new Set<string>([source.packageName]);
      while (queue.length > 0 && visited.size < MAX_NPM_DEPS) {
        const dep = queue.shift()!;
        if (visited.has(dep.name)) continue;
        visited.add(dep.name);
        const depMeta = await this.fetchNpmVersionMeta(dep.name, dep.ver, registryBase, opts.fetch);
        if (!depMeta.integrity) {
          throw new PluginInstallError(`Dependency "${dep.name}@${depMeta.version}" missing SRI integrity hash`, 400);
        }
        const depBytes = await fetchBoundedBytes(depMeta.tarballUrl, opts.fetch);
        if (!verifySriIntegrity(depBytes, depMeta.integrity)) {
          throw new PluginInstallError(`Dependency "${dep.name}@${depMeta.version}" failed SRI integrity check`, 400);
        }
        const depTarget = join(stagingDir, "node_modules", ...dep.name.split("/"));
        extractTarGzBuffer(depBytes, depTarget, { stripComponents: 1, isGzipped: true });
        for (const [subName, subVer] of Object.entries(depMeta.dependencies)) {
          if (!visited.has(subName)) queue.push({ name: subName, ver: subVer });
        }
      }

      rmSync(installDir, { recursive: true, force: true });
      mkdirSync(dirname(installDir), { recursive: true, mode: 0o755 });
      cpSync(stagingDir, installDir, { recursive: true });
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
    }

    const entryPath = resolveEntryFromPackageDir(installDir);
    const pkgManifest = existsSync(join(installDir, "package.json"))
      ? JSON.parse(readFileSync(join(installDir, "package.json"), "utf8"))
      : {};
    const craneMeta = pkgManifest?.crane && typeof pkgManifest.crane === "object" ? pkgManifest.crane : {};
    const egressAllow = item.permissions?.egressAllow ?? craneMeta.egressAllow ?? [];

    return this.registry.recordInstall({
      id: item.id,
      kind: item.kind,
      name: item.name,
      version: rootMeta.version,
      enabled: true,
      installDir,
      ...(entryPath ? { entryPath } : {}),
      source: { ...source, version: rootMeta.version, integrity: expectedIntegrity },
      integrity: expectedIntegrity,
      riskStatus: item.riskStatus,
      ...(item.riskNotice ? { riskNotice: item.riskNotice } : {}),
      ...(item.replacementPluginId ? { replacementPluginId: item.replacementPluginId } : {}),
      ...(item.replacementNativeAgent ? { replacementNativeAgent: item.replacementNativeAgent } : {}),
      egressAllow: Array.isArray(egressAllow) ? egressAllow : [],
      agents: opts.agents,
      ...(item.supportsCheckIn || craneMeta.supportsCheckIn ? { supportsCheckIn: true } : {}),
      ...(item.supportsWarmup || craneMeta.supportsWarmup ? { supportsWarmup: true } : {}),
      ...(item.supportsQuotaProbe || craneMeta.supportsQuotaProbe ? { supportsQuotaProbe: true } : {}),
      installedAt: opts.now,
      updatedAt: opts.now,
    });
  }

  private async installAcpPlugin(
    item: CatalogPlugin,
    source: Extract<CatalogPlugin["source"], { type: "acp-registry" }>,
    opts: InstallPluginOptions & { fetch: typeof fetch; agents: string[]; now: number },
  ): Promise<InstalledPlugin> {
    const selected = selectAcpDistribution(source.distribution, {
      platform: opts.platform,
      arch: opts.arch,
      isMusl: opts.isMusl,
    });
    if (!selected) {
      throw new PluginInstallError(`ACP agent "${item.id}" has no distribution compatible with this platform`, 400);
    }

    const ver = source.version ?? item.version ?? "latest";
    const installDir = join(this.registry.pluginsDir, "acp", sanitizePkgSlug(item.id), sanitizePkgSlug(ver));

    if (selected.kind === "binary") {
      const target = selected.target;
      const bytes = await fetchBoundedBytes(target.archive, opts.fetch);
      if (target.sha256 && !verifySha256Hex(bytes, target.sha256)) {
        throw new PluginInstallError(`SHA-256 verification failed for ACP binary "${item.id}"`, 400);
      }
      const stagingDir = `${installDir}.staging-${process.pid}-${Date.now()}`;
      try {
        rmSync(stagingDir, { recursive: true, force: true });
        if (/\.zip(\?|$)/i.test(target.archive)) {
          extractZipBuffer(bytes, stagingDir);
        } else if (/\.tar\.gz(\?|$)|\.tgz(\?|$)/i.test(target.archive)) {
          extractTarGzBuffer(bytes, stagingDir, { stripComponents: 0, isGzipped: true });
        } else if (/\.tar(\?|$)/i.test(target.archive)) {
          extractTarGzBuffer(bytes, stagingDir, { stripComponents: 0, isGzipped: false });
        } else {
          // Single binary payload
          mkdirSync(stagingDir, { recursive: true, mode: 0o755 });
          const singleName = target.cmd.replace(/^\.\//, "").split(/[\\/]/).pop() || item.id;
          const outFile = assertInsideRoot(stagingDir, singleName);
          writeFileSync(outFile, bytes);
          if (process.platform !== "win32") {
            try { chmodSync(outFile, 0o755); } catch {}
          }
        }
        rmSync(installDir, { recursive: true, force: true });
        mkdirSync(dirname(installDir), { recursive: true, mode: 0o755 });
        cpSync(stagingDir, installDir, { recursive: true });
      } finally {
        rmSync(stagingDir, { recursive: true, force: true });
      }

      const binPath = findExecutableInDir(installDir, target.cmd);
      if (!binPath) {
        throw new PluginInstallError(`ACP binary "${target.cmd}" not found after extraction`, 500);
      }
      if (process.platform !== "win32") {
        try { chmodSync(binPath, 0o755); } catch {}
      }

      return this.registry.recordInstall({
        id: item.id,
        kind: "acp-agent",
        name: item.name,
        version: ver,
        enabled: true,
        installDir,
        command: binPath,
        args: target.args ?? [],
        ...(target.env ? { env: target.env } : {}),
        source,
        ...(target.sha256 ? { integrity: `sha256:${target.sha256}` } : {}),
        riskStatus: item.riskStatus,
        ...(item.riskNotice ? { riskNotice: item.riskNotice } : {}),
        egressAllow: [],
        agents: opts.agents,
        installedAt: opts.now,
        updatedAt: opts.now,
      });
    }

    // npx / uvx isolated descriptor mode
    mkdirSync(installDir, { recursive: true, mode: 0o755 });
    const pkgTarget = selected.target;
    const isNpx = selected.kind === "npx";
    const command = isNpx ? (process.platform === "win32" ? "npx.cmd" : "npx") : "uvx";
    const args = isNpx
      ? ["-y", pkgTarget.package, ...(pkgTarget.args ?? [])]
      : [pkgTarget.package, ...(pkgTarget.args ?? [])];
    const env: Record<string, string> = {
      ...(pkgTarget.env ?? {}),
      ...(isNpx ? { npm_config_cache: join(installDir, "npm-cache") } : { UV_CACHE_DIR: join(installDir, "uv-cache") }),
    };

    return this.registry.recordInstall({
      id: item.id,
      kind: "acp-agent",
      name: item.name,
      version: ver,
      enabled: true,
      installDir,
      command,
      args,
      env,
      source,
      riskStatus: item.riskStatus,
      ...(item.riskNotice ? { riskNotice: item.riskNotice } : {}),
      egressAllow: [],
      agents: opts.agents,
      installedAt: opts.now,
      updatedAt: opts.now,
    });
  }

  private async installGithubPack(
    item: CatalogPlugin,
    source: Extract<CatalogPlugin["source"], { type: "github" }>,
    opts: InstallPluginOptions & { fetch: typeof fetch; agents: string[]; now: number },
  ): Promise<InstalledPlugin> {
    const url = source.archiveUrl ?? `https://codeload.github.com/${source.repo}/tar.gz/${encodeURIComponent(source.commit)}`;
    const bytes = await fetchBoundedBytes(url, opts.fetch);
    if (!verifySha256Hex(bytes, source.sha256)) {
      throw new PluginInstallError(`SHA-256 verification failed for GitHub pack "${item.id}"`, 400);
    }

    const folderKind = item.kind === "skill-pack" ? "skills" : item.kind === "mcp-server" ? "mcp" : "packs";
    const installDir = join(this.registry.pluginsDir, folderKind, sanitizePkgSlug(item.id));
    const stagingDir = `${installDir}.staging-${process.pid}-${Date.now()}`;
    try {
      rmSync(stagingDir, { recursive: true, force: true });
      extractTarGzBuffer(bytes, stagingDir, { stripComponents: 1, isGzipped: true });
      const subRoot = source.subpath ? assertInsideRoot(stagingDir, normalize(source.subpath).replace(/\\/g, "/")) : stagingDir;
      if (!existsSync(subRoot)) {
        throw new PluginInstallError(`Subpath "${source.subpath}" missing in downloaded pack`, 400);
      }
      rmSync(installDir, { recursive: true, force: true });
      mkdirSync(dirname(installDir), { recursive: true, mode: 0o755 });
      cpSync(subRoot, installDir, { recursive: true });
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
    }

    const entryPath = resolveEntryFromPackageDir(installDir);
    return this.registry.recordInstall({
      id: item.id,
      kind: item.kind,
      name: item.name,
      version: source.commit.slice(0, 12),
      enabled: true,
      installDir,
      ...(entryPath ? { entryPath } : {}),
      source,
      integrity: `sha256:${source.sha256}`,
      riskStatus: item.riskStatus,
      egressAllow: item.permissions?.egressAllow ?? [],
      agents: opts.agents,
      installedAt: opts.now,
      updatedAt: opts.now,
    });
  }

  private async installLocalPack(
    item: CatalogPlugin,
    source: Extract<CatalogPlugin["source"], { type: "local" }>,
    opts: { agents: string[]; now: number },
  ): Promise<InstalledPlugin> {
    const srcPath = resolve(source.path);
    if (!existsSync(srcPath)) {
      throw new PluginInstallError(`Local plugin directory not found: ${srcPath}`, 404);
    }
    const installDir = join(this.registry.pluginsDir, "local", sanitizePkgSlug(item.id));
    rmSync(installDir, { recursive: true, force: true });
    mkdirSync(dirname(installDir), { recursive: true, mode: 0o755 });
    cpSync(srcPath, installDir, { recursive: true });
    const entryPath = resolveEntryFromPackageDir(installDir);
    const detectedKind = existsSync(join(installDir, "SKILL.md")) && item.kind === "provider-auth" ? "skill-pack" : item.kind;
    return this.registry.recordInstall({
      id: item.id,
      kind: detectedKind,
      name: item.name,
      version: item.version,
      enabled: true,
      installDir,
      ...(entryPath ? { entryPath } : {}),
      source,
      riskStatus: item.riskStatus,
      egressAllow: item.permissions?.egressAllow ?? [],
      agents: opts.agents,
      ...(item.supportsCheckIn ? { supportsCheckIn: true } : {}),
      ...(item.supportsWarmup ? { supportsWarmup: true } : {}),
      ...(item.supportsQuotaProbe ? { supportsQuotaProbe: true } : {}),
      installedAt: opts.now,
      updatedAt: opts.now,
    });
  }
}
