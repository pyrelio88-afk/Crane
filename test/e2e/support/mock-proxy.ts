import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { connect as netConnect, type Socket } from "node:net";

export type ProxyFailMode = "none" | "reject-407" | "reject-502" | "drop" | "hang";

export interface ProxyAuthCreds {
  username: string;
  password: string;
}

export interface RecordedProxyEvent {
  kind: "connect" | "http";
  target: string;
  method: string;
  authHeader?: string;
  at: number;
  allowed: boolean;
}

export interface MockProxyHandle {
  readonly port: number;
  readonly url: string;
  readonly events: RecordedProxyEvent[];
  setFailMode(mode: ProxyFailMode): void;
  setRequiredAuth(creds: ProxyAuthCreds | null): void;
  resetEvents(): void;
  close(): Promise<void>;
}

function parseAuthority(authority: string): { host: string; port: number } {
  const bracketed = /^\[([^\]]+)\]:(\d+)$/.exec(authority);
  if (bracketed) {
    return { host: bracketed[1], port: Number(bracketed[2]) };
  }
  const idx = authority.lastIndexOf(":");
  if (idx > 0) {
    const port = Number(authority.slice(idx + 1));
    if (Number.isInteger(port) && port > 0 && port <= 65535) {
      return { host: authority.slice(0, idx), port };
    }
  }
  return { host: authority, port: 80 };
}

function readProxyAuthHeader(req: IncomingMessage): string | undefined {
  const raw = req.headers["proxy-authorization"];
  return Array.isArray(raw) ? raw[0] : raw;
}

function checkAuth(header: string | undefined, required: ProxyAuthCreds | null): boolean {
  if (!required) return true;
  if (!header || !header.toLowerCase().startsWith("basic ")) return false;
  const decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
  return decoded === `${required.username}:${required.password}`;
}

export async function startMockProxy(
  opts: { auth?: ProxyAuthCreds; failMode?: ProxyFailMode } = {},
): Promise<MockProxyHandle> {
  let failMode: ProxyFailMode = opts.failMode ?? "none";
  let requiredAuth: ProxyAuthCreds | null = opts.auth ?? null;
  const events: RecordedProxyEvent[] = [];
  const sockets = new Set<Socket>();

  const trackSocket = (socket: Socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  };

  const server = createServer((req, res) => {
    const authHeader = readProxyAuthHeader(req);
    const rawUrl = req.url ?? "/";

    const record = (allowed: boolean) => {
      events.push({
        kind: "http",
        target: rawUrl,
        method: req.method ?? "GET",
        authHeader,
        at: Date.now(),
        allowed,
      });
    };

    if (failMode === "hang") {
      record(false);
      return;
    }
    if (failMode === "drop") {
      record(false);
      req.socket.destroy();
      return;
    }
    if (failMode === "reject-407" || !checkAuth(authHeader, requiredAuth)) {
      record(false);
      res.writeHead(407, {
        "proxy-authenticate": 'Basic realm="mock-proxy"',
        "content-type": "text/plain",
      });
      res.end("Proxy Authentication Required");
      return;
    }
    if (failMode === "reject-502") {
      record(false);
      res.writeHead(502, { "content-type": "text/plain" });
      res.end("Bad Gateway (mock-proxy)");
      return;
    }

    let targetUrl: URL;
    try {
      targetUrl = new URL(rawUrl.startsWith("http") ? rawUrl : `http://${req.headers.host ?? "127.0.0.1"}${rawUrl}`);
    } catch {
      record(false);
      res.writeHead(400, { "content-type": "text/plain" });
      res.end("Bad proxy request URL");
      return;
    }

    record(true);
    const forwardHeaders: Record<string, string | string[] | undefined> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (lower.startsWith("proxy-") || lower === "connection" || lower === "keep-alive") continue;
      forwardHeaders[k] = v;
    }

    const upstreamReq = httpRequest(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port ? Number(targetUrl.port) : 80,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: req.method ?? "GET",
        headers: forwardHeaders,
        agent: false,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("error", (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "text/plain" });
      }
      res.end(`Upstream error: ${err.message}`);
    });
    req.pipe(upstreamReq);
  });

  server.on("connect", (req, clientSocket: Socket, head) => {
    trackSocket(clientSocket);
    const authHeader = readProxyAuthHeader(req);
    const target = req.url ?? "";

    const record = (allowed: boolean) => {
      events.push({
        kind: "connect",
        target,
        method: "CONNECT",
        authHeader,
        at: Date.now(),
        allowed,
      });
    };

    if (failMode === "hang") {
      record(false);
      return;
    }
    if (failMode === "drop") {
      record(false);
      clientSocket.destroy();
      return;
    }
    if (failMode === "reject-407" || !checkAuth(authHeader, requiredAuth)) {
      record(false);
      clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="mock-proxy"\r\n\r\n');
      return;
    }
    if (failMode === "reject-502") {
      record(false);
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      return;
    }

    const { host, port } = parseAuthority(target);
    record(true);

    let established = false;
    let upstream: Socket | null = null;
    const closePair = () => {
      if (upstream && !upstream.destroyed) upstream.destroy();
      if (!clientSocket.destroyed) clientSocket.destroy();
    };

    upstream = netConnect({ host, port }, () => {
      if (clientSocket.destroyed) {
        upstream?.destroy();
        return;
      }
      established = true;
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length > 0) upstream?.write(head);
      if (upstream) {
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      }
    });
    trackSocket(upstream);

    upstream.on("error", () => {
      if (established) {
        closePair();
        return;
      }
      if (!clientSocket.destroyed) {
        try {
          clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
        } catch {
          clientSocket.destroy();
        }
      }
    });
    clientSocket.on("error", closePair);
    clientSocket.once("close", () => {
      if (!established) closePair();
    });
  });

  server.on("connection", trackSocket);

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Mock proxy failed to bind ephemeral port");
  }

  return {
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
    events,
    setFailMode: (mode: ProxyFailMode) => {
      failMode = mode;
    },
    setRequiredAuth: (creds: ProxyAuthCreds | null) => {
      requiredAuth = creds;
    },
    resetEvents: () => {
      events.length = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
