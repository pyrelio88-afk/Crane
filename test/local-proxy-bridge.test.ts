import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer, connect as netConnect, type Server, type Socket } from "node:net";
import { LocalProxyBridge } from "../src/net/local-proxy-bridge.ts";

function listenServer(s: Server): Promise<number> {
  return new Promise((res, rej) => {
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => {
      s.off("error", rej);
      const addr = s.address();
      assert.ok(addr && typeof addr === "object");
      res(addr.port);
    });
  });
}

function closeServer(s: Server): Promise<void> {
  return new Promise((res) => s.close(() => res()));
}

test("concurrent acquisitions reuse a listener and each own exactly one bridge reference", async (t) => {
  const bridge = new LocalProxyBridge();
  t.after(() => bridge.closeAll());
  const handles = await Promise.all(Array.from({ length: 12 }, () => bridge.acquire("http://127.0.0.1:19461")));
  assert.equal(new Set(handles.map((handle) => handle.id)).size, 1);
  assert.equal(new Set(handles.map((handle) => handle.listenPort)).size, 1);
  assert.equal(bridge.list().length, 1);
  assert.equal(bridge.list()[0].refs, handles.length);
  for (const handle of handles) assert.equal(bridge.release(handle.id), true);
  assert.equal(bridge.list()[0].refs, 0);
});

test("closing bridges drains pending acquires and disconnects incomplete clients", { timeout: 3000 }, async (t) => {
  const bridge = new LocalProxyBridge();
  t.after(() => bridge.closeAll());
  const connected = await bridge.acquire("http://127.0.0.1:19461");
  const client = netConnect(connected.listenPort, "127.0.0.1");
  const closed = new Promise<void>((resolve, reject) => {
    client.once("close", () => resolve());
    client.on("error", reject);
  });
  await new Promise<void>((resolve) => client.once("connect", () => resolve()));
  const pending = bridge.acquire("http://127.0.0.1:19462");
  const rejected = assert.rejects(pending, /shutting down/);

  await Promise.all([bridge.closeAll(), closed, rejected]);
  assert.deepEqual(bridge.list(), []);
});

test("an upstream that finishes negotiating after its client left is closed", { timeout: 3000 }, async (t) => {
  const bridge = new LocalProxyBridge();
  const sockets = new Set<Socket>();
  let finishConnect!: (socket: Socket) => void;
  const connectReceived = new Promise<Socket>((resolve) => { finishConnect = resolve; });
  const upstream = createNetServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.once("data", () => finishConnect(socket));
  });
  const port = await listenServer(upstream);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([closeServer(upstream), bridge.closeAll()]);
  });
  const handle = await bridge.acquire(`http://127.0.0.1:${port}`);
  const client = netConnect(handle.listenPort, "127.0.0.1");
  t.after(() => { client.destroy(); });
  const auth = Buffer.from(`${handle.bridgeUser}:${handle.bridgeSecret}`).toString("base64");
  client.write(`CONNECT example.invalid:443 HTTP/1.1\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
  const pendingUpstream = await connectReceived;
  await bridge.closeAll();
  const closed = new Promise<void>((resolve) => pendingUpstream.once("close", () => resolve()));
  pendingUpstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
  await closed;
});

test("LocalProxyBridge handles HTTP CONNECT + extraHead coalescing and rejects unauthenticated callers (407)", async (t) => {
  // Mock upstream HTTP CONNECT proxy returning 200 OK coalesced with initial payload ("COALESCED:")
  const upstreamSockets = new Set<Socket>();
  const mockUpstream = createNetServer((sock) => {
    upstreamSockets.add(sock);
    sock.on("close", () => upstreamSockets.delete(sock));
    sock.once("data", () => {
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\nCOALESCED:");
      sock.on("data", (d) => sock.write(d));
    });
  });
  const upstreamPort = await listenServer(mockUpstream);
  const bridge = new LocalProxyBridge();
  t.after(async () => {
    for (const s of upstreamSockets) s.destroy();
    await bridge.closeAll();
    await closeServer(mockUpstream);
  });

  const handle = await bridge.acquire(`http://upUser:upPass@127.0.0.1:${upstreamPort}`);
  assert.equal(handle.upstreamProtocol, "http");
  assert.ok(handle.listenPort > 0);
  assert.equal(bridge.verifyLoopbackAuth(handle.listenPort, handle.bridgeUser, handle.bridgeSecret), true);
  assert.equal(bridge.verifyLoopbackAuth(handle.listenPort, handle.bridgeUser, "wrong"), false);

  // 1. Caller without loopback Basic auth must receive HTTP 407
  const unauthStatus = await new Promise<string>((res, rej) => {
    const c = netConnect(handle.listenPort, "127.0.0.1", () => {
      c.write("CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n");
    });
    c.once("data", (d) => { res(d.toString("utf8")); c.destroy(); });
    c.once("error", rej);
  });
  assert.match(unauthStatus, /^HTTP\/1\.1 407/);

  // 2. Authorized caller receives HTTP 200 + preserved extraHead bytes + echoed payload
  const authToken = Buffer.from(`${handle.bridgeUser}:${handle.bridgeSecret}`).toString("base64");
  const roundtrip = await new Promise<string>((res, rej) => {
    const c = netConnect(handle.listenPort, "127.0.0.1", () => {
      c.write(`CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\nProxy-Authorization: Basic ${authToken}\r\n\r\nPING!`);
    });
    let acc = "";
    c.on("data", (d) => {
      acc += d.toString("utf8");
      if (acc.includes("PING!")) {
        c.destroy();
        res(acc);
      }
    });
    c.once("error", rej);
  });
  assert.match(roundtrip, /^HTTP\/1\.1 200 Connection Established\r\n\r\nCOALESCED:.*PING!/s);

  assert.equal(bridge.release(handle.id), true);
});

test("LocalProxyBridge dials authenticated RFC 1928/1929 SOCKS5h upstreams without external dependencies", async (t) => {
  // Mock RFC 1929 SOCKS5 server checking user=s5u, pass=s5p
  const socksSockets = new Set<Socket>();
  const mockSocks = createNetServer((sock) => {
    socksSockets.add(sock);
    sock.on("close", () => socksSockets.delete(sock));
    let step = 0;
    sock.on("data", (buf) => {
      if (step === 0) {
        // Expect 0x05 + nmethods + includes 0x02
        assert.equal(buf[0], 0x05);
        step = 1;
        sock.write(Buffer.from([0x05, 0x02]));
      } else if (step === 1) {
        // Expect RFC 1929 username/password auth packet: 0x01 ulen u plen p
        assert.equal(buf[0], 0x01);
        const uLen = buf[1];
        const user = buf.subarray(2, 2 + uLen).toString("utf8");
        const pLen = buf[2 + uLen];
        const pass = buf.subarray(3 + uLen, 3 + uLen + pLen).toString("utf8");
        assert.equal(user, "s5u");
        assert.equal(pass, "s5p");
        step = 2;
        sock.write(Buffer.from([0x01, 0x00]));
      } else if (step === 2) {
        // Expect SOCKS5 CONNECT 0x05 0x01 0x00 0x03 <domain>
        assert.equal(buf[0], 0x05);
        assert.equal(buf[1], 0x01);
        assert.equal(buf[3], 0x03);
        step = 3;
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
      } else {
        sock.write(Buffer.concat([Buffer.from("SOCKS5-ECHO:"), buf]));
      }
    });
  });

  const socksPort = await listenServer(mockSocks);
  const bridge = new LocalProxyBridge();
  t.after(async () => {
    for (const s of socksSockets) s.destroy();
    await bridge.closeAll();
    await closeServer(mockSocks);
  });

  const handle = await bridge.acquire(`socks5h://s5u:s5p@127.0.0.1:${socksPort}`);
  const authToken = Buffer.from(`${handle.bridgeUser}:${handle.bridgeSecret}`).toString("base64");

  const result = await new Promise<string>((res, rej) => {
    const c = netConnect(handle.listenPort, "127.0.0.1", () => {
      c.write(`CONNECT remote.internal:8443 HTTP/1.1\r\nHost: remote.internal:8443\r\nProxy-Authorization: Basic ${authToken}\r\n\r\nHELLO-S5`);
    });
    let acc = "";
    c.on("data", (d) => {
      acc += d.toString("utf8");
      if (acc.includes("SOCKS5-ECHO:HELLO-S5")) {
        c.destroy();
        res(acc);
      }
    });
    c.once("error", rej);
  });

  assert.match(result, /^HTTP\/1\.1 200 Connection Established\r\n\r\nSOCKS5-ECHO:HELLO-S5/s);
});
