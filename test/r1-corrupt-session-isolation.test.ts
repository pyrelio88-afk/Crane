import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempHome } from "./helpers.ts";
import { Crane } from "../src/engine.ts";
import { SessionCorruptError } from "../src/session.ts";
import { startServer } from "../src/server.ts";

const ROLE = { id: "r", name: "r", persona: "p", runtime: "chat", accounts: [] } as any;
const BAD = "{not json}\n" + JSON.stringify({ type: "user", text: "x", id: 2, ts: 1, turn: 1 }) + "\n";
function setup() {
  const crane = new Crane(tempHome([ROLE]));
  const dir = dirname(crane.agent("r").memory.sessionPath("x"));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "1-good.jsonl"), [
    { type: "session_start", v: 2, roleId: "r", id: 1, ts: 1, turn: 0 },
    { type: "user", text: "hello good", id: 2, ts: 2, turn: 1 },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n");
  writeFileSync(join(dir, "2-bad.jsonl"), BAD);
  return { crane, dir };
}

test("one corrupt session file does not block recover, lists or search; bytes are preserved", () => {
  const { crane, dir } = setup();
  assert.doesNotThrow(() => crane.recover());
  const list = crane.sessions("r");
  assert.ok(list.some((s) => s.id === "1-good" && !("corrupt" in s)));
  assert.ok(list.some((s) => s.id === "2-bad" && "corrupt" in s));
  const hits = crane.search("hello");
  assert.ok(hits.length >= 1 && hits.every((h: any) => h.id === "1-good"));
  assert.throws(() => crane.session("r", "2-bad"), (e: any) => e instanceof SessionCorruptError && e.status === 409);
  assert.equal(readFileSync(join(dir, "2-bad.jsonl"), "utf8"), BAD);
});

test("server starts with recovery on and /api/threads flags the corrupt thread", async () => {
  const { crane } = setup();
  const { server, port, devices } = await startServer(crane, { host: "127.0.0.1", port: 0, automations: false, channels: false });
  try {
    const { token } = devices.create("t");
    const res = await fetch(`http://127.0.0.1:${port}/api/threads`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    const body: any[] = await res.json() as any;
    assert.ok(body.some((t) => t.id === "1-good" && !t.corrupt));
    assert.ok(body.some((t) => t.id === "2-bad" && t.corrupt === true));
    const open = await fetch(`http://127.0.0.1:${port}/api/roles/r/sessions/2-bad`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(open.status, 409);
  } finally { server.closeAllConnections?.(); server.close(); }
});
