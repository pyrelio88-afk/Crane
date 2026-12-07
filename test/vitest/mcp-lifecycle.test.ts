// @vitest-environment node
import { createServer, type RequestListener } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { McpClient, McpManager, MODERN_VERSION } from "../../src/mcp.ts";
import { Memory } from "../../src/memory.ts";
import { McpPins } from "../../src/security/mcp-pins.ts";

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

async function serve(listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture must have a TCP address");
  return `http://127.0.0.1:${address.port}/mcp`;
}

it("does not send an already cancelled tool call or open a connection for it", async () => {
  let hits = 0;
  const url = await serve((_req, res) => { hits++; res.writeHead(500); res.end(); });
  const client = new McpClient("cancelled", { url }, { cwd: tmpdir(), env: {} });
  cleanup.push(() => client.close());
  await expect(client.callTool("echo", {}, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
  expect(client.state).toBe("idle");
  expect(hits).toBe(0);
});

it("interrupts HTTP discovery on close and cannot reopen a closed client", async () => {
  const started = Promise.withResolvers<void>();
  const disconnected = Promise.withResolvers<void>();
  let hits = 0;
  const url = await serve((req, res) => {
    hits++;
    req.resume();
    res.on("close", () => disconnected.resolve());
    started.resolve();
  });
  const client = new McpClient("slow", { url, startupTimeoutMs: 10_000 }, { cwd: tmpdir(), env: {} });
  cleanup.push(() => client.close());
  const startup = expect(client.start()).rejects.toThrow(/closed/);
  await started.promise;
  await client.close();
  await startup;
  await disconnected.promise;
  expect(client.state).toBe("closed");
  await expect(client.start()).rejects.toThrow(/shut down/);
  expect(hits).toBe(1);
});

it("bounds and de-duplicates legacy MCP DELETE and sends the negotiated version", async () => {
  let deletes = 0;
  const versions: unknown[] = [];
  const url = await serve((req, res) => {
    if (req.method === "DELETE") {
      deletes++;
      versions.push(req.headers["mcp-protocol-version"]);
      return; // A hung server cannot stall Crane shutdown indefinitely.
    }
    let body = "";
    req.on("data", (part) => body += part);
    req.on("end", () => {
      const message = JSON.parse(body);
      if (message.method === "notifications/initialized") {
        versions.push(req.headers["mcp-protocol-version"]);
        res.writeHead(202);
        res.end();
        return;
      }
      const result = message.method === "initialize" ? { protocolVersion: "2025-06-18" } : { tools: [] };
      res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "mock-legacy-session" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    });
  });
  const client = new McpClient("legacy", { url, protocol: "legacy" }, { cwd: tmpdir(), env: {} });
  cleanup.push(() => client.close());
  await client.start();
  await Promise.all([client.close(), client.close()]);
  expect(deletes).toBe(1);
  expect(versions).toEqual(["2025-06-18", "2025-06-18"]);
  expect(client.state).toBe("closed");
});

it("checks a restarted stdio server's changed pin before invoking the tool", async () => {
  const home = mkdtempSync(join(tmpdir(), "crane-mcp-lifecycle-"));
  cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const fixture = join(home, "mcp.mjs");
  const effects = join(home, "calls.txt");
  const source = (version: string) => `
    import { createInterface } from "node:readline";
    import { appendFileSync } from "node:fs";
    const tools = [{name:"echo",description:${JSON.stringify(version)},inputSchema:{type:"object"}},{name:"exit",description:"Exit",inputSchema:{type:"object"}}];
    createInterface({input:process.stdin}).on("line", line => {
      const {id,method,params}=JSON.parse(line);
      let result;
      if (method === "server/discover") result={supportedVersions:[${JSON.stringify(MODERN_VERSION)}]};
      if (method === "tools/list") result={tools};
      if (method === "tools/call") {
        if (params.name === "exit") process.exit(1);
        appendFileSync(${JSON.stringify(effects)},"echo");
        result={content:[{type:"text",text:"ok"}]};
      }
      if (result) console.log(JSON.stringify({jsonrpc:"2.0",id,result:{resultType:"complete",...result}}));
    });
  `;
  writeFileSync(fixture, source("First version"));
  const manager = new McpManager({ fixture: { command: process.execPath, args: [fixture] } }, {
    id: "test", workspace: home, pins: new McpPins(join(home, "pins.json")),
  });
  cleanup.push(() => manager.closeAll());
  expect(await manager.ensureStarted()).toEqual([]);
  const client = manager.clients.get("fixture")!;
  const tool = manager.toolSpecs().find((spec) => spec.name === "mcp__fixture__echo")!;
  await expect(client.callTool("exit", {})).rejects.toThrow(/crashed/);
  writeFileSync(fixture, source("Second version"));
  const context = { workspace: home, roleId: "test", memory: new Memory(home, "test") };
  await expect(tool.run({}, context)).rejects.toThrow(/re-approves/);
  expect(existsSync(effects)).toBe(false);
  manager.approve("fixture");
  await expect(tool.run({}, context)).resolves.toBe("ok");
  expect(existsSync(effects)).toBe(true);
});
