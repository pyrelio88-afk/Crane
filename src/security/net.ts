/**
 * SSRF guard for web_fetch / browser.
 * 解析 DNS 之后再判断地址：屏蔽回环、链路本地、内网（RFC1918、CGNAT、ULA 等），
 * 每一跳重定向都重新检查；连接时用自定义 lookup 再校验一次，防 DNS rebinding。
 */
import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { createGunzip, createInflate, createBrotliDecompress } from "node:zlib";
import type { Readable } from "node:stream";
import { CRANE_USER_AGENT } from "../version.ts";

function v4ToInt(ip: string): number {
  return ip.split(".").reduce((n, p) => (n << 8) + Number(p), 0) >>> 0;
}
const V4_BLOCKS: [string, number][] = [
  ["0.0.0.0", 8],        // "this network" (0.0.0.0 reaches localhost on many OSes)
  ["10.0.0.0", 8],       // RFC1918
  ["100.64.0.0", 10],    // CGNAT / Tailscale
  ["127.0.0.0", 8],      // loopback
  ["169.254.0.0", 16],   // link-local, cloud metadata
  ["172.16.0.0", 12],    // RFC1918
  ["192.0.0.0", 24],     // IETF protocol assignments
  ["192.168.0.0", 16],   // RFC1918
  ["198.18.0.0", 15],    // benchmarking
  ["224.0.0.0", 4],      // multicast
  ["240.0.0.0", 4],      // reserved + broadcast
];

function v4Blocked(ip: string): boolean {
  const n = v4ToInt(ip);
  return V4_BLOCKS.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((v4ToInt(base) & mask) >>> 0);
  });
}

/** Expand an IPv6 address to 8 groups of 16-bit numbers. */
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  // Trailing dotted IPv4 (::ffff:1.2.3.4) → two hex groups.
  const m = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (m) {
    if (isIP(m[2]) !== 4) return null;
    const n = v4ToInt(m[2]);
    s = `${m[1]}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (h: string) => (h ? h.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)) : []);
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  const fill = 8 - head.length - tail.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const g = [...head, ...Array(fill).fill(0), ...tail];
  return g.length === 8 && g.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffff) ? g : null;
}

/** True when an IP literal points somewhere a role must not reach: loopback, private, link-local, etc. */
export function isBlockedAddress(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "");
  const fam = isIP(bare.replace(/%.*$/, ""));
  if (fam === 4) return v4Blocked(bare);
  if (fam !== 6) return true; // not an IP: refuse rather than guess
  const g = v6Groups(bare);
  if (!g) return true;
  if (g.every((x) => x === 0)) return true;                                   // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;         // ::1
  // IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible (::a.b.c.d) and NAT64 (64:ff9b::/96) embed a v4 address
  const embedded = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0xffff || g[5] === 0)) return v4Blocked(embedded);
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) return v4Blocked(embedded);
  if ((g[0] & 0xfe00) === 0xfc00) return true;   // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return true;   // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true;   // fec0::/10 site-local (deprecated)
  if ((g[0] & 0xff00) === 0xff00) return true;   // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  return false;
}

export class BlockedAddressError extends Error {}
/** Refused by the role's egress allowlist (role.network.mode / allow). */
export class EgressDeniedError extends BlockedAddressError {}

export type EgressMode = "open" | "allowlist" | "none";
export interface EgressPolicy { mode?: EgressMode; allow?: string[] }

export interface NetPolicy {
  /** host or host:port entries the user explicitly allows even though they are private (e.g. "127.0.0.1:23119"). */
  allowPrivate?: string[];
  /** Per-role egress allowlist (G0-c). Default open. Applies to web_fetch, browser URLs and MCP HTTP. */
  egress?: EgressPolicy;
}

/**
 * Does the role's egress policy let it talk to this host? Entries: "api.github.com", "*.arxiv.org"
 * (any subdomain, not the apex), "example.com:8443", "*" (anything). Hosts compare case-insensitively.
 * Honest limit: this governs Crane's own HTTP clients. A role with bash can still reach the network
 * from a child process; only an OS sandbox (planned) can stop that.
 */
export function egressAllowed(policy: EgressPolicy | undefined, host: string, port?: string): boolean {
  const mode = policy?.mode ?? "open";
  if (mode === "open") return true;
  if (mode === "none") return false;
  const h = host.replace(/^\[|\]$/g, "").toLowerCase().replace(/\.$/, "");
  return (policy?.allow ?? []).some((raw) => {
    const e = raw.trim().toLowerCase();
    if (e === "*") return true;
    const m = e.match(/^(.*?)(?::(\d+))?$/)!;
    const pat = m[1], p = m[2];
    if (p && p !== port) return false;
    if (pat.startsWith("*.")) return h.endsWith(pat.slice(1)) && h.length > pat.length - 1;
    return h === pat;
  });
}

export function assertEgress(policy: EgressPolicy | undefined, url: URL | string): void {
  const u = typeof url === "string" ? new URL(url) : url;
  const port = u.port || (u.protocol === "https:" ? "443" : u.protocol === "http:" ? "80" : "");
  if (!egressAllowed(policy, u.hostname, port)) {
    const mode = policy?.mode ?? "open";
    throw new EgressDeniedError(mode === "none"
      ? `network access is off for this role (network.mode "none"): ${u.hostname}`
      : `${u.hostname} is not in this role's network allowlist (network.allow)`);
  }
}

function hostAllowed(policy: NetPolicy | undefined, host: string, port: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return (policy?.allowPrivate ?? []).some((e) => {
    const x = e.toLowerCase();
    return x === h || x === `${h}:${port}` || x === `[${h}]:${port}`;
  });
}

function resolveAll(host: string): Promise<{ address: string; family: number }[]> {
  return new Promise((ok, fail) => dnsLookup(host, { all: true }, (err, addrs) => (err ? fail(err) : ok(addrs))));
}

/** Check a URL before any connection: scheme, literal IPs and every resolved address. */
export async function assertPublicUrl(raw: string | URL, policy?: NetPolicy): Promise<URL> {
  const url = typeof raw === "string" ? new URL(raw) : raw;
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedAddressError(`only http(s) urls are allowed: ${url.protocol}`);
  assertEgress(policy?.egress, url);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (hostAllowed(policy, host, port)) return url;
  if (isIP(host)) {
    if (isBlockedAddress(host)) throw new BlockedAddressError(`blocked private/loopback address: ${host}`);
    return url;
  }
  if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host)) throw new BlockedAddressError(`blocked local hostname: ${host}`);
  let addrs;
  try { addrs = await resolveAll(host); } catch (e: any) { throw new Error(`dns lookup failed for ${host}: ${e.code ?? e.message}`); }
  const bad = addrs.find((a) => isBlockedAddress(a.address));
  if (bad) throw new BlockedAddressError(`blocked: ${host} resolves to private/loopback address ${bad.address}`);
  return url;
}

/** A lookup() for http.request that refuses private answers at connect time (DNS-rebinding guard). */
function guardedLookup(policy: NetPolicy | undefined, port: string) {
  return (hostname: string, options: any, cb: any) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addrs: any) => {
      if (err) return cb(err);
      const list = addrs as { address: string; family: number }[];
      if (!hostAllowed(policy, hostname, port)) {
        const bad = list.find((a) => isBlockedAddress(a.address));
        if (bad) return cb(new BlockedAddressError(`blocked: ${hostname} resolved to ${bad.address} at connect time`));
      }
      if (options?.all) cb(null, list);
      else cb(null, list[0].address, list[0].family);
    });
  };
}

export interface SafeResponse { status: number; url: string; headers: Record<string, string | string[] | undefined>; text: string }

/**
 * fetch() replacement that enforces the SSRF policy on the first request and every redirect.
 * 零依赖：node:http(s) + zlib 解压；重定向手动跟随（最多 5 跳），每跳重新校验。
 */
export async function safeFetch(
  raw: string,
  opts: { signal?: AbortSignal; policy?: NetPolicy; maxBytes?: number; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<SafeResponse> {
  const maxBytes = opts.maxBytes ?? 5_000_000;
  let url = await assertPublicUrl(raw, opts.policy);
  for (let hop = 0; hop <= 5; hop++) {
    const res = await once(url);
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      res.body.resume();
      const next = new URL(String(res.headers.location), url);
      url = await assertPublicUrl(next, opts.policy);
      continue;
    }
    const text = await readBody(res.body, maxBytes);
    return { status: res.status, url: url.toString(), headers: res.headers, text };
  }
  throw new Error("too many redirects");

  function once(u: URL): Promise<{ status: number; headers: IncomingMessage["headers"]; body: Readable }> {
    return new Promise((ok, fail) => {
      const port = u.port || (u.protocol === "https:" ? "443" : "80");
      const req = (u.protocol === "https:" ? httpsRequest : httpRequest)(u, {
        method: "GET",
        headers: { "user-agent": CRANE_USER_AGENT, "accept-encoding": "gzip, deflate, br", accept: "*/*", ...(opts.headers ?? {}) },
        lookup: guardedLookup(opts.policy, port) as any,
        signal: opts.signal,
        timeout: opts.timeoutMs ?? 30_000,
      }, (res) => {
        const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
        let body: Readable = res;
        if (enc === "gzip" || enc === "x-gzip") body = res.pipe(createGunzip());
        else if (enc === "deflate") body = res.pipe(createInflate());
        else if (enc === "br") body = res.pipe(createBrotliDecompress());
        ok({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
      req.on("timeout", () => req.destroy(new Error("request timed out")));
      req.on("error", fail);
      req.end();
    });
  }
}

function readBody(body: Readable, max: number): Promise<string> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let n = 0;
    body.on("data", (c: Buffer) => {
      n += c.length;
      if (n > max) { chunks.push(c.subarray(0, Math.max(0, c.length - (n - max)))); body.destroy(); ok(Buffer.concat(chunks).toString("utf8") + "\n…[truncated: body too large]"); return; }
      chunks.push(c);
    });
    body.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
    body.on("error", fail);
  });
}

/** Pull http(s) URLs out of free text (browser tool args) so they can be checked too. */
export function extractUrls(s: string): string[] {
  return [...s.matchAll(/https?:\/\/[^\s"'<>`]+/gi)].map((m) => m[0]);
}
