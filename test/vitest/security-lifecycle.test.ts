// @vitest-environment node
import childProcess from "node:child_process";
import { createServer, type RequestListener } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PluginHost } from "../../src/plugins/host-worker.ts";
import { PluginRegistry } from "../../src/plugins/registry.ts";
import { readSecrets, SecretStoreError, writeSecrets } from "../../src/security/secret-store.ts";

const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

function temporaryHome() {
  const path = mkdtempSync(join(tmpdir(), "crane-secret-lifecycle-"));
  cleanup.push(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

it.skipIf(process.platform !== "win32")("caches DPAPI only for unchanged encrypted bytes and returns an independent copy", () => {
  const home = temporaryHome();
  const first = join(home, "one.json");
  const second = join(home, "two.json");
  writeSecrets(first, { token: "synthetic-first" });
  writeSecrets(second, { token: "synthetic-other" });
  const spawn = vi.spyOn(childProcess, "spawnSync");
  const original = readSecrets(first);
  original.token = "changed by caller";
  expect(readSecrets(first)).toEqual({ token: "synthetic-first" });
  expect(spawn).toHaveBeenCalledTimes(1);

  writeFileSync(first, readFileSync(second));
  expect(readSecrets(first)).toEqual({ token: "synthetic-other" });
  expect(spawn).toHaveBeenCalledTimes(2);
  writeFileSync(first, "{invalid");
  expect(() => readSecrets(first)).toThrow(SecretStoreError);
}, 15000);

async function serve(listener: RequestListener) {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture must have a TCP address");
  return new URL(`http://127.0.0.1:${address.port}`);
}

it("keeps a restricted plugin fetch from automatically following a redirect to an unapproved endpoint", async () => {
  let secondaryHits = 0;
  const secondary = await serve((_req, res) => { secondaryHits++; res.end("secondary"); });
  const trusted = await serve((req, res) => {
    if (req.url === "/redirect") res.writeHead(302, { location: secondary.href });
    res.end("trusted");
  });
  const home = temporaryHome();
  const entryPath = join(home, "fixture.mjs");
  writeFileSync(entryPath, `await new Promise((resolve) => setTimeout(resolve, 100));
  export default { async listModels(ctx) {
    const response = await fetch(ctx.url);
    return await response.text();
  } };`);
  const registry = new PluginRegistry(home);
  const now = Date.now();
  const id = "redirect-fixture";
  registry.recordInstall({
    id, kind: "provider-auth", name: "Redirect fixture", version: "1.0.0", enabled: true, installDir: home,
    entryPath, source: { type: "local", path: home }, riskStatus: "active", egressAllow: [trusted.host],
    agents: ["*"], installedAt: now, updatedAt: now,
  });
  const host = new PluginHost(home, registry);
  cleanup.push(() => host.closeAll());
  const invoke = () => host.invoke(id, "listModels", [{ url: trusted.href }]);
  await expect(Promise.all([invoke(), invoke()])).resolves.toEqual(["trusted", "trusted"]);
  await expect(host.invoke(id, "listModels", [{ url: new URL("/redirect", trusted.href).href }])).rejects.toThrow();
  expect(secondaryHits).toBe(0);
  await Promise.all([host.stopPlugin(id), host.stopPlugin(id)]);
  expect(() => rmSync(home, { recursive: true, force: true })).not.toThrow();
});
