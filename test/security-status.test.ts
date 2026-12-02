import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { securityStatus, hardenSecrets } from "../src/security/status.ts";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";

test("secret-file audit: reports owner-only vs readable-by-others, missing files are fine, harden only tightens", () => {
  const home = mkdtempSync(join(tmpdir(), "crane-sec-"));
  mkdirSync(join(home, "secrets"), { mode: 0o700 });
  writeFileSync(join(home, "secrets", "keys.json"), "{}", { mode: 0o644 });
  writeFileSync(join(home, "devices.json"), "{}", { mode: 0o600 });
  chmodSync(join(home, "secrets", "keys.json"), 0o644);
  if (process.platform !== "win32") {
    let st = securityStatus(home, "linux");
    assert.equal(st.supported, true);
    assert.equal(st.ok, false);
    const keys = st.files.find((f) => f.id === "keys")!;
    assert.deepEqual({ exists: keys.exists, mode: keys.mode, ok: keys.ok, want: keys.want }, { exists: true, mode: "0644", ok: false, want: "0600" });
    assert.equal(st.files.find((f) => f.id === "devices")!.ok, true);
    assert.equal(st.files.find((f) => f.id === "token")!.exists, false);
    assert.ok(st.files.every((f) => !f.path.startsWith("/")), "paths are relative to the Crane home");
    assert.deepEqual(hardenSecrets(home, "linux"), ["keys"]);
    assert.equal(statSync(join(home, "secrets", "keys.json")).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(home, "secrets", "keys.json"), "utf8"), "{}", "content untouched");
    st = securityStatus(home, "linux");
    assert.equal(st.ok, true);
    assert.deepEqual(hardenSecrets(home, "linux"), [], "nothing left to tighten");
  } else {
    const simLinux = securityStatus(home, "linux");
    assert.equal(simLinux.supported, true);
    assert.equal(simLinux.ok, false);
    assert.equal(simLinux.files.find((f) => f.id === "token")!.exists, false);
    assert.ok(simLinux.files.every((f) => !f.path.startsWith("/")), "paths are relative to the Crane home");
  }
  const win = securityStatus(home, "win32");
  assert.equal(win.supported, false);
  assert.deepEqual(hardenSecrets(home, "win32"), []);
});

test("secret-file audit over HTTP, harden is audited", async (t) => {
  const dirs = tempHome([{ id: "r", name: "r", persona: "p", runtime: "chat", accounts: [] }]);
  const crane = new Crane(dirs);
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  const { token } = devices.create("sec-test");
  t.after(async () => { await crane.close(); server.closeAllConnections(); await new Promise<void>((d) => server.close(() => d())); });
  const h = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const st = await (await fetch(`http://127.0.0.1:${port}/api/security`, { headers: h })).json();
  assert.ok(Array.isArray(st.files) && st.files.some((f: any) => f.id === "devices" && f.exists));
  const r = await (await fetch(`http://127.0.0.1:${port}/api/security/harden`, { method: "POST", headers: h, body: "{}" })).json();
  assert.ok(Array.isArray(r.changed));
  assert.ok(crane.audit.tail(20).some((e: any) => e.type === "secrets_hardened" || e.action === "secrets_hardened" || JSON.stringify(e).includes("secrets_hardened")));
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/security`)).status, 401, "needs a device token");
});
