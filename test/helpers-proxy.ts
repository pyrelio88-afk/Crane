// Synthetic local proxies for proxy-isolation tests (A9). Loopback only; no real accounts or credentials.
import { createServer as createNetServer, connect as netConnect, type Server, type Socket } from "node:net";

/** A fake HTTP CONNECT proxy that counts tunnels and the Proxy-Authorization it saw. */
export async function fakeConnectProxy() {
  const seen: { target: string; auth?: string; relayed: number }[] = [];
  const socks = new Set<Socket>();
  const server: Server = createNetServer((client) => {
    socks.add(client);
    client.on("close", () => socks.delete(client));
    client.on("error", () => {});
    let buf = Buffer.alloc(0);
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      const idx = buf.indexOf("\r\n\r\n");
      if (idx < 0) return;
      client.off("data", onData);
      const head = buf.subarray(0, idx).toString("latin1").split("\r\n");
      const m = /^CONNECT (\S+):(\d+) HTTP/.exec(head[0] ?? "");
      if (!m) { client.end("HTTP/1.1 405 Method Not Allowed\r\n\r\n"); return; }
      const auth = head.find((l) => /^proxy-authorization:/i.test(l))?.split(":").slice(1).join(":").trim();
      const entry = { target: `${m[1]}:${m[2]}`, ...(auth ? { auth } : {}), relayed: 0 };
      seen.push(entry);
      const up = netConnect(Number(m[2]), m[1], () => {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        const rest = buf.subarray(idx + 4);
        if (rest.length) { entry.relayed += rest.length; up.write(rest); }
        client.on("data", (d: Buffer) => { entry.relayed += d.length; });
        client.pipe(up); up.pipe(client);
      });
      socks.add(up);
      up.on("close", () => socks.delete(up));
      up.on("error", () => client.destroy());
    };
    client.on("data", onData);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port as number;
  const close = () => new Promise<void>((r) => { for (const s of socks) s.destroy(); server.close(() => r()); });
  return { port, seen, close };
}
