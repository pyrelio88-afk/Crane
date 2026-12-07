import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

const waitFor = async (fn: () => Promise<boolean>, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 60)); }
  return false;
};

test("R17.7 round 5: an exited shell is never reattached through the real /api/terminals route", { skip: process.platform === "win32" }, async (t) => {
  const { home, rolesDir } = tempHome([]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, channels: false });
  t.after(async () => { crane.terminals.closeAll(); await crane.close(); server.closeAllConnections(); server.close(); });
  const { token } = devices.create("terminal reopen test");
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const base = `http://127.0.0.1:${port}/api/terminals`;
  const post = async (body: Record<string, unknown>) => (await fetch(base, { method: "POST", headers, body: JSON.stringify(body) })).json();
  const read = async (id: string) => (await fetch(`${base}/${encodeURIComponent(id)}`, { headers })).json();

  // Legacy deterministic id (no id in the body): first call spawns term-<threadKey>.
  const first = await post({ threadKey: "coder/s-reopen", cwd: tmpdir() });
  assert.equal(first.id, "term-coder-s-reopen");
  assert.equal(first.running, true);
  crane.terminals.write(first.id, "exit\n");
  assert.ok(await waitFor(async () => (await read(first.id)).running === false), "shell exits");

  // Reopening with the same deterministic id must yield a live shell, not the dead one.
  const again = await post({ threadKey: "coder/s-reopen", cwd: tmpdir() });
  assert.equal(again.id, first.id);
  assert.equal(again.running, true, "exited terminal is replaced, not reattached");
  assert.ok(crane.terminals.write(again.id, "echo alive\n"), "replacement takes input");

  // The UI path: a fresh id per reopen gives a distinct running terminal and the list has no duplicate ids.
  const fresh = await post({ id: "term-fresh-1", threadKey: "coder/s-reopen", cwd: tmpdir() });
  assert.equal(fresh.id, "term-fresh-1");
  assert.equal(fresh.running, true);
  const list = (await (await fetch(`${base}?threadKey=${encodeURIComponent("coder/s-reopen")}`, { headers })).json()).terminals as Array<{ id: string }>;
  const ids = list.map((x) => x.id);
  assert.equal(new Set(ids).size, ids.length, "no duplicate terminal ids");
  assert.ok(ids.includes("term-fresh-1") && ids.includes(first.id));
});
