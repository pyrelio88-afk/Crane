import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";
import { Crane } from "../src/engine.ts";
import { resolveServeNetwork } from "../src/deploy.ts";
import { startServer } from "../src/server.ts";
import { ensureCert, findOpenssl } from "../src/tls.ts";
import { VideoStudio } from "../src/video.ts";
import { tempHome } from "./helpers.ts";

const ROOT = join(import.meta.dirname, "..");

async function readSseUntil(
  url: string,
  token: string,
  predicate: (events: any[]) => boolean,
  timeoutMs = 5000,
) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const events: any[] = [];
  let streamClosed = false;
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal });
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) { streamClosed = true; break; }
      buf += dec.decode(value, { stream: true });
      let cut: number;
      while ((cut = buf.indexOf("\n\n")) >= 0) {
        const frame = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).replace(/^ /, "")).join("\n");
        if (data) {
          events.push(JSON.parse(data));
          if (predicate(events)) { ac.abort(); break; }
        }
      }
      if (ac.signal.aborted) break;
    }
  } catch (err: any) {
    if (!ac.signal.aborted) throw err;
  } finally {
    clearTimeout(timer);
    try { await reader.cancel(); } catch {}
  }
  return { events, streamClosed };
}

test("phone <-> desktop /api/events SSE hub streams session, mode, settings & video updates live and closes on revocation", async (t) => {
  const { home, rolesDir } = tempHome([
    { id: "r", name: "R", persona: "p", runtime: "agent", tools: [], accounts: [] },
    { id: "video-director", name: "Director", persona: "p", runtime: "agent", tools: [], accounts: [] },
  ]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  t.after(() => { server.close(); rmSync(home, { recursive: true, force: true }); });

  const desktop = devices.create("Desktop");
  const phone = devices.create("Phone");
  const phoneHeaders = { authorization: `Bearer ${phone.token}`, "content-type": "application/json" };

  const busPromise = readSseUntil(
    `http://127.0.0.1:${port}/api/events`,
    desktop.token,
    (evs) => ["ready", "thread_updated", "mode_changed", "settings_updated", "video_updated"].every((tp) => evs.some((e) => e.type === tp)),
  );

  // Wait briefly so initial ready frame settles
  await new Promise((r) => setTimeout(r, 60));

  const sessRes = await fetch(`http://127.0.0.1:${port}/api/roles/r/sessions`, { method: "POST", headers: phoneHeaders, body: "{}" });
  assert.equal(sessRes.status, 200);
  const sess = await sessRes.json() as any;

  const modeRes = await fetch(`http://127.0.0.1:${port}/api/roles/r/sessions/${sess.id}/mode`, { method: "POST", headers: phoneHeaders, body: JSON.stringify({ mode: "plan" }) });
  assert.equal(modeRes.status, 200);

  const curSettings = await (await fetch(`http://127.0.0.1:${port}/api/settings`, { headers: phoneHeaders })).json() as any;
  const patchRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
    method: "PATCH",
    headers: phoneHeaders,
    body: JSON.stringify({ revision: curSettings.revision, values: { serverName: "Synced-PC" } }),
  });
  assert.equal(patchRes.status, 200);

  const vidRes = await fetch(`http://127.0.0.1:${port}/api/roles/video-director/video/projects`, {
    method: "POST",
    headers: phoneHeaders,
    body: JSON.stringify({ brief: "15s coffee reel" }),
  });
  assert.equal(vidRes.status, 201);

  const { events } = await busPromise;
  assert.ok(events.some((e) => e.type === "ready"));
  assert.ok(events.some((e) => e.type === "thread_updated" && e.sessionId === sess.id));
  assert.ok(events.some((e) => e.type === "mode_changed" && e.mode === "plan"));
  assert.ok(events.some((e) => e.type === "settings_updated"));
  assert.ok(events.some((e) => e.type === "video_updated"));

  // Device revocation immediately terminates an open /api/events stream
  const ac = new AbortController();
  const revRes = await fetch(`http://127.0.0.1:${port}/api/events`, { headers: { authorization: `Bearer ${desktop.token}` }, signal: ac.signal });
  const revReader = revRes.body!.getReader();
  await revReader.read();
  const delRes = await fetch(`http://127.0.0.1:${port}/api/devices/${desktop.deviceId}`, { method: "DELETE", headers: phoneHeaders });
  assert.equal(delRes.status, 200);
  const nextChunk = await Promise.race([
    revReader.read(),
    new Promise((_, rej) => setTimeout(() => rej(new Error("stream did not close on revocation")), 3000)),
  ]) as { done?: boolean; value?: Uint8Array };
  assert.equal(nextChunk.done, true);
  ac.abort();
});

test("desktop --lan --tls network policy and TLS fingerprint256 connection metadata", async (t) => {
  assert.deepEqual(resolveServeNetwork({ desktop: true, lan: true, tls: true }), { host: "0.0.0.0", tls: true, apiOnly: false });
  assert.throws(() => resolveServeNetwork({ desktop: true, tls: true }), /--tls without --lan/);

  if (!findOpenssl()) { t.skip("openssl not installed"); return; }
  const { home, rolesDir } = tempHome([{ id: "r", name: "R", persona: "p", runtime: "chat", tools: [], accounts: [] }]);
  const cert = ensureCert(home, ["192.168.50.7"]);
  const crane = new Crane({ home, rolesDir });
  const { server, port, devices } = await startServer(crane, {
    port: 0,
    automations: false,
    tls: { key: cert.key, cert: cert.cert, fingerprint256: cert.fingerprint256 },
  });
  t.after(() => { server.close(); rmSync(home, { recursive: true, force: true }); });

  const { token } = devices.create("Test");
  const https = await import("node:https");
  const conn = await new Promise<any>((resolve, reject) => {
    const req = https.request({ hostname: "127.0.0.1", port, path: "/api/connection", ca: cert.cert, headers: { authorization: `Bearer ${token}` } }, (res) => {
      let s = ""; res.setEncoding("utf8"); res.on("data", (c) => (s += c)); res.on("end", () => resolve(JSON.parse(s)));
    });
    req.on("error", reject); req.end();
  });
  assert.equal(conn.tls, true);
  assert.equal(conn.tlsFingerprint256, cert.fingerprint256);
});

test("Electron desktop and Android native client contracts are valid", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "desktop/electron/package.json"), "utf8"));
  assert.ok(pkg.build.files.includes("preload.cjs"));
  assert.ok(pkg.build.files.includes("redact.mjs"));
  assert.ok(pkg.build.files.includes(".generated/**/*"));

  const preload = readFileSync(join(ROOT, "desktop/electron/preload.cjs"), "utf8");
  assert.doesNotThrow(() => new vm.Script(preload, { filename: "preload.cjs" }));
  assert.match(preload, /CraneDesktop/);
  assert.match(preload, /getPhoneAccess/);
  assert.match(preload, /setPhoneAccess/);

  const mainMjs = readFileSync(join(ROOT, "desktop/electron/main.mjs"), "utf8");
  assert.match(mainMjs, /preload\.cjs/);
  assert.match(mainMjs, /crane-desktop:get-phone-access/);
  assert.match(mainMjs, /crane-desktop:set-phone-access/);
  assert.match(mainMjs, /certificate-error/);
  assert.match(mainMjs, /CRANE_DESKTOP_SMOKE_TEST/);
  assert.match(mainMjs, /\[data-shell="unified"\]/);
  assert.match(mainMjs, /renderer=unified-shell navigation=ok/);
  assert.doesNotMatch(mainMjs, /\.crane-mode-trigger|#crane-mode-menu/);
  assert.doesNotMatch(mainMjs, /choosePhoneAccess\(true\)/);

  const java = readFileSync(join(ROOT, "android/app/src/main/java/ai/crane/android/MainActivity.java"), "utf8");
  assert.match(java, /b0 == 100 && b1 >= 64 && b1 <= 127/, "Tailscale CGNAT allowed");
  assert.match(java, /cert256/, "TLS certificate pin parsed");
  assert.match(java, /MessageDigest\.getInstance\("SHA-256"\)/);
  assert.match(java, /\/api\/events/);
  assert.match(java, /\/mode/);
  assert.match(java, /\/checkpoints/);
  assert.match(java, /\/approvals\//);
  assert.match(java, /\/video\/projects/);
  assert.match(java, /card-placeholder/);
  assert.ok(existsSync(join(ROOT, "android/gradle/wrapper/gradle-wrapper.properties")));
});

test("video director card, OpenDyslexic asset, and corrupt-data resilience", async (t) => {
  const director = JSON.parse(readFileSync(join(ROOT, "roles/video-director.json"), "utf8"));
  // The video director ships as a real role card (no longer the empty placeholder).
  assert.equal(director.avatar, "crane:director");
  assert.ok(!director.tags.includes("card-placeholder"));
  assert.ok(director.persona.length > 200 && /分镜/.test(director.persona));
  assert.ok(director.greeting.trim().length > 0);
  assert.ok(Array.isArray(director.worldbook) && director.worldbook.length >= 1);
  assert.ok(director.tools.includes("video_plan") && director.permissions.exec === "deny");

  // Corrupt video directory & corrupt usage lines never crash callers
  const { home, rolesDir } = tempHome([director]);
  const crane = new Crane({ home, rolesDir });
  const ws = crane.agent("video-director").role.workspace!;
  const badProjDir = join(ws, ".crane", "video", "projects", "corrupt-dir");
  mkdirSync(badProjDir, { recursive: true });
  writeFileSync(join(badProjDir, "project.json"), "{not-valid-json");
  assert.doesNotThrow(() => new VideoStudio().listProjects(ws));

  // A corrupt usage ledger line is skipped; the rest still counts.
  mkdirSync(join(home, "usage"), { recursive: true });
  writeFileSync(join(home, "usage", "2026-11.jsonl"), "{\"ts\":\"2026-11-01T00:00:00Z\",\"role\":\"video-director\",\"account\":\"a\",\"provider\":\"openai\",\"model\":\"gpt-4o\",\"input\":10,\"output\":5,\"latencyMs\":1,\"status\":\"ok\",\"cost\":null}\ncorrupt-json-line\n");
  const ledgerSummary = crane.ledger.summary({ since: new Date("2026-11-01T00:00:00Z") });
  assert.equal(ledgerSummary.totals.calls, 1);
  assert.equal(ledgerSummary.totals.input, 10);

  // OpenDyslexic asset served + cross-site pool import blocked
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  t.after(() => { server.close(); rmSync(home, { recursive: true, force: true }); });
  const fontRes = await fetch(`http://127.0.0.1:${port}/fonts/OpenDyslexic-Regular.woff2`);
  assert.equal(fontRes.status, 200);
  const { token } = devices.create("Desk");
  const xsite = await fetch(`http://127.0.0.1:${port}/api/pool/import-uri`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "sec-fetch-site": "cross-site", "content-type": "application/json" },
    body: JSON.stringify({ uri: "crane://import-provider?preset=ollama" }),
  });
  assert.equal(xsite.status, 403);
});

test("android: the phone shows the pairing check code and derives it exactly as the server does", async () => {
  const { createHash } = await import("node:crypto");
  const { pairCheckCode } = await import("../src/auth.ts");
  const java = readFileSync(join(ROOT, "android/app/src/main/java/ai/crane/android/MainActivity.java"), "utf8");
  const fn = java.slice(java.indexOf("static String pairCheckCode("), java.indexOf("private void showPairCheck("));
  // replay the Java steps with the regexes and prefix read from the Java source itself
  const res = [...fn.matchAll(/replaceAll\("([^"]+)", ""\)/g)].map((m) => new RegExp(m[1].replace(/\\\\/g, "\\"), "g"));
  const prefix = /\("(crane-pair-check\|)" \+ norm \+ "\|" \+ tls\)/.exec(fn);
  assert.equal(res.length, 2); assert.ok(prefix);
  const javaCheck = (code: string, cert: string) => {
    const h = createHash("sha256").update(`${prefix![1]}${code.replace(res[0], "").toUpperCase()}|${cert.replace(res[1], "").toUpperCase()}`).digest("hex").toUpperCase();
    return `${h.slice(0, 4)}-${h.slice(4, 8)}`;
  };
  for (const [code, cert] of [["ab12-cd34", ""], ["X9Y8Z7", "aa:bb:cc:dd:ee"], ["123 456", "AB CD EF 01"]]) assert.equal(javaCheck(code, cert), pairCheckCode(code, cert), `${code} / ${cert}`);
  assert.match(java, /String serverCheck = result\.optString\("check", ""\);/);
  assert.match(java, /showPairCheck\(shownCheck, mismatch\)/);
  assert.match(java, /tr\("核对码不一致", "Check codes differ"\)/);
});
