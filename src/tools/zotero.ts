import { createHash, randomBytes } from "node:crypto";
import { lookup as dnsLookup } from "node:dns";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, opendirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import type { Dir, Stats } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { looksSecret, redactDeep, redactText } from "../security/redact.ts";
import type { ToolContext, ToolSpec } from "../types.ts";
import { safePath } from "./workspace-path.ts";
import { CRANE_USER_AGENT } from "../version.ts";


const SKIP_DIRS = new Set([".git", "node_modules", ".crane", ".crane-quarantine"]);
const ZOTERO_DEFAULT_ENDPOINT = "http://127.0.0.1:23119";
const ZOTERO_TIMEOUT_MS = 2500;
const ZOTERO_MAX_RESPONSE_BYTES = 2_000_000;
const MAX_ENTRIES = 20_000;
const MAX_DEPTH = 64;
const MAX_BIB_BYTES = 2_000_000;
const MAX_CODE_FILES = 2000;
const MAX_CODE_FILE_BYTES = 5_000_000;
const MAX_SESSION_FILES = 50;
const MAX_SESSION_BYTES = 10_000_000;
const MAX_EXEC_LOG_EVENTS = 500;
const MAX_LEDGER_BYTES = 12_000_000;
const MAX_EVIDENCE_ITEMS = 500;
const MAX_QUOTE = 2000;
const MAX_CLAIM = 1000;
const MAX_SOURCE = 2048;
const HASH_RE = /^[a-f0-9]{64}$/;

export interface ZoteroItem {
  key: string;
  title: string;
  authors: string[];
  year: string | null;
  venue: string | null;
  doi: string | null;
  url: string | null;
  source: string;
}

const isRecord = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;

function assertWorkspaceSafe(workspace: string): string {
  const root = resolve(workspace);
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new Error("unsafe workspace");
  let ancestor = root;
  for (;;) {
    const ast = lstatSync(ancestor, { throwIfNoEntry: false });
    if (!ast || ast.isSymbolicLink()) throw new Error("unsafe workspace");
    const parent = resolve(ancestor, "..");
    if (parent === ancestor) break;
    ancestor = parent;
  }
  return root;
}

function assertPathAncestorsSafe(absPath: string, allowMissing = false): void {
  let ancestor = absPath;
  for (;;) {
    const st = allowMissing ? lstatSync(ancestor, { throwIfNoEntry: false }) : lstatSync(ancestor);
    if (st && st.isSymbolicLink()) throw new Error("unsafe symlink in path");
    const parent = resolve(ancestor, "..");
    if (parent === ancestor) break;
    ancestor = parent;
  }
}

function readSafeBytes(absPath: string, maxBytes: number, signal?: AbortSignal): { bytes: Buffer; stat: Stats } {
  signal?.throwIfAborted();
  assertPathAncestorsSafe(absPath, false);
  const before = lstatSync(absPath);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) throw new Error("target must be a regular file without links");
  if (before.size > maxBytes) throw new Error("file exceeds byte limit");
  let fd: number | undefined;
  try {
    fd = openSync(absPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || !sameFile(before, opened)) throw new Error("file changed or linked");
    assertPathAncestorsSafe(absPath, false);
    const bytes = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const n = readSync(fd, bytes, offset, Math.min(65_536, bytes.length - offset), offset);
      if (!n) break;
      offset += n;
    }
    if (offset !== bytes.length || !sameFile(opened, fstatSync(fd)) || !sameFile(opened, lstatSync(absPath)))
      throw new Error("file changed while reading");
    return { bytes, stat: opened };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function decodeUtf8Text(bytes: Buffer): string | null {
  if (bytes.some((b) => b === 0 || b < 9 || (b > 13 && b < 32))) return null;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return null; }
}

function hostPathsToScrub(ctx: Pick<ToolContext, "workspace" | "memory">): string[] {
  const candidates = [
    resolve(ctx.workspace),
    typeof ctx.memory?.dir === "string" ? resolve(ctx.memory.dir) : "",
    homedir(),
  ].filter(Boolean);
  const out = new Set<string>();
  for (const p of candidates) {
    out.add(p);
    out.add(p.replace(/\\/g, "/"));
    out.add(p.replace(/\//g, "\\"));
  }
  return [...out].sort((a, b) => b.length - a.length);
}

function sanitizeText(raw: string, paths: string[], max = 400): string {
  let out = raw;
  for (const p of paths) {
    if (p && out.includes(p)) out = out.split(p).join("[workspace]");
  }
  out = redactText(out);
  return out.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function cleanField(v: unknown, paths: string[], max = 500): string {
  if (typeof v !== "string") return "";
  let s = v.replace(/\s+/g, " ").trim();
  if (!s) return "";
  for (const p of paths) if (p && s.includes(p)) s = s.split(p).join("[path]");
  if (looksSecret(s)) return "[redacted]";
  return s.replace(/[\x00-\x1f\x7f]/g, "?").slice(0, max);
}

function cleanUrl(v: unknown): string | null {
  if (typeof v !== "string" || !v.trim()) return null;
  const raw = v.trim();
  if (!/^https?:\/\//i.test(raw) || /[\s\\]/.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (u.username || u.password) return null;
    for (const k of u.searchParams.keys()) {
      if (/(?:token|secret|password|passwd|credential|signature|authorization|api[-_]?key|^key$|^auth$|^sig$|^code$|^ticket$)/i.test(k))
        return null;
    }
    u.hash = "";
    const href = u.href;
    return looksSecret(href) ? null : href.slice(0, 1000);
  } catch { return null; }
}

function extractYear(v: unknown): string | null {
  if (typeof v === "number" && Number.isInteger(v) && v >= 1000 && v <= 2999) return String(v);
  if (typeof v !== "string") return null;
  const m = /\b(1\d{3}|20\d{2})\b/.exec(v);
  return m ? m[1] : null;
}

function validateZoteroEndpoint(raw: unknown): URL {
  const input = raw === undefined ? ZOTERO_DEFAULT_ENDPOINT : raw;
  if (typeof input !== "string" || !input.trim() || input.length > 500 || /[\s\0]/.test(input))
    throw new Error("endpointUrl must be a valid loopback http:// URL");
  let url: URL;
  try { url = new URL(input); } catch { throw new Error("invalid endpointUrl"); }
  if (url.protocol !== "http:") throw new Error("endpointUrl must use http://");
  if (url.username || url.password) throw new Error("endpointUrl must not contain credentials");
  const host = url.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost")
    throw new Error("endpointUrl is restricted to loopback (127.0.0.1 or localhost)");
  if (url.pathname === "" || url.pathname === "/") url.pathname = "/api/users/0/items";
  url.hash = "";
  return url;
}

function isLoopbackResolved(ip: string): boolean {
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function loopbackLookup(hostname: string, options: any, cb: any) {
  if (hostname === "127.0.0.1") {
    if (options?.all) return cb(null, [{ address: "127.0.0.1", family: 4 }]);
    return cb(null, "127.0.0.1", 4);
  }
  dnsLookup(hostname, { ...options, all: true }, (err, addrs: any) => {
    if (err) return cb(err);
    const list = (addrs as { address: string; family: number }[]).filter((a) => isLoopbackResolved(a.address));
    if (!list.length) return cb(new Error("non-loopback resolution blocked"));
    if (options?.all) cb(null, list);
    else cb(null, list[0].address, list[0].family);
  });
}

async function fetchZoteroDesktop(endpoint: URL, ctx: ToolContext): Promise<{ status: "connected" | "offline"; items: ZoteroItem[] }> {
  ctx.signal?.throwIfAborted();
  if (ctx.net?.egress?.mode === "none") return { status: "offline", items: [] };
  const paths = hostPathsToScrub(ctx);

  return new Promise((resolveDone, rejectDone) => {
    const ac = new AbortController();
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onCallerAbort = () => {
      ac.abort(ctx.signal?.reason);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectDone(Object.assign(new Error("cancelled"), { name: "AbortError" }));
      }
    };
    const failSoft = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onCallerAbort);
      resolveDone({ status: "offline", items: [] });
    };

    ctx.signal?.addEventListener("abort", onCallerAbort, { once: true });
    if (ctx.signal?.aborted) { onCallerAbort(); return; }

    timer = setTimeout(() => { ac.abort(); failSoft(); }, ZOTERO_TIMEOUT_MS);

    try {
      const req = httpRequest(endpoint, {
        method: "GET",
        headers: { accept: "application/json", "user-agent": CRANE_USER_AGENT },
        lookup: loopbackLookup as any,
        signal: ac.signal,
        timeout: ZOTERO_TIMEOUT_MS,
      }, (res) => {
        const code = res.statusCode ?? 0;
        if (code < 200 || code >= 300) {
          res.resume();
          failSoft();
          return;
        }
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > ZOTERO_MAX_RESPONSE_BYTES) {
            res.destroy();
            failSoft();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ctx.signal?.removeEventListener("abort", onCallerAbort);
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const rawList = Array.isArray(parsed) ? parsed : isRecord(parsed) && Array.isArray(parsed.items) ? parsed.items : null;
            if (!rawList) { resolveDone({ status: "offline", items: [] }); return; }
            const items: ZoteroItem[] = [];
            for (const entry of rawList) {
              if (!isRecord(entry)) continue;
              const d = isRecord(entry.data) ? entry.data : entry;
              if (d.itemType === "attachment" || d.itemType === "note" || d.itemType === "annotation") continue;
              const title = cleanField(d.title, paths, 500);
              if (!title) continue;
              const authors: string[] = [];
              const creators = Array.isArray(d.creators) ? d.creators : Array.isArray(d.authors) ? d.authors : Array.isArray(d.author) ? d.author : [];
              for (const c of creators) {
                if (typeof c === "string") {
                  const s = cleanField(c, paths, 160);
                  if (s) authors.push(s);
                } else if (isRecord(c)) {
                  if (c.creatorType && c.creatorType !== "author" && creators.some((x: any) => x?.creatorType === "author")) continue;
                  const full = c.name ?? c.literal ?? [c.firstName ?? c.given, c.lastName ?? c.family].filter(Boolean).join(" ");
                  const s = cleanField(full, paths, 160);
                  if (s) authors.push(s);
                }
              }
              if (!authors.length && typeof d.author === "string") {
                for (const part of d.author.split(/\s+and\s+/i)) {
                  const s = cleanField(part, paths, 160);
                  if (s) authors.push(s);
                }
              }
              const key = cleanField(String(entry.key ?? d.key ?? d.id ?? ""), paths, 128) || `zotero-${items.length + 1}`;
              const venue = cleanField(d.publicationTitle || d.proceedingsTitle || d.bookTitle || d.conferenceName || d.journalAbbreviation || d.venue || d.publisher || "", paths, 300) || null;
              const doi = cleanField(d.DOI ?? d.doi ?? "", paths, 200) || null;
              const url = cleanUrl(d.url ?? d.URL);
              items.push({
                key,
                title,
                authors,
                year: extractYear(d.year ?? d.date),
                venue,
                doi,
                url,
                source: "zotero-desktop",
              });
            }
            resolveDone({ status: "connected", items });
          } catch {
            resolveDone({ status: "offline", items: [] });
          }
        });
        res.on("error", failSoft);
      });
      req.on("timeout", () => { req.destroy(); failSoft(); });
      req.on("error", failSoft);
      req.end();
    } catch {
      failSoft();
    }
  });
}

function stripBibBraces(s: string): string {
  return s.replace(/[{}]/g, "").replace(/\s+/g, " ").trim();
}

function normalizeBibAuthor(raw: string): string {
  const cleaned = stripBibBraces(raw);
  const commaParts = cleaned.split(",");
  if (commaParts.length === 2) {
    const last = commaParts[0].trim();
    const first = commaParts[1].trim();
    if (first && last) return `${first} ${last}`;
  }
  return cleaned;
}

function parseBibtex(text: string, relPath: string, paths: string[]): ZoteroItem[] {
  const items: ZoteroItem[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    while (i < len && text[i] !== "@") {
      if (text[i] === "%") {
        const nl = text.indexOf("\n", i);
        i = nl < 0 ? len : nl + 1;
      } else i++;
    }
    if (i >= len) break;
    i++;
    let typeEnd = i;
    while (typeEnd < len && /[a-zA-Z]/.test(text[typeEnd])) typeEnd++;
    const entryType = text.slice(i, typeEnd).toLowerCase();
    i = typeEnd;
    while (i < len && /\s/.test(text[i])) i++;
    if (i >= len || (text[i] !== "{" && text[i] !== "(")) continue;
    const openCh = text[i];
    const closeCh = openCh === "{" ? "}" : ")";
    i++;
    const bodyStart = i;
    let braceDepth = openCh === "{" ? 1 : 0;
    let parenDepth = openCh === "(" ? 1 : 0;
    let inQuotes = false;
    while (i < len) {
      const ch = text[i];
      if (ch === "\\") { i += 2; continue; }
      if (ch === '"' && ((openCh === "{" && braceDepth === 1) || (openCh === "(" && braceDepth === 0 && parenDepth === 1))) {
        inQuotes = !inQuotes;
        i++;
        continue;
      }
      if (!inQuotes) {
        if (ch === "{") braceDepth++;
        else if (ch === "}") {
          braceDepth--;
          if (openCh === "{" && braceDepth === 0) break;
        } else if (openCh === "(" && braceDepth === 0) {
          if (ch === "(") parenDepth++;
          else if (ch === ")") {
            parenDepth--;
            if (parenDepth === 0) break;
          }
        }
      }
      i++;
    }
    const body = text.slice(bodyStart, i);
    if (i < len && text[i] === closeCh) i++;
    if (!entryType || entryType === "comment" || entryType === "preamble" || entryType === "string") continue;

    const commaIdx = body.indexOf(",");
    if (commaIdx < 0) continue;
    const key = cleanField(body.slice(0, commaIdx), paths, 128);
    const fieldsRaw = body.slice(commaIdx + 1);
    const fields: Record<string, string> = {};

    let p = 0;
    const flen = fieldsRaw.length;
    while (p < flen) {
      while (p < flen && /[\s,]/.test(fieldsRaw[p])) p++;
      if (p >= flen) break;
      const nameStart = p;
      while (p < flen && /[a-zA-Z0-9_:-]/.test(fieldsRaw[p])) p++;
      const fieldName = fieldsRaw.slice(nameStart, p).toLowerCase();
      while (p < flen && /\s/.test(fieldsRaw[p])) p++;
      if (fieldsRaw[p] !== "=") {
        while (p < flen && fieldsRaw[p] !== ",") p++;
        continue;
      }
      p++;
      const segments: string[] = [];
      for (;;) {
        while (p < flen && /\s/.test(fieldsRaw[p])) p++;
        if (p >= flen) break;
        if (fieldsRaw[p] === "{") {
          p++;
          const vStart = p;
          let bd = 1;
          while (p < flen && bd > 0) {
            if (fieldsRaw[p] === "\\") { p += 2; continue; }
            if (fieldsRaw[p] === "{") bd++;
            else if (fieldsRaw[p] === "}") bd--;
            if (bd > 0) p++;
          }
          segments.push(fieldsRaw.slice(vStart, p));
          if (fieldsRaw[p] === "}") p++;
        } else if (fieldsRaw[p] === '"') {
          p++;
          const vStart = p;
          let bd = 0;
          while (p < flen) {
            if (fieldsRaw[p] === "\\") { p += 2; continue; }
            if (fieldsRaw[p] === "{") bd++;
            else if (fieldsRaw[p] === "}" && bd > 0) bd--;
            else if (fieldsRaw[p] === '"' && bd === 0) break;
            p++;
          }
          segments.push(fieldsRaw.slice(vStart, p));
          if (fieldsRaw[p] === '"') p++;
        } else {
          const vStart = p;
          while (p < flen && !/[\s,#}]/.test(fieldsRaw[p])) p++;
          segments.push(fieldsRaw.slice(vStart, p));
        }
        while (p < flen && /\s/.test(fieldsRaw[p])) p++;
        if (fieldsRaw[p] === "#") { p++; continue; }
        break;
      }
      if (fieldName) fields[fieldName] = stripBibBraces(segments.join(" "));
    }

    const title = cleanField(fields.title ?? "", paths, 500);
    if (!title && !key) continue;
    const rawAuthors = fields.author ?? fields.editor ?? "";
    const authors = rawAuthors
      ? rawAuthors.split(/\s+and\s+/i).map((a) => cleanField(normalizeBibAuthor(a), paths, 160)).filter(Boolean)
      : [];
    const venue = cleanField(fields.journal || fields.booktitle || fields.venue || fields.publisher || fields.series || fields.school || fields.institution || "", paths, 300) || null;
    const doi = cleanField(fields.doi ?? "", paths, 200) || null;
    const url = cleanUrl(fields.url);
    items.push({
      key: key || `bib-${items.length + 1}`,
      title: title || key,
      authors,
      year: extractYear(fields.year ?? fields.date),
      venue,
      doi,
      url,
      source: cleanField(relPath, paths, 240),
    });
  }
  return items;
}

function parseCslJson(text: string, relPath: string, paths: string[]): ZoteroItem[] {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return []; }
  const arr = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.items)
      ? parsed.items
      : isRecord(parsed) && Array.isArray(parsed.references)
        ? parsed.references
        : null;
  if (!arr) return [];
  const items: ZoteroItem[] = [];
  for (const row of arr) {
    if (!isRecord(row)) continue;
    const title = cleanField(row.title ?? "", paths, 500);
    const rawKey = String(row.id ?? row.key ?? row["citation-key"] ?? "");
    const key = cleanField(rawKey, paths, 128) || `csl-${items.length + 1}`;
    if (!title && !rawKey) continue;
    const rawAuthors = Array.isArray(row.author) ? row.author : Array.isArray(row.authors) ? row.authors : [];
    const authors: string[] = [];
    for (const a of rawAuthors) {
      if (typeof a === "string") {
        const s = cleanField(a, paths, 160);
        if (s) authors.push(s);
      } else if (isRecord(a)) {
        const full = a.literal ?? a.name ?? [a.given ?? a.firstName, a.family ?? a.lastName].filter(Boolean).join(" ");
        const s = cleanField(full, paths, 160);
        if (s) authors.push(s);
      }
    }
    const issuedPart = isRecord(row.issued) && Array.isArray(row.issued["date-parts"]) && Array.isArray(row.issued["date-parts"][0])
      ? row.issued["date-parts"][0][0]
      : undefined;
    const year = extractYear(issuedPart ?? (isRecord(row.issued) ? row.issued.year : undefined) ?? row.year ?? row.date);
    const venue = cleanField(row["container-title"] || row["event-title"] || row.journal || row.venue || row.publisher || "", paths, 300) || null;
    const doi = cleanField(row.DOI ?? row.doi ?? "", paths, 200) || null;
    const url = cleanUrl(row.URL ?? row.url);
    items.push({
      key,
      title: title || key,
      authors,
      year,
      venue,
      doi,
      url,
      source: cleanField(relPath, paths, 240),
    });
  }
  return items;
}

async function scanWorkspaceBibliography(ctx: ToolContext): Promise<ZoteroItem[]> {
  const root = assertWorkspaceSafe(ctx.workspace);
  const paths = hostPathsToScrub(ctx);
  const items: ZoteroItem[] = [];
  const stack: { path: string; dir: Dir; depth: number }[] = [];
  let visited = 0;

  const visit = (path: string, depth: number) => {
    ctx.signal?.throwIfAborted();
    if (visited >= MAX_ENTRIES) return;
    visited++;
    let st: Stats;
    try { st = lstatSync(path); } catch { return; }
    if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) return;
    if (st.isDirectory()) {
      try { assertPathAncestorsSafe(path, false); } catch { return; }
      if (depth >= MAX_DEPTH) return;
      try { stack.push({ path, dir: opendirSync(path), depth }); } catch {}
    } else if (st.isFile()) {
      const lower = basename(path).toLowerCase();
      const isBib = lower.endsWith(".bib");
      const isCsl = lower.endsWith(".csl.json") || lower === "references.json";
      if (!isBib && !isCsl) return;
      try {
        const { bytes } = readSafeBytes(path, MAX_BIB_BYTES, ctx.signal);
        const text = decodeUtf8Text(bytes);
        if (!text) return;
        const rel = relative(root, path).split(sep).join("/");
        items.push(...(isBib ? parseBibtex(text, rel, paths) : parseCslJson(text, rel, paths)));
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.name === "AbortError") throw err;
      }
    }
  };

  try {
    stack.push({ path: root, dir: opendirSync(root), depth: 0 });
    while (stack.length) {
      ctx.signal?.throwIfAborted();
      if (visited >= MAX_ENTRIES) break;
      await yieldTurn();
      ctx.signal?.throwIfAborted();
      const top = stack.at(-1)!;
      let entry;
      try {
        const st = lstatSync(top.path);
        if (st.isSymbolicLink() || !st.isDirectory()) { top.dir.closeSync(); stack.pop(); continue; }
        entry = top.dir.readSync();
      } catch {
        try { top.dir.closeSync(); } catch {}
        stack.pop(); continue;
      }
      if (!entry) { top.dir.closeSync(); stack.pop(); continue; }
      if (SKIP_DIRS.has(entry.name.toLowerCase())) { visited++; continue; }
      visit(join(top.path, entry.name), top.depth + 1);
    }
  } finally {
    for (const { dir } of stack) { try { dir.closeSync(); } catch {} }
  }
  return items;
}

function matchesQuery(item: ZoteroItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const hay = [item.key, item.title, ...item.authors, item.venue ?? "", item.doi ?? "", item.year ?? ""].join(" ").toLowerCase();
  const tokens = q.split(/\s+/).filter(Boolean);
  return tokens.every((tok) => hay.includes(tok));
}

export const zotero_search: ToolSpec = {
  name: "zotero_search",
  description: "Search local Zotero Desktop connector (loopback 127.0.0.1:23119 only; fail-soft when offline) and workspace .bib / .csl.json / references.json files. Returns bibliographic metadata without leaking credentials or host paths.",
  risk: "read",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string", maxLength: 500 },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      endpointUrl: { type: "string", maxLength: 500 },
    },
  },
  async run(args, ctx) {
    if (!isRecord(args)) throw new Error("arguments must be an object");
    const allowed = new Set(["query", "limit", "endpointUrl"]);
    if (Object.keys(args).some((k) => !allowed.has(k))) throw new Error("unknown zotero_search option");
    const query = args.query === undefined ? "" : args.query;
    if (typeof query !== "string" || query.length > 500 || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(query))
      throw new Error("query must be a string of at most 500 characters");
    const limit = args.limit === undefined ? 20 : args.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new Error("limit must be an integer between 1 and 100");
    const endpoint = validateZoteroEndpoint(args.endpointUrl);
    endpoint.searchParams.set("format", "json");
    endpoint.searchParams.set("limit", String(limit));
    if (query.trim()) endpoint.searchParams.set("q", query.trim());

    const [desktop, localItems] = await Promise.all([
      fetchZoteroDesktop(endpoint, ctx),
      scanWorkspaceBibliography(ctx),
    ]);
    const filteredLocal = localItems.filter((item) => matchesQuery(item, query));
    const merged: ZoteroItem[] = [];
    const seen = new Set<string>();
    for (const item of [...desktop.items, ...filteredLocal]) {
      const sig = `${item.source}::${item.key}::${item.title.toLowerCase()}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      merged.push(item);
      if (merged.length >= limit) break;
    }

    return JSON.stringify({
      tool: "zotero_search",
      zoteroDesktopStatus: desktop.status,
      items: merged,
    });
  },
};

function isSecretFilename(relPath: string): boolean {
  const parts = relPath.split("/");
  const base = (parts.at(-1) ?? "").toLowerCase();
  if (base === ".env" || base.startsWith(".env.") || base.endsWith(".env")) return true;
  if ([".pem", ".key", ".p12", ".pfx", ".jks", ".kdbx"].some((ext) => base.endsWith(ext))) return true;
  if (["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", ".npmrc", ".pypirc", ".netrc"].includes(base)) return true;
  if (/^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:$|\.(?!pub$))/i.test(base)) return true;
  return parts.some((seg) => /(?:^|[._-])(secret|secrets|credential|credentials|password|passwd|private[_-]?key)(?:$|[._-])/i.test(seg));
}

function validateOutputRelPath(ctx: ToolContext, raw: unknown): { abs: string; rel: string } {
  const value = raw === undefined ? "provenance.json" : raw;
  if (typeof value !== "string" || !value.trim() || value.length > 500 || /[\0\r\n]/.test(value))
    throw new Error("outputPath must be a valid workspace-relative path");
  const forward = value.replace(/\\/g, "/");
  if (isAbsolute(forward) || win32.isAbsolute(forward) || forward.includes(":"))
    throw new Error("outputPath must be workspace-relative");
  assertWorkspaceSafe(ctx.workspace);
  const abs = safePath(ctx, value);
  assertPathAncestorsSafe(abs, true);
  const root = resolve(ctx.workspace);
  const rel = relative(root, abs).split(sep).join("/");
  if (!rel || rel === "." || rel === ".." || rel.startsWith("../") || isAbsolute(rel))
    throw new Error("outputPath escapes workspace or names root");
  if (rel.split("/").some((part) => SKIP_DIRS.has(part.toLowerCase())))
    throw new Error("outputPath cannot point inside a protected directory");
  const existing = lstatSync(abs, { throwIfNoEntry: false });
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1))
    throw new Error("outputPath must not target a directory, symlink, or hardlink");
  return { abs, rel };
}

function collectSessionLogs(ctx: ToolContext, includeExecutionLog: boolean, paths: string[]) {
  const memDir = typeof ctx.memory?.dir === "string" && ctx.memory.dir ? ctx.memory.dir : null;
  const sessionsMeta: { sessionId: string; turnCount: number; messageCount: number; toolCallCount: number; firstUserTopic?: string; lastTimestamp?: string }[] = [];
  const execEvents: { sessionId: string; turn: number; ts: string | null; type: string; tool?: string; ok?: boolean; status?: string; kind?: string; text?: string }[] = [];
  let totalTurns = 0;
  let totalMessages = 0;

  if (memDir) {
    const sessionsDir = join(resolve(memDir), "sessions");
    const dirStat = lstatSync(sessionsDir, { throwIfNoEntry: false });
    if (dirStat && !dirStat.isSymbolicLink() && dirStat.isDirectory()) {
      const files: string[] = [];
      const dir = opendirSync(sessionsDir);
      try {
        for (;;) {
          const entry = dir.readSync();
          if (!entry) break;
          if (!entry.name.endsWith(".jsonl") || !/^[\w.-]+$/.test(entry.name)) continue;
          files.push(entry.name);
          if (files.length >= MAX_SESSION_FILES) break;
        }
      } finally { dir.closeSync(); }
      files.sort();
      for (const name of files) {
        ctx.signal?.throwIfAborted();
        const fileAbs = join(sessionsDir, name);
        let rawText: string | null = null;
        try {
          const { bytes } = readSafeBytes(fileAbs, MAX_SESSION_BYTES, ctx.signal);
          rawText = decodeUtf8Text(bytes);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.name === "AbortError") throw err;
          continue;
        }
        if (!rawText) continue;
        const sessionId = name.replace(/\.jsonl$/, "");
        let turnCount = 0;
        let messageCount = 0;
        let toolCallCount = 0;
        let firstUserTopic: string | undefined;
        let lastTs: number | undefined;
        for (const line of rawText.split("\n")) {
          if (!line.trim()) continue;
          let ev: any;
          try { ev = JSON.parse(line); } catch { continue; }
          if (!isRecord(ev) || typeof ev.type !== "string") continue;
          if (typeof ev.ts === "number" && Number.isFinite(ev.ts)) lastTs = ev.ts;
          if (ev.type === "user") {
            turnCount++;
            messageCount++;
            if (firstUserTopic === undefined && typeof ev.text === "string" && ev.text.trim()) {
              firstUserTopic = sanitizeText(ev.text, paths, 120);
            }
          } else if (ev.type === "assistant") {
            messageCount++;
          } else if (ev.type === "tool_call") {
            toolCallCount++;
            if (includeExecutionLog && execEvents.length < MAX_EXEC_LOG_EVENTS) {
              execEvents.push({
                sessionId,
                turn: Number.isInteger(ev.turn) ? ev.turn : 0,
                ts: typeof ev.ts === "number" && Number.isFinite(ev.ts) ? new Date(ev.ts).toISOString() : null,
                type: "tool_call",
                tool: typeof ev.call?.name === "string" ? ev.call.name.slice(0, 100) : undefined,
              });
            }
          } else if (ev.type === "tool_result" && includeExecutionLog && execEvents.length < MAX_EXEC_LOG_EVENTS) {
            execEvents.push({
              sessionId,
              turn: Number.isInteger(ev.turn) ? ev.turn : 0,
              ts: typeof ev.ts === "number" && Number.isFinite(ev.ts) ? new Date(ev.ts).toISOString() : null,
              type: "tool_result",
              tool: typeof ev.name === "string" ? ev.name.slice(0, 100) : undefined,
              ok: Boolean(ev.ok),
            });
          } else if ((ev.type === "checkpoint" || ev.type === "done" || ev.type === "error") && includeExecutionLog && execEvents.length < MAX_EXEC_LOG_EVENTS) {
            execEvents.push({
              sessionId,
              turn: Number.isInteger(ev.turn) ? ev.turn : 0,
              ts: typeof ev.ts === "number" && Number.isFinite(ev.ts) ? new Date(ev.ts).toISOString() : null,
              type: ev.type,
              ...(ev.type === "checkpoint" ? { kind: String(ev.kind ?? ""), tool: typeof ev.tool === "string" ? ev.tool.slice(0, 100) : undefined } : {}),
              ...(ev.type === "done" ? { status: String(ev.status ?? "") } : {}),
              ...(ev.type === "error" ? { text: sanitizeText(String(ev.text ?? ""), paths, 200) } : {}),
            });
          }
        }
        totalTurns += turnCount;
        totalMessages += messageCount;
        sessionsMeta.push({
          sessionId,
          turnCount,
          messageCount,
          toolCallCount,
          ...(firstUserTopic ? { firstUserTopic } : {}),
          ...(lastTs !== undefined ? { lastTimestamp: new Date(lastTs).toISOString() } : {}),
        });
      }
    }
  }

  return {
    messagesSummary: redactDeep({
      roleId: sanitizeText(ctx.roleId, paths, 128),
      sessionCount: sessionsMeta.length,
      totalTurns,
      totalMessages,
      ...(ctx.session ? { activeMode: ctx.session.mode(), todoCount: ctx.session.todo().length } : {}),
      sessions: sessionsMeta,
    }),
    executionLog: includeExecutionLog
      ? { included: true, events: redactDeep(execEvents) }
      : { included: false, events: [] },
  };
}

async function collectTrackedCode(ctx: ToolContext, outputRel: string, paths: string[]) {
  const root = assertWorkspaceSafe(ctx.workspace);
  const code: { path: string; sha256: string; sizeBytes: number }[] = [];
  const stack: { path: string; dir: Dir; depth: number }[] = [];
  let visited = 0;

  const visit = (path: string, depth: number) => {
    ctx.signal?.throwIfAborted();
    if (visited >= MAX_ENTRIES || code.length >= MAX_CODE_FILES) return;
    visited++;
    let st: Stats;
    try { st = lstatSync(path); } catch { return; }
    if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) return;
    if (st.isDirectory()) {
      try { assertPathAncestorsSafe(path, false); } catch { return; }
      if (depth >= MAX_DEPTH) return;
      try { stack.push({ path, dir: opendirSync(path), depth }); } catch {}
    } else if (st.isFile()) {
      const rel = relative(root, path).split(sep).join("/");
      if (rel === outputRel || isSecretFilename(rel) || looksSecret(rel)) return;
      if (st.size > MAX_CODE_FILE_BYTES) return;
      try {
        const { bytes, stat } = readSafeBytes(path, MAX_CODE_FILE_BYTES, ctx.signal);
        const text = decodeUtf8Text(bytes);
        if (text !== null && looksSecret(text)) return;
        code.push({ path: sanitizeText(rel, paths, 400), sha256: sha256(bytes), sizeBytes: stat.size });
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.name === "AbortError") throw err;
      }
    }
  };

  try {
    stack.push({ path: root, dir: opendirSync(root), depth: 0 });
    while (stack.length) {
      ctx.signal?.throwIfAborted();
      if (visited >= MAX_ENTRIES || code.length >= MAX_CODE_FILES) break;
      await yieldTurn();
      ctx.signal?.throwIfAborted();
      const top = stack.at(-1)!;
      let entry;
      try {
        const st = lstatSync(top.path);
        if (st.isSymbolicLink() || !st.isDirectory()) { top.dir.closeSync(); stack.pop(); continue; }
        entry = top.dir.readSync();
      } catch {
        try { top.dir.closeSync(); } catch {}
        stack.pop(); continue;
      }
      if (!entry) { top.dir.closeSync(); stack.pop(); continue; }
      if (SKIP_DIRS.has(entry.name.toLowerCase())) { visited++; continue; }
      visit(join(top.path, entry.name), top.depth + 1);
    }
  } finally {
    for (const { dir } of stack) { try { dir.closeSync(); } catch {} }
  }
  code.sort((a, b) => a.path.localeCompare(b.path));
  return code;
}

function evidenceItemId(item: Record<string, any>): string {
  return "ev_" + sha256(JSON.stringify([item.sourceType, item.source, item.format, item.contentHash, item.quoteHash, item.claim ?? null]));
}

function inspectEvidenceLedger(ctx: ToolContext, paths: string[]) {
  const memDir = typeof ctx.memory?.dir === "string" && ctx.memory.dir ? ctx.memory.dir : null;
  if (!memDir) {
    return { status: "absent", evidencePresent: false, itemCount: 0, integrityValid: null, issues: [] as string[] };
  }
  const ledgerAbs = join(resolve(memDir), "evidence.json");
  try { assertPathAncestorsSafe(ledgerAbs, true); }
  catch {
    return { status: "integrity_failed", evidencePresent: true, itemCount: 0, integrityValid: false, issues: ["unsafe_ledger_link"] };
  }
  const st = lstatSync(ledgerAbs, { throwIfNoEntry: false });
  if (!st) {
    return { status: "absent", evidencePresent: false, itemCount: 0, integrityValid: null, issues: [] as string[] };
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    return { status: "integrity_failed", evidencePresent: true, itemCount: 0, integrityValid: false, issues: ["unsafe_ledger_link"] };
  }

  let rawBytes: Buffer;
  let text: string | null;
  try {
    rawBytes = readSafeBytes(ledgerAbs, MAX_LEDGER_BYTES, ctx.signal).bytes;
    text = decodeUtf8Text(rawBytes);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.name === "AbortError") throw err;
    return { status: "integrity_failed", evidencePresent: true, itemCount: 0, integrityValid: false, issues: ["ledger_unreadable"] };
  }
  if (text === null) {
    return { status: "integrity_failed", evidencePresent: true, itemCount: 0, integrityValid: false, issues: ["ledger_non_utf8"] };
  }

  const ledgerSha256 = sha256(rawBytes);
  let data: unknown;
  try { data = JSON.parse(text); }
  catch {
    return { status: "integrity_failed", evidencePresent: true, itemCount: 0, integrityValid: false, ledgerSha256, issues: ["corrupt_json"] };
  }

  const issues = new Set<string>();
  if (!isRecord(data)) {
    return { status: "integrity_failed", evidencePresent: true, itemCount: 0, integrityValid: false, ledgerSha256, issues: ["invalid_ledger_shape"] };
  }
  const allowedTop = ["version", "roleId", "workspace", "items"];
  if (Object.keys(data).some((k) => !allowedTop.includes(k))) issues.add("unsupported_ledger_fields");
  if (data.version !== 1) issues.add("unsupported_ledger_version");
  if (data.roleId !== ctx.roleId || typeof data.workspace !== "string" || resolve(data.workspace) !== resolve(ctx.workspace))
    issues.add("ownership_mismatch");
  if (!Array.isArray(data.items) || data.items.length > MAX_EVIDENCE_ITEMS) {
    issues.add("invalid_items_list");
    return {
      status: "integrity_failed",
      evidencePresent: true,
      itemCount: Array.isArray(data.items) ? data.items.length : 0,
      integrityValid: false,
      ledgerSha256,
      issues: [...issues],
    };
  }

  const seenIds = new Set<string>();
  const itemAllowed = ["id", "sourceType", "source", "retrievedAt", "contentHash", "quoteHash", "quote", "claim", "format"];
  const itemsSummary: Record<string, unknown>[] = [];
  let validItems = 0;
  let invalidItems = 0;

  for (const row of data.items) {
    const itemIssues: string[] = [];
    if (!isRecord(row) || Object.keys(row).some((k) => !itemAllowed.includes(k))) {
      invalidItems++;
      issues.add("invalid_item_shape");
      continue;
    }
    if (typeof row.quote !== "string" || !row.quote.trim() || row.quote.length > MAX_QUOTE || /\bcrd_[A-Za-z0-9_-]+/.test(row.quote) || looksSecret(row.quote))
      itemIssues.push("invalid_quote");
    if (row.claim !== undefined && (typeof row.claim !== "string" || !row.claim.trim() || row.claim.length > MAX_CLAIM || looksSecret(row.claim)))
      itemIssues.push("invalid_claim");
    if (typeof row.contentHash !== "string" || !HASH_RE.test(row.contentHash))
      itemIssues.push("invalid_content_hash");
    if (typeof row.quoteHash !== "string" || !HASH_RE.test(row.quoteHash) || (typeof row.quote === "string" && row.quoteHash !== sha256(row.quote)))
      itemIssues.push("quote_hash_mismatch");
    if (typeof row.retrievedAt !== "string" || Number.isNaN(Date.parse(row.retrievedAt)) || new Date(row.retrievedAt).toISOString() !== row.retrievedAt)
      itemIssues.push("invalid_timestamp");
    if (row.sourceType !== "local" && row.sourceType !== "url")
      itemIssues.push("invalid_source_type");
    if (typeof row.source !== "string" || !row.source.trim() || row.source.length > MAX_SOURCE)
      itemIssues.push("invalid_source");
    if (row.sourceType === "local" && row.format !== "utf8")
      itemIssues.push("invalid_local_format");
    if (row.sourceType === "url" && !["utf8", "html-text-v1"].includes(String(row.format)))
      itemIssues.push("invalid_url_format");
    if (typeof row.id !== "string" || row.id !== evidenceItemId(row))
      itemIssues.push("id_hash_mismatch");
    if (typeof row.id === "string") {
      if (seenIds.has(row.id)) itemIssues.push("duplicate_id");
      seenIds.add(row.id);
    }

    let localSourceStatus: string | undefined;
    if (row.sourceType === "local" && typeof row.source === "string") {
      const normalized = row.source.replace(/\\/g, "/");
      const abs = resolve(ctx.workspace, normalized);
      const rel = relative(resolve(ctx.workspace), abs);
      if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || normalized.includes(":")) {
        itemIssues.push("invalid_local_path");
      } else {
        const ls = lstatSync(abs, { throwIfNoEntry: false });
        if (!ls) localSourceStatus = "missing";
        else if (ls.isSymbolicLink() || !ls.isFile() || ls.nlink !== 1) localSourceStatus = "unavailable";
        else {
          try {
            const { bytes } = readSafeBytes(abs, 1_000_000, ctx.signal);
            const raw = decodeUtf8Text(bytes);
            if (raw === null) localSourceStatus = "unavailable";
            else localSourceStatus = sha256(raw) === row.contentHash ? "unchanged" : "changed";
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.name === "AbortError") throw err;
            localSourceStatus = "unavailable";
          }
        }
      }
    }

    for (const code of itemIssues) issues.add(code);
    const itemOk = itemIssues.length === 0;
    if (itemOk) validItems++;
    else invalidItems++;

    itemsSummary.push({
      id: typeof row.id === "string" ? cleanField(row.id, paths, 100) : "invalid",
      sourceType: row.sourceType === "local" || row.sourceType === "url" ? row.sourceType : "unknown",
      source: typeof row.source === "string" ? (row.sourceType === "url" ? (cleanUrl(row.source) ?? "[redacted-url]") : cleanField(row.source, paths, 240)) : "invalid",
      contentHash: typeof row.contentHash === "string" && HASH_RE.test(row.contentHash) ? row.contentHash : null,
      quoteHash: typeof row.quoteHash === "string" && HASH_RE.test(row.quoteHash) ? row.quoteHash : null,
      integrityValid: itemOk,
      ...(localSourceStatus ? { localSourceStatus } : {}),
    });
  }

  const integrityValid = issues.size === 0;
  return {
    status: integrityValid ? "verified" : "integrity_failed",
    evidencePresent: true,
    itemCount: data.items.length,
    integrityValid,
    ledgerSha256,
    validItems,
    invalidItems,
    issues: [...issues],
    items: itemsSummary,
  };
}

export const provenance_export: ToolSpec = {
  name: "provenance_export",
  description: "Export a Claude Science 5-Tuple Provenance Bundle (crane-provenance-v1: messagesSummary, code hashes skipping secrets, executionLog, sanitized environment, and read-only evidence.json integrity review) atomically inside the workspace.",
  risk: "write",
  parameters: {
    type: "object",
    additionalProperties: false,
    properties: {
      outputPath: { type: "string", maxLength: 500, default: "provenance.json" },
      includeExecutionLog: { type: "boolean", default: true },
    },
  },
  async run(args, ctx) {
    if (!isRecord(args)) throw new Error("arguments must be an object");
    const allowed = new Set(["outputPath", "includeExecutionLog"]);
    if (Object.keys(args).some((k) => !allowed.has(k))) throw new Error("unknown provenance_export option");
    if (args.includeExecutionLog !== undefined && typeof args.includeExecutionLog !== "boolean")
      throw new Error("includeExecutionLog must be a boolean");
    const includeExecutionLog = args.includeExecutionLog !== false;
    ctx.signal?.throwIfAborted();

    const { abs: destAbs, rel: outputRel } = validateOutputRelPath(ctx, args.outputPath);
    const paths = hostPathsToScrub(ctx);

    const { messagesSummary, executionLog } = collectSessionLogs(ctx, includeExecutionLog, paths);
    const code = await collectTrackedCode(ctx, outputRel, paths);
    const environment = {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      generatedAt: new Date().toISOString(),
    };
    const review = inspectEvidenceLedger(ctx, paths);

    const bundle = {
      schema: "crane-provenance-v1",
      messagesSummary,
      code,
      executionLog,
      environment,
      review,
    };

    const json = JSON.stringify(bundle, null, 2) + "\n";
    const jsonBytes = Buffer.from(json, "utf8");
    const bundleSha = sha256(jsonBytes);

    ctx.signal?.throwIfAborted();
    validateOutputRelPath(ctx, outputRel);
    const destDir = dirname(destAbs);
    mkdirSync(destDir, { recursive: true });
    assertPathAncestorsSafe(destDir, false);
    const tmp = join(destDir, `.crane-provenance-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
    try {
      writeFileSync(tmp, jsonBytes, { flag: "wx", mode: 0o600 });
      renameSync(tmp, destAbs);
    } catch (err) {
      try { unlinkSync(tmp); } catch {}
      throw err instanceof Error && !err.message.includes(resolve(ctx.workspace)) ? err : new Error("provenance export write failed");
    }

    return JSON.stringify({
      tool: "provenance_export",
      schema: "crane-provenance-v1",
      outputPath: outputRel,
      sha256: bundleSha,
      sizeBytes: jsonBytes.length,
      summary: {
        codeFiles: code.length,
        evidencePresent: review.evidencePresent,
        evidenceItems: review.itemCount,
        evidenceIntegrityValid: review.integrityValid,
      },
    });
  },
};
