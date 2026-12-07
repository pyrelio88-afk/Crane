import { randomBytes } from "node:crypto";
import { createServer, connect as netConnect, type Server, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";

export interface ProxyBridgeHandle {
  id: string;
  upstreamUrl: string;
  upstreamHost: string;
  upstreamProtocol: "http" | "https" | "socks5" | "socks5h";
  listenHost: string;
  listenPort: number;
  proxyServerUri: string;
  bridgeUser: string;
  bridgeSecret: string;
  refs: number;
  lastUsedAt: number;
}

interface ParsedProxyUrl {
  protocol: "http" | "https" | "socks5" | "socks5h";
  host: string;
  port: number;
  username?: string;
  password?: string;
}

interface InternalBridge {
  handle: ProxyBridgeHandle;
  parsed: ParsedProxyUrl;
  server: Server;
  closing: boolean;
  clients: Set<Socket>;
}

export function parseProxyUrl(rawUrl: string): ParsedProxyUrl {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    throw Object.assign(new Error("Invalid proxy URL"), { status: 400 });
  }
  const proto = u.protocol.replace(/:$/, "").toLowerCase();
  if (proto !== "http" && proto !== "https" && proto !== "socks5" && proto !== "socks5h") {
    throw Object.assign(new Error(`Unsupported proxy protocol: ${proto}`), { status: 400 });
  }
  if (!u.hostname) throw Object.assign(new Error("Proxy hostname required"), { status: 400 });
  const defaultPort = proto === "http" ? 8080 : proto === "https" ? 443 : 1080;
  const port = u.port ? Number(u.port) : defaultPort;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw Object.assign(new Error(`Invalid proxy port: ${u.port}`), { status: 400 });
  }
  return {
    protocol: proto,
    host: u.hostname,
    port,
    ...(u.username ? { username: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
  };
}

/** NT-SEC-02: handles that leave this module never carry the upstream proxy's own user:password. */
const publicHandle = (h: ProxyBridgeHandle): ProxyBridgeHandle => ({ ...h, upstreamUrl: h.upstreamUrl.replace(/\/\/[^/@\s]*@/, "//") });

function checkBasicProxyAuth(headerLines: string[], expectedUser: string, expectedPass: string): boolean {
  for (const line of headerLines) {
    const m = /^proxy-authorization:\s*basic\s+(.+)$/i.exec(line.trim());
    if (!m) continue;
    try {
      const decoded = Buffer.from(m[1].trim(), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep < 0) continue;
      const u = decoded.slice(0, sep);
      const p = decoded.slice(sep + 1);
      if (u === expectedUser && p === expectedPass) return true;
    } catch {}
  }
  return false;
}

function readHeadersOnce(sock: Socket, timeoutMs = 15_000): Promise<{ headText: string; extra: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Proxy header read timeout"));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      sock.off("data", onData);
      sock.off("error", onErr);
      sock.off("end", onEnd);
      sock.off("close", onEnd);
    };
    const onErr = (err: Error) => { cleanup(); reject(err); };
    const onEnd = () => { cleanup(); reject(new Error("Socket closed before HTTP headers completed")); };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total > 65536) {
        cleanup();
        reject(new Error("HTTP proxy header too large"));
        return;
      }
      const joined = Buffer.concat(chunks);
      const idx = joined.indexOf("\r\n\r\n");
      if (idx >= 0) {
        cleanup();
        resolve({
          headText: joined.subarray(0, idx).toString("latin1"),
          extra: joined.subarray(idx + 4),
        });
      }
    };
    sock.on("data", onData);
    sock.once("error", onErr);
    sock.once("end", onEnd);
    sock.once("close", onEnd);
  });
}

function readExactBytes(sock: Socket, needRef: () => number, timeoutMs = 15_000): Promise<{ buf: Buffer; extra: Buffer }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("SOCKS5 handshake timeout"));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      sock.off("data", onData);
      sock.off("error", onErr);
      sock.off("end", onEnd);
    };
    const onErr = (e: Error) => { cleanup(); reject(e); };
    const onEnd = () => { cleanup(); reject(new Error("SOCKS5 socket closed unexpectedly")); };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      const joined = Buffer.concat(chunks);
      const needed = needRef();
      if (needed > 0 && joined.length >= needed) {
        cleanup();
        resolve({ buf: joined.subarray(0, needed), extra: joined.subarray(needed) });
      }
    };
    sock.on("data", onData);
    sock.once("error", onErr);
    sock.once("end", onEnd);
  });
}

/**
 * Dial an upstream SOCKS5/SOCKS5h target directly via RFC 1928 / RFC 1929 using Node built-in net only.
 */
export async function dialViaSocks5(
  proxy: ParsedProxyUrl,
  targetHost: string,
  targetPort: number,
  remoteDns: boolean,
): Promise<{ upstream: Socket; extraHead: Buffer }> {
  const sock = netConnect(proxy.port, proxy.host);
  await new Promise<void>((res, rej) => {
    sock.once("connect", res);
    sock.once("error", rej);
  });

  const hasCreds = Boolean(proxy.username || proxy.password);
  const methods = hasCreds ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]);
  sock.write(methods);

  let greetingRes = await readExactBytes(sock, () => 2);
  let carry = greetingRes.extra;
  if (greetingRes.buf[0] !== 0x05) {
    sock.destroy();
    throw new Error("Upstream is not SOCKS5");
  }
  const chosenMethod = greetingRes.buf[1];
  if (chosenMethod === 0xff) {
    sock.destroy();
    throw new Error("SOCKS5 server rejected authentication methods");
  }

  if (chosenMethod === 0x02) {
    const uBuf = Buffer.from(proxy.username ?? "", "utf8");
    const pBuf = Buffer.from(proxy.password ?? "", "utf8");
    const authPkt = Buffer.concat([Buffer.from([0x01, uBuf.length]), uBuf, Buffer.from([pBuf.length]), pBuf]);
    sock.write(authPkt);
    if (carry.length >= 2) {
      if (carry[1] !== 0x00) { sock.destroy(); throw new Error("SOCKS5 authentication failed"); }
      carry = carry.subarray(2);
    } else {
      const authRes = await readExactBytes(sock, () => 2);
      if (authRes.buf[1] !== 0x00) { sock.destroy(); throw new Error("SOCKS5 authentication failed"); }
      carry = authRes.extra;
    }
  }

  // Send CONNECT (0x01)
  let addrPart: Buffer;
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(targetHost);
  if (!remoteDns && ipv4Match && ipv4Match.slice(1).every((o) => Number(o) <= 255)) {
    addrPart = Buffer.from([0x01, Number(ipv4Match[1]), Number(ipv4Match[2]), Number(ipv4Match[3]), Number(ipv4Match[4])]);
  } else {
    const hostBuf = Buffer.from(targetHost, "utf8");
    addrPart = Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf]);
  }
  const portBuf = Buffer.allocUnsafe(2);
  portBuf.writeUInt16BE(targetPort, 0);
  sock.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]));

  // Read variable-length SOCKS5 connect reply without losing coalesced payload bytes
  let acc = carry;
  const replyLength = (b: Buffer): number => {
    if (b.length < 5) return -1;
    const atyp = b[3];
    if (atyp === 0x01) return 10;
    if (atyp === 0x04) return 22;
    if (atyp === 0x03) return 7 + b[4];
    return 10;
  };
  while (replyLength(acc) < 0 || acc.length < replyLength(acc)) {
    const chunk = await new Promise<Buffer>((res, rej) => {
      const onD = (d: Buffer) => { cleanup(); res(d); };
      const onE = (e: Error) => { cleanup(); rej(e); };
      const onEnd = () => { cleanup(); rej(new Error("SOCKS5 connect reply truncated")); };
      const cleanup = () => { sock.off("data", onD); sock.off("error", onE); sock.off("end", onEnd); };
      sock.once("data", onD);
      sock.once("error", onE);
      sock.once("end", onEnd);
    });
    acc = Buffer.concat([acc, chunk]);
  }

  const rLen = replyLength(acc);
  const replyBuf = acc.subarray(0, rLen);
  const extraHead = acc.subarray(rLen);
  if (replyBuf[0] !== 0x05 || replyBuf[1] !== 0x00) {
    sock.destroy();
    throw new Error(`SOCKS5 CONNECT failed with code 0x${replyBuf[1].toString(16)}`);
  }
  return { upstream: sock, extraHead };
}

export async function dialViaHttpUpstream(
  proxy: ParsedProxyUrl,
  targetHost: string,
  targetPort: number,
): Promise<{ upstream: Socket; extraHead: Buffer }> {
  const sock: Socket = proxy.protocol === "https"
    ? tlsConnect({ host: proxy.host, port: proxy.port, servername: proxy.host, ALPNProtocols: ["http/1.1"] })
    : netConnect(proxy.port, proxy.host);

  await new Promise<void>((res, rej) => {
    sock.once(proxy.protocol === "https" ? "secureConnect" : "connect", res);
    sock.once("error", rej);
  });

  const authLine = proxy.username || proxy.password
    ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.username ?? ""}:${proxy.password ?? ""}`).toString("base64")}\r\n`
    : "";
  const req = `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${authLine}Proxy-Connection: keep-alive\r\n\r\n`;
  sock.write(req);

  const { headText, extra } = await readHeadersOnce(sock);
  const statusLine = headText.split("\r\n")[0] ?? "";
  if (!/^HTTP\/\d\.\d\s+200\b/i.test(statusLine)) {
    sock.destroy();
    throw new Error(`Upstream HTTP proxy rejected CONNECT: ${statusLine}`);
  }
  // Preserve coalesced post-header payload bytes (`extra`) instead of dropping them on pipe!
  return { upstream: sock, extraHead: extra };
}

/**
 * 100% Zero-dependency Local Proxy Bridge converting upstream HTTP/HTTPS/SOCKS5/SOCKS5h
 * authenticated proxies into an authenticated loopback proxy with silent Chromium login support.
 */
export class LocalProxyBridge {
  private bridgesByUrl = new Map<string, InternalBridge>();
  private bridgesById = new Map<string, InternalBridge>();
  private openingByUrl = new Map<string, Promise<InternalBridge>>();
  private closingAll: Promise<void> | undefined;
  private idleTimer: ReturnType<typeof setInterval> | null = null;
  private idleMaxMs: number;

  constructor(opts: { idleMaxMs?: number } = {}) {
    this.idleMaxMs = opts.idleMaxMs ?? 10 * 60_000;
  }

  private ensureTimer() {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => this.sweepIdle(), 60_000);
    this.idleTimer.unref();
  }

  private sweepIdle() {
    const now = Date.now();
    for (const b of [...this.bridgesById.values()]) {
      if (b.handle.refs <= 0 && now - b.handle.lastUsedAt > this.idleMaxMs) {
        void this.destroyBridge(b);
      }
    }
  }

  async acquire(rawProxyUrl: string): Promise<ProxyBridgeHandle> {
    if (this.closingAll) throw new Error("Proxy bridge is shutting down");
    const key = rawProxyUrl.trim();
    let bridge = this.bridgesByUrl.get(key);
    if (!bridge || bridge.closing) {
      let opening = this.openingByUrl.get(key);
      if (!opening) {
        opening = this.openBridge(key).finally(() => this.openingByUrl.delete(key));
        this.openingByUrl.set(key, opening);
      }
      bridge = await opening;
      if (this.closingAll || bridge.closing) throw new Error("Proxy bridge is shutting down");
    }
    bridge.handle.refs++;
    bridge.handle.lastUsedAt = Date.now();
    return publicHandle(bridge.handle);
  }

  private async openBridge(key: string): Promise<InternalBridge> {
    const parsed = parseProxyUrl(key);
    const id = `pxy-${randomBytes(6).toString("hex")}`;
    const bridgeUser = `crn_${randomBytes(6).toString("hex")}`;
    const bridgeSecret = randomBytes(16).toString("hex");

    const bridge: InternalBridge = {
      parsed,
      closing: false,
      clients: new Set(),
      server: null as unknown as Server,
      handle: {
        id,
        upstreamUrl: key,
        upstreamHost: parsed.host,
        upstreamProtocol: parsed.protocol,
        listenHost: "127.0.0.1",
        listenPort: 0,
        proxyServerUri: "",
        bridgeUser,
        bridgeSecret,
        refs: 0,
        lastUsedAt: Date.now(),
      },
    };

    const server = createServer((client) => {
      if (bridge.closing) { client.destroy(); return; }
      bridge.clients.add(client);
      client.once("close", () => bridge.clients.delete(client));
      void this.handleClientConnection(bridge, client);
    });
    bridge.server = server;

    await new Promise<void>((res, rej) => {
      server.once("error", rej);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", rej);
        const addr = server.address();
        if (addr && typeof addr === "object") {
          bridge.handle.listenPort = addr.port;
          bridge.handle.proxyServerUri = `http://127.0.0.1:${addr.port}`;
        }
        res();
      });
    });

    this.bridgesByUrl.set(key, bridge);
    this.bridgesById.set(id, bridge);
    this.ensureTimer();
    return bridge;
  }

  private async handleClientConnection(bridge: InternalBridge, client: Socket) {
    bridge.handle.lastUsedAt = Date.now();
    try {
      const { headText, extra } = await readHeadersOnce(client);
      const lines = headText.split("\r\n");
      const reqLine = lines[0] ?? "";

      if (!checkBasicProxyAuth(lines.slice(1), bridge.handle.bridgeUser, bridge.handle.bridgeSecret)) {
        client.write("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"CraneBridge\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
        client.destroy();
        return;
      }

      const [method, target] = reqLine.split(" ");
      if (!method || !target) {
        client.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        client.destroy();
        return;
      }

      if (method.toUpperCase() === "CONNECT") {
        const colon = target.lastIndexOf(":");
        const host = colon > 0 ? target.slice(0, colon) : target;
        const port = colon > 0 ? Number(target.slice(colon + 1)) || 443 : 443;

        const { upstream, extraHead } = bridge.parsed.protocol === "socks5" || bridge.parsed.protocol === "socks5h"
          ? await dialViaSocks5(bridge.parsed, host, port, bridge.parsed.protocol === "socks5h")
          : await dialViaHttpUpstream(bridge.parsed, host, port);
        if (client.destroyed) { upstream.destroy(); return; }

        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        // Flush any TCP-coalesced extraHead from upstream to client, and client extra to upstream
        if (extraHead.length > 0) client.write(extraHead);
        if (extra.length > 0) upstream.write(extra);

        client.pipe(upstream);
        upstream.pipe(client);
        const drop = () => {
          if (!client.destroyed) client.destroy();
          if (!upstream.destroyed) upstream.destroy();
        };
        client.once("error", drop);
        upstream.once("error", drop);
        client.once("close", drop);
        upstream.once("close", drop);
        return;
      }

      // Plain HTTP proxy forwarding (`GET http://host/path HTTP/1.1`)
      const targetUrl = new URL(target);
      const destHost = targetUrl.hostname;
      const destPort = Number(targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80));

      const { upstream, extraHead } = bridge.parsed.protocol === "socks5" || bridge.parsed.protocol === "socks5h"
        ? await dialViaSocks5(bridge.parsed, destHost, destPort, bridge.parsed.protocol === "socks5h")
        : await dialViaHttpUpstream(bridge.parsed, destHost, destPort);
      if (client.destroyed) { upstream.destroy(); return; }

      const relPath = `${targetUrl.pathname || "/"}${targetUrl.search || ""}`;
      const sanitizedHeaders = lines.slice(1).filter(
        (h) => !/^proxy-authorization:/i.test(h) && !/^proxy-connection:/i.test(h),
      );
      const forwardedReq = `${method} ${relPath} HTTP/1.1\r\n${sanitizedHeaders.join("\r\n")}\r\nConnection: close\r\n\r\n`;
      if (extraHead.length > 0) client.write(extraHead);
      upstream.write(forwardedReq);
      if (extra.length > 0) upstream.write(extra);

      client.pipe(upstream);
      upstream.pipe(client);
      const drop = () => {
        if (!client.destroyed) client.destroy();
        if (!upstream.destroyed) upstream.destroy();
      };
      client.once("error", drop);
      upstream.once("error", drop);
      client.once("close", drop);
      upstream.once("close", drop);
    } catch {
      if (!client.destroyed) {
        try { client.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"); } catch {}
        client.destroy();
      }
    }
  }

  release(id: string): boolean {
    const b = this.bridgesById.get(id);
    if (!b) return false;
    b.handle.refs = Math.max(0, b.handle.refs - 1);
    b.handle.lastUsedAt = Date.now();
    return true;
  }

  verifyLoopbackAuth(port: number, user: string, secret: string): boolean {
    for (const b of this.bridgesById.values()) {
      if (!b.closing && b.handle.listenPort === port) {
        return b.handle.bridgeUser === user && b.handle.bridgeSecret === secret;
      }
    }
    return false;
  }

  credentialsForPort(port: number): { bridgeUser: string; bridgeSecret: string } | null {
    for (const b of this.bridgesById.values()) {
      if (!b.closing && b.handle.listenPort === port) {
        return { bridgeUser: b.handle.bridgeUser, bridgeSecret: b.handle.bridgeSecret };
      }
    }
    return null;
  }

  list(): Array<Omit<ProxyBridgeHandle, "bridgeSecret">> {
    return [...this.bridgesById.values()].map((b) => {
      const { bridgeSecret: _secret, ...safe } = publicHandle(b.handle);
      return safe;
    });
  }

  private async destroyBridge(b: InternalBridge) {
    if (b.closing) return;
    b.closing = true;
    this.bridgesByUrl.delete(b.handle.upstreamUrl);
    this.bridgesById.delete(b.handle.id);
    const closed = new Promise<void>((res) => b.server.close(() => res()));
    for (const client of b.clients) client.destroy();
    await closed;
  }

  closeAll(): Promise<void> {
    this.closingAll ??= this.closeBridges().finally(() => { this.closingAll = undefined; });
    return this.closingAll;
  }

  private async closeBridges() {
    await Promise.allSettled(this.openingByUrl.values());
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    await Promise.all([...this.bridgesById.values()].map((b) => this.destroyBridge(b)));
  }
}
