import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { request as httpRequest, type ServerResponse } from "node:http";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, readSSE, tempHome } from "./helpers.ts";

const eventsPath = "/api/roles/r/sessions/s/events";
const backlogLimit = 1024 * 1024;

async function setup(t: TestContext, modelUrl?: string) {
  const dirs = tempHome([{
    id: "r", name: "Boundary test", persona: "Test only", runtime: "chat", tools: [],
    snapshots: { enabled: false }, skills: [], projectInstructions: false,
    accounts: modelUrl ? [{ id: "a", provider: "openai", baseUrl: modelUrl, model: "m", apiKey: "local-test-key" }] : [{ id: "shared", use: "*" }],
  }]);
  const crane = new Crane({ ...dirs, userHome: dirs.home });
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", recover: false, automations: false });
  const device = devices.create("Boundary test");
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await crane.close();
    rmSync(dirs.home, { recursive: true, force: true });
  });
  const request = (path: string, init: RequestInit = {}) => fetch(base + path, { signal: AbortSignal.timeout(5000), ...init });
  const auth = { authorization: `Bearer ${device.token}` };
  const api = (path: string, init: RequestInit = {}) => request(path, { ...init, headers: { ...auth, ...init.headers } });
  const pair = (code: string, headers: Record<string, string>) => request("/api/pair", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ code, name: "Paired browser" }),
  });
  return { crane, server, port, devices, device, base, auth, request, api, pair };
}

test("HTTP boundary: cross-origin pair is rejected before consuming codes or the failure budget", async (t) => {
  const { pair, devices, base } = await setup(t);
  const { code } = devices.createPairing();
  const blocked = [
    "https://foreign.example", "null", "file://", "file:///local", "ftp://127.0.0.1", "not-an-origin", "",
    `${base}.foreign.example`, `${base}/path`, `${base}?q=1`, `${base}#fragment`,
    base.replace("://", "://user@"), `${base} https://foreign.example`,
  ];
  // More than 20 rejected requests must not hit pairing's separate brute-force budget.
  for (const origin of [...blocked, ...blocked]) {
    const response = await pair(code, { origin });
    assert.equal(response.status, 403, origin);
    assert.equal(response.headers.get("cache-control"), "no-store");
    await response.text();
  }
  for (const headers of [{ "sec-fetch-site": "cross-site" }, { origin: base, "sec-fetch-site": "cross-site" }] as Record<string, string>[]) {
    const response = await pair(code, headers);
    assert.equal(response.status, 403);
    await response.text();
  }
  assert.equal(devices.list().length, 1);
  const accepted = await pair(code, { origin: base, "sec-fetch-site": "same-origin" });
  assert.equal(accepted.status, 200);
  assert.ok((await accepted.json()).token);
  const reused = await pair(code, { origin: base });
  assert.equal(reused.status, 401);
  await reused.text();
  // HTTPS Origin on a plain Node HTTP connection is intentional for TLS-terminating proxies.
  const httpsPair = await pair(devices.createPairing().code, { origin: base.replace("http:", "https:") });
  assert.equal(httpsPair.status, 200);
  await httpsPair.text();
});

test("HTTP boundary: cross-origin ticket mint/use is rejected without consuming the ticket", async (t) => {
  const { api, request, base } = await setup(t);
  const blockedMint = await api("/api/tickets", { method: "POST", headers: { origin: "https://foreign.example" } });
  assert.equal(blockedMint.status, 403);
  await blockedMint.text();
  const minted = await api("/api/tickets", { method: "POST", headers: { origin: base } });
  const { ticket } = await minted.json();
  assert.equal(typeof ticket, "string");
  const path = `${eventsPath}?ticket=${ticket}&stream=0`;
  for (const headers of [{ origin: "https://foreign.example" }, { "sec-fetch-site": "cross-site" }, { origin: "null" }] as Record<string, string>[]) {
    const blocked = await request(path, { headers });
    assert.equal(blocked.status, 403);
    await blocked.text();
  }
  const accepted = await request(path, { headers: { origin: base } });
  assert.equal(accepted.status, 200);
  assert.deepEqual((await accepted.json()).events, []);
  const reused = await request(path);
  assert.equal(reused.status, 401);
  await reused.text();
});

test("HTTP boundary: CLI bearer works, loopback and forwarded headers never grant auth", async (t) => {
  const { request, api, base, port, auth } = await setup(t);
  const cli = await api("/api/health");
  assert.equal(cli.status, 200);
  await cli.text();
  const forwarded = { "x-forwarded-for": "127.0.0.1", "x-forwarded-host": "trusted.example", "x-forwarded-proto": "https", forwarded: "for=127.0.0.1;host=trusted.example;proto=https" };
  for (const headers of [{}, forwarded, { ...forwarded, origin: base }, { "sec-fetch-site": "same-origin" }] as Record<string, string>[]) {
    const response = await request("/api/health", { headers });
    assert.equal(response.status, 401);
    await response.text();
  }
  const forged = await api("/api/health", { headers: { ...forwarded, origin: "https://trusted.example" } });
  assert.equal(forged.status, 403);
  await forged.text();
  // Use node:http to control the actual Host and absolute-form target (fetch normalizes them).
  for (const [host, origin, path, expected] of [
    ["crane.example:443", "https://crane.example", "/api/health", 200],
    ["CRANE.example:80", "http://crane.example", "/api/health", 200],
    ["crane.example:444", "https://crane.example", "/api/health", 403],
    [`127.0.0.1:${port}`, "https://foreign.example", "https://foreign.example/api/health", 403],
  ] as const) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest({ hostname: "127.0.0.1", port, path, headers: { ...auth, host, origin }, signal: AbortSignal.timeout(5000) }, (res) => {
        res.resume();
        res.on("error", reject);
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(status, expected, `${host} / ${origin}`);
  }
});

test("static HTTP responses deny framing, sniffing and referrers without disabling inline scripts", async (t) => {
  const { request } = await setup(t);
  for (const [path, status] of [["/", 200], ["/icon.png", 200], ["/not-present", 404], ["/%XX", 404]] as const) {
    const response = await request(path);
    assert.equal(response.status, status);
    assert.equal(response.headers.get("content-security-policy"), "frame-ancestors 'none'");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    await response.text();
  }
});

test("HTTP session cursors: malformed/unsafe/future values reset safely for both JSON and SSE", async (t) => {
  const { crane, api } = await setup(t);
  const log = crane.session("r", "s");
  log.append({ type: "user", text: "history" });
  const invalid = ["", " ", "-1", "1.5", "NaN", "Infinity", "-Infinity", "1e0", "0x1", "9007199254740992", "1,2", "9".repeat(100)];
  for (const stream of ["", "&stream=0"]) {
    for (const value of [...invalid, String(log.lastId + 1), String(Number.MAX_SAFE_INTEGER)]) {
      const expected = invalid.includes(value) ? 400 : 409;
      for (const [path, headers] of [
        [`${eventsPath}?since=${encodeURIComponent(value)}${stream}`, {}],
        [`${eventsPath}?${stream.slice(1)}`, { "last-event-id": value }],
      ] as const) {
        const response = await api(path, { headers });
        assert.equal(response.status, expected, `${path}, header=${value}`);
        assert.match(response.headers.get("content-type")!, /application\/json/);
        assert.deepEqual(await response.json(), { error: "cursor_reset", lastEventId: log.lastId });
      }
    }
  }
  const duplicate = await api(`${eventsPath}?since=0&since=1`);
  assert.equal(duplicate.status, 400);
  await duplicate.text();
  const explicit = await api(`${eventsPath}?since=0&stream=0`, { headers: { "last-event-id": "bad" } });
  assert.equal(explicit.status, 200, "explicit since retains precedence over Last-Event-ID");
  assert.deepEqual((await explicit.json()).events, log.all());
  const empty = await api("/api/roles/r/sessions/empty/events?since=0&stream=0");
  assert.deepEqual((await empty.json()).events, []);
});

test("HTTP SSE: since=0 fully replays; independent resumes deliver replay plus live exactly once", async (t) => {
  const { crane, api } = await setup(t);
  const log = crane.session("r", "s");
  const user = log.append({ type: "user", text: "old" });
  const oldDone = log.append({ type: "done", text: "old answer", status: "done" });
  const full = await readSSE(await api(`${eventsPath}?since=0`), undefined, (e) => e.id === oldDone.id);
  assert.deepEqual(full.map((e) => e._sseId), log.all().map((e) => e.id));
  const a = await api(`${eventsPath}?since=${user.id}`);
  const b = await api(eventsPath, { headers: { "last-event-id": String(oldDone.id) } });
  const next = log.append({ type: "user", text: "new" });
  const done = log.append({ type: "done", text: "new answer", status: "done" });
  const [seenA, seenB] = await Promise.all([a, b].map((res) => readSSE(res, undefined, (e) => e.id === done.id)));
  assert.deepEqual(seenA.map((e) => e._sseId), [oldDone.id, next.id, done.id]);
  assert.deepEqual(seenB.map((e) => e._sseId), [next.id, done.id]);
  const atEnd = await api(`${eventsPath}?since=${done.id}&stream=0`);
  assert.deepEqual((await atEnd.json()).events, []);
});

/** Replace only a marked response's transport with a non-draining, byte-counting sink. */
function stalledSink(server: Awaited<ReturnType<typeof startServer>>["server"], fillAfterGreeting = false) {
  const captured = Promise.withResolvers<ServerResponse>();
  const closed = Promise.withResolvers<void>();
  const state = { bytes: 0, peak: 0, writes: 0 };
  server.prependListener("request", (req, res) => {
    if (req.headers["x-test-sink"] !== "stalled") return;
    const write = res.write.bind(res);
    Object.defineProperty(res, "writableLength", { configurable: true, get: () => state.bytes });
    res.write = (chunk: string | Uint8Array) => {
      assert.equal(res.destroyed || res.writableEnded, false, "no write after end/destroy reaches transport");
      state.writes++;
      if (chunk === ": crane\n\n") {
        if (fillAfterGreeting) state.bytes = backlogLimit;
        return write(chunk);
      }
      state.bytes += typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
      state.peak = Math.max(state.peak, state.bytes);
      return false;
    };
    res.once("close", () => closed.resolve());
    captured.resolve(res);
  });
  return { state, captured: captured.promise, closed: closed.promise };
}

function trackSubscriptions(t: TestContext, log: ReturnType<Crane["session"]>) {
  const state = { active: 0, removed: 0 };
  const subscribe = log.subscribe.bind(log);
  t.mock.method(log, "subscribe", (...args: Parameters<typeof log.subscribe>) => {
    state.active++;
    const unsub = subscribe(...args);
    return () => { state.active--; state.removed++; unsub(); };
  });
  return state;
}

test("HTTP SSE controlled sink: UTF-8 backlog is bounded per response and other readers survive", async (t) => {
  const { crane, server, api } = await setup(t);
  const log = crane.session("r", "s");
  const tracked = trackSubscriptions(t, log);
  const sink = stalledSink(server);
  const response = await api(eventsPath, { headers: { "x-test-sink": "stalled" } });
  const res = await sink.captured;
  const thought = { type: "thought" as const, text: "界".repeat(64 * 1024) };
  for (let i = 0; i < 5; i++) log.ephemeral(thought);
  assert.equal(res.destroyed, false);
  assert.ok(sink.state.peak > backlogLimit / 2);
  const healthy = await api(eventsPath);
  log.ephemeral(thought);
  assert.equal(res.destroyed, true);
  assert.ok(sink.state.peak <= backlogLimit);
  assert.equal(tracked.active, 1, "only the slow reader is unsubscribed");
  const seen = await readSSE(healthy, undefined, (e) => e.type === "thought");
  assert.equal(seen[0].text, thought.text);
  await sink.closed;
  await response.body!.cancel().catch(() => {});
  const writes = sink.state.writes;
  log.ephemeral({ type: "status", text: "after close" });
  res.write(": ping\n\n");
  assert.equal(sink.state.writes, writes);
  const health = await api("/api/health");
  assert.equal(health.status, 200);
  await health.text();
});

test("HTTP SSE controlled sink: synchronous replay overflow unsubscribes and clears heartbeat", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { crane, server, api } = await setup(t);
  const log = crane.session("r", "s");
  log.append({ type: "user", text: "replay" });
  const tracked = trackSubscriptions(t, log);
  const clear = t.mock.method(globalThis, "clearInterval");
  const sink = stalledSink(server, true);
  // A destroyed stream can fail before headers arrive or while reading the body.
  const finished = api(`${eventsPath}?since=0`, { headers: { "x-test-sink": "stalled" } })
    .then((res) => res.arrayBuffer()).catch(() => {});
  const res = await sink.captured;
  await sink.closed;
  await finished;
  assert.equal(res.destroyed, true);
  assert.deepEqual(tracked, { active: 0, removed: 1 });
  assert.equal(clear.mock.calls.length, 1);
  const writes = sink.state.writes;
  t.mock.timers.tick(30_000);
  log.ephemeral({ type: "status", text: "after replay overflow" });
  assert.equal(sink.state.writes, writes);
});

test("HTTP SSE: client close and heartbeat racing end both clean up without write-after-end", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { crane, server, api } = await setup(t);
  const tracked = trackSubscriptions(t, crane.session("r", "s"));
  const clear = t.mock.method(globalThis, "clearInterval");
  for (const endFromServer of [false, true]) {
    const captured = Promise.withResolvers<ServerResponse>();
    server.prependOnceListener("request", (_req, res) => captured.resolve(res));
    const response = await api(eventsPath);
    const res = await captured.promise;
    const closed = once(res, "close");
    assert.equal(tracked.active, 1);
    if (endFromServer) {
      res.end();
      t.mock.timers.tick(15_000); // heartbeat can run before the response's finish/close callback.
      await response.text();
    } else {
      await response.body!.cancel();
    }
    await closed;
    assert.equal(tracked.active, 0);
    assert.equal(res.write(": ping\n\n"), false);
  }
  assert.equal(tracked.removed, 2);
  assert.equal(clear.mock.calls.length, 2);
});

test("HTTP POST messages keeps the current turn's firstEventId instead of replaying old turns", async (t) => {
  const model = await fakeModel([{ text: "first answer" }, { text: "second answer" }]);
  t.after(() => model.close());
  const { api } = await setup(t, model.url);
  const send = (text: string) => api("/api/roles/r/sessions/s/messages", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }),
  });
  const first = await readSSE(await send("first"));
  const second = await readSSE(await send("second"));
  assert.deepEqual(second.filter((e) => e.type === "user").map((e) => e.text), ["second"]);
  assert.equal(second.filter((e) => e.type === "done").length, 1);
  assert.equal(second.at(-1).text, "second answer");
  assert.ok(second.filter((e) => e._sseId).every((e) => e._sseId > first.at(-1)._sseId));
});

test("HTTP session timeline: paged catch-up, limit bounds, epoch cursor_reset, and session_state SSE", async (t) => {
  const { crane, api } = await setup(t);
  const log = crane.session("r", "s");
  log.append({ type: "user", text: "turn 1" });
  log.append({ type: "assistant", text: "reply 1" });
  log.append({ type: "done", text: "reply 1", status: "done" });
  log.append({ type: "user", text: "turn 2" });
  log.append({ type: "assistant", text: "reply 2" });
  const all = log.all(); // includes synthetic session_start (id=1) -> 6 events

  // Multi-page catch-up using limit=2 and epoch continuity
  const p1Res = await api(`${eventsPath}?stream=0&since=0&limit=2`);
  assert.equal(p1Res.status, 200);
  const p1 = await p1Res.json();
  assert.equal(p1.running, false);
  assert.equal(typeof p1.epoch, "string");
  assert.ok(p1.epoch.length > 0);
  assert.equal(p1.hasMore, true);
  assert.deepEqual(p1.events.map((e: any) => e.id), [all[0].id, all[1].id]);

  const p2Res = await api(`${eventsPath}?stream=0&since=${p1.events.at(-1).id}&limit=2&epoch=${encodeURIComponent(p1.epoch)}`);
  assert.equal(p2Res.status, 200);
  const p2 = await p2Res.json();
  assert.equal(p2.epoch, p1.epoch);
  assert.equal(p2.hasMore, true);
  assert.deepEqual(p2.events.map((e: any) => e.id), [all[2].id, all[3].id]);

  const p3Res = await api(`${eventsPath}?stream=0&since=${p2.events.at(-1).id}&limit=2&epoch=${encodeURIComponent(p1.epoch)}`);
  assert.equal(p3Res.status, 200);
  const p3 = await p3Res.json();
  assert.equal(p3.epoch, p1.epoch);
  assert.equal(p3.hasMore, false);
  assert.deepEqual(p3.events.map((e: any) => e.id), [all[4].id, all[5].id]);

  // 400 limit_must_be_1_to_200 for out-of-range or malformed limits
  for (const badLimit of ["0", "201", "-5", "1.5", "abc", ""]) {
    const res = await api(`${eventsPath}?stream=0&since=0&limit=${encodeURIComponent(badLimit)}`);
    assert.equal(res.status, 400, `limit=${badLimit}`);
    assert.deepEqual(await res.json(), { error: "limit_must_be_1_to_200" });
  }

  // 409 cursor_reset on wrong epoch or since > lastId
  const wrongEpoch = await api(`${eventsPath}?stream=0&since=0&limit=10&epoch=wrong-epoch`);
  assert.equal(wrongEpoch.status, 409);
  assert.deepEqual(await wrongEpoch.json(), { error: "cursor_reset", lastEventId: log.lastId });

  const futureSince = await api(`${eventsPath}?stream=0&since=${log.lastId + 1}&limit=10&epoch=${encodeURIComponent(p1.epoch)}`);
  assert.equal(futureSince.status, 409);
  assert.deepEqual(await futureSince.json(), { error: "cursor_reset", lastEventId: log.lastId });

  const sseWrongEpoch = await api(`${eventsPath}?since=0&epoch=wrong-epoch`);
  assert.equal(sseWrongEpoch.status, 409);
  assert.deepEqual(await sseWrongEpoch.json(), { error: "cursor_reset", lastEventId: log.lastId });

  // SSE emits session_state when epoch is provided
  const sseRes = await api(`${eventsPath}?since=${log.lastId}&epoch=${encodeURIComponent(p1.epoch)}`);
  assert.equal(sseRes.status, 200);
  const sseEvents = await readSSE(sseRes, undefined, (e) => e.type === "session_state");
  assert.deepEqual(sseEvents, [{ type: "session_state", running: false }]);
});

test("HTTP memory boundary: /memory and /memory/facts propagate 400/409 JSON without 500 or leaked paths", async (t) => {
  const { crane, api } = await setup(t);
  const agent = crane.agent("r");
  const fact = agent.memory.rememberFact("repo_style", "Keep functions small");

  const badCursor = await api("/api/roles/r/memory?before=not-a-number");
  assert.equal(badCursor.status, 400);
  assert.deepEqual(await badCursor.json(), { error: "bad memory cursor" });

  const badKey = await api("/api/roles/r/memory/facts?key=");
  assert.equal(badKey.status, 400);
  const badKeyBody = await badKey.json();
  assert.equal(typeof badKeyBody.error, "string");
  assert.ok(!badKeyBody.error.includes(agent.memory.factsPath));

  const missingRevision = await api("/api/roles/r/memory/facts?key=repo_style", { method: "DELETE" });
  assert.equal(missingRevision.status, 400);
  assert.deepEqual(await missingRevision.json(), { error: "memory revision is required" });

  const staleRevision = await api(`/api/roles/r/memory/facts?key=repo_style&revision=${fact.recordedAt + 1}`, { method: "DELETE" });
  assert.equal(staleRevision.status, 409);
  assert.deepEqual(await staleRevision.json(), { error: "memory_revision_changed" });

  // Corrupt MEMORY.facts.json -> GET /memory reports factsUnavailable without 500; /memory/facts returns 409 without path leak
  writeFileSync(agent.memory.factsPath, "{not-json");
  const listCorrupt = await api("/api/roles/r/memory");
  assert.equal(listCorrupt.status, 200);
  const listCorruptBody = await listCorrupt.json();
  assert.equal(listCorruptBody.factsUnavailable, true);
  assert.deepEqual(listCorruptBody.facts, []);

  const historyCorrupt = await api("/api/roles/r/memory/facts?key=repo_style");
  assert.equal(historyCorrupt.status, 409);
  const historyCorruptBody = await historyCorrupt.json();
  assert.equal(typeof historyCorruptBody.error, "string");
  assert.ok(!historyCorruptBody.error.includes(agent.memory.factsPath));
  assert.ok(!historyCorruptBody.error.includes(crane.home));
});

test("HTTP worktree DELETE boundary: blocks uncommitted changes and unpushed commits unless ?force=1", async (t) => {
  try { execFileSync("git", ["--version"], { windowsHide: true, stdio: "ignore" }); } catch { return; }
  const { crane, api } = await setup(t);
  const root = mkdtempSync(join(tmpdir(), "crane-wt-del-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, "remote.git");
  const repo = join(root, "repo");
  mkdirSync(remote);
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  git(remote, "init", "--bare", "-q");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "test@example.test");
  git(repo, "config", "user.name", "Crane test");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "file.txt"), "v1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-u", "origin", "main");

  const binding = await crane.worktrees.createWorktree({ threadKey: "r/wt1", projectId: "p1", repoPath: repo, branch: "feat/unpushed" });
  git(binding.worktreePath, "push", "-u", "origin", "feat/unpushed");

  // Unpushed commit on clean worktree blocks DELETE without ?force=1
  writeFileSync(join(binding.worktreePath, "file.txt"), "v2\n");
  git(binding.worktreePath, "add", "file.txt");
  git(binding.worktreePath, "commit", "-qm", "unpushed");

  const unpushedBlocked = await api("/api/worktrees/r%2Fwt1", { method: "DELETE" });
  assert.equal(unpushedBlocked.status, 409);
  const unpushedBody = await unpushedBlocked.json();
  assert.equal(unpushedBody.removed, false);
  assert.equal(unpushedBody.ahead, 1);
  assert.match(unpushedBody.error, /unpushed commits/);

  // Dirty + unpushed also reports 409 with both flags
  writeFileSync(join(binding.worktreePath, "file.txt"), "v3-dirty\n");
  const bothBlocked = await api("/api/worktrees/r%2Fwt1", { method: "DELETE" });
  assert.equal(bothBlocked.status, 409);
  const bothBody = await bothBlocked.json();
  assert.equal(bothBody.dirty, true);
  assert.equal(bothBody.ahead, 1);

  // ?force=1 removes even with dirty + unpushed
  const forced = await api("/api/worktrees/r%2Fwt1?force=1", { method: "DELETE" });
  assert.equal(forced.status, 200);
  assert.deepEqual(await forced.json(), { removed: true });
});
