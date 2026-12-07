// R1-A · B02/B42: a terminal with a missing cwd or shell never takes Core (or the Electron main process) down.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersistentPtyHost } from "../src/pty-host.ts";
import { crashHandlers } from "../src/crash-guard.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const waitFor = async (fn: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error("timeout"); await new Promise((r) => setTimeout(r, 20)); }
};

for (const [name, load] of [
  ["core", async () => PersistentPtyHost],
  ["electron", async () => (await import("../desktop/electron/pty-host.mjs")).PersistentPtyHost],
] as const) {
  test(`B02 ${name} pty-host: missing cwd is a 400, missing shell is a system line, never a crash`, async (t) => {
    const Host = await load();
    const host = new Host();
    t.after(() => host.closeAll());
    assert.throws(() => host.ensure("a", { cwd: "/definitely/not/here" }), (e: any) => e.status === 400);
    const file = join(mkdtempSync(join(tmpdir(), "crane-pty-")), "x");
    assert.throws(() => host.ensure("b", { cwd: file }), (e: any) => e.status === 400);
    const snap = host.ensure("c", { cwd: tmpdir(), command: "/definitely/not/a/shell-binary" });
    assert.equal(snap.id, "c");
    await waitFor(() => host.read("c")!.running === false);
    const after = host.read("c")!;
    assert.equal(after.exitCode, -1);
    assert.ok(after.lines.some((l: any) => l.stream === "system" && /spawn failed/.test(l.text)), JSON.stringify(after.lines));
    assert.equal(host.write("c", "echo hi\n"), false);
  });
}

test("B02 POST /api/terminals with a missing cwd returns 400 and Core keeps serving", async (t) => {
  const crane = new Crane(tempHome([]));
  const { server, port, devices } = await startServer(crane, { port: 0, recover: false, automations: false, channels: false });
  t.after(() => new Promise<void>((r) => { crane.terminals.closeAll(); server.closeAllConnections(); server.close(() => r()); }));
  const { token } = devices.create("t");
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const r = await fetch(`http://127.0.0.1:${port}/api/terminals`, { method: "POST", headers: h, body: JSON.stringify({ cwd: "/nope/nope", threadKey: "x" }) });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error, /does not exist/);
  const r2 = await fetch(`http://127.0.0.1:${port}/api/terminals`, { method: "POST", headers: h, body: JSON.stringify({ cwd: "/nope/nope", command: "ls" }) });
  assert.equal(r2.status, 400);
  await new Promise((res) => setTimeout(res, 100));
  const ok = await fetch(`http://127.0.0.1:${port}/api/status`, { headers: h });
  assert.equal(ok.status, 200);
});

test("B02 crash guard logs + audits stray errors and only exits on a burst", async () => {
  const logs: string[] = [];
  const audits: string[] = [];
  const details: unknown[] = [];
  const exits: number[] = [];
  const h = crashHandlers({ log: (m) => logs.push(m), audit: (kind, data) => { audits.push(kind); details.push(data); }, exit: (c) => exits.push(c), maxErrors: 2, windowMs: 10_000 });
  h.onException(new Error("boom-1 fixture.operator@example.test Authorization: Bearer fixture-access-key"));
  h.onRejection(new Error("boom-2"));
  assert.deepEqual(audits, ["core_uncaught_exception", "core_unhandled_rejection"]);
  assert.ok(logs.some((l) => l.includes("boom-1")));
  assert.doesNotMatch(JSON.stringify([logs, details]), /fixture\.operator|fixture-access-key/);
  assert.deepEqual(exits, []);
  h.onException(new Error("boom-3"));
  assert.deepEqual(exits, [1]);
});
