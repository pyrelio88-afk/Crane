import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { Crane } from "../src/engine.ts";
import { Automations, validSchedule } from "../src/automations.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome, readSSE, type Turn } from "./helpers.ts";

async function fixture(t: TestContext, script: Turn[] = [{ text: "recovered" }], automations = false) {
  const model = await fakeModel(script);
  t.after(() => model.close());
  const { home, rolesDir } = tempHome([{
    id: "local", name: "Local", persona: "Test only", runtime: "chat",
    snapshots: { enabled: false }, skills: [], projectInstructions: false,
    accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKey: "fake-local-key" }],
  }]);
  const crane = new Crane({ home, rolesDir, userHome: home });
  const { server, port, devices } = await startServer(crane, { host: "127.0.0.1", port: 0, recover: false, automations });
  const token = devices.create("resilience-test").token;
  t.after(async () => {
    crane.automations.stopTimer();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    await crane.close();
    rmSync(home, { recursive: true, force: true });
  });
  const api = (path: string, method = "GET", body?: unknown) => fetch(`http://127.0.0.1:${port}/api${path}`, {
    method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  });
  const healthy = async () => {
    const response = await api("/health");
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);
  };
  return { model, home, crane, port, api, healthy };
}

const session = "/roles/local/sessions/recovery";
const automationInput = { role: "local", title: "Scheduled test", prompt: "hello", schedule: { kind: "interval", everyMin: 15 } };
const badSchedules = [
  null, [], "daily", {}, { kind: "unknown" },
  { kind: "daily", at: ["09:00"] }, { kind: "daily", at: 900 }, { kind: "daily", at: null },
  { kind: "daily", at: "24:00" }, { kind: "daily", at: "09:60" },
  { kind: "weekly", at: ["09:00"], days: [1] }, { kind: "weekly", at: "09:00", days: [] },
  ...["1", ["1"], [true], [null], [1, 7], [-1, 1], [1, 2.5]].map((days) => ({ kind: "weekly", at: "09:00", days })),
  ...["15", [15], null, true, 14, 15.5, 10081].map((everyMin) => ({ kind: "interval", everyMin })),
];

// node:test treats unhandled rejections/uncaught exceptions as failures; do not mask them with process listeners.
test("HTTP: malformed request URLs return 400 and the same server keeps serving", { timeout: 10000 }, async (t) => {
  const { port, api, healthy, model } = await fixture(t);
  // fetch normalizes URLs; node:http preserves the actual request target, including GET //.
  for (const path of ["//", "//[", "http://["]) {
    const response = await new Promise<{ status: number | undefined; body: string }>((resolve, reject) => {
      const req = request({ hostname: "127.0.0.1", port, path, method: "GET", signal: AbortSignal.timeout(5000) }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("error", reject);
      req.end();
    });
    assert.equal(response.status, 400, path);
    assert.equal(JSON.parse(response.body).error, "invalid URL");
    await healthy();
  }
  const result = await readSSE(await api(`${session}/messages`, "POST", { text: "normal request" }));
  assert.equal(result.at(-1).text, "recovered");
  assert.equal(result.at(-1).status, "done");
  assert.equal(model.requests.length, 1);
});

test("HTTP: failed background turns emit error/done once and allow the next turn", { timeout: 10000 }, async (t) => {
  const { api, healthy, model } = await fixture(t, [{ status: 400, body: "scripted bad request" }, { text: "recovered" }]);
  const response = await api(`${session}/messages`, "POST", { text: "fail this turn" });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type")!, /text\/event-stream/);
  const events = await readSSE(response);
  assert.equal(events.filter((e) => e.type === "error").length, 1);
  assert.match(events.find((e) => e.type === "error").text, /scripted bad request/);
  assert.equal(events.filter((e) => e.type === "done").length, 1);
  assert.equal(events.at(-1).status, "error");
  const replay = await (await api(`${session}/events?stream=0`)).json();
  assert.equal(replay.running, false);
  assert.deepEqual(replay.events.filter((e: any) => e.type === "error" || e.type === "done"),
    events.filter((e) => e.type === "error" || e.type === "done").map(({ _sseId, ...e }) => e));
  await healthy();
  const recovered = await readSSE(await api(`${session}/messages`, "POST", { text: "try again" }));
  assert.equal(recovered.at(-1).status, "done");
  assert.equal(recovered.at(-1).text, "recovered");
  assert.equal(model.requests.length, 2);
});

test("HTTP: disconnecting does not leave a failing background turn unhandled", { timeout: 10000 }, async (t) => {
  const { api, healthy, model } = await fixture(t, [
    { text: "partial", stallMs: 100, streamError: { type: "invalid_request_error", message: "disconnected turn failed" } },
    { text: "recovered" },
  ]);
  const early = await readSSE(await api(`${session}/messages`, "POST", { text: "disconnect" }), undefined, (e) => e.type === "user");
  const rest = await readSSE(await api(`${session}/events?since=${early.at(-1).id}`), undefined, (e) => e.type === "done");
  assert.equal(rest.filter((e) => e.type === "error").length, 1);
  assert.equal(rest.at(-1).status, "error");
  await healthy();
  const recovered = await readSSE(await api(`${session}/messages`, "POST", { text: "retry" }));
  assert.equal(recovered.at(-1).text, "recovered");
  assert.equal(model.requests.length, 2);
});

test("HTTP: synchronous turn rejection still returns JSON and does not disrupt the active turn", { timeout: 10000 }, async (t) => {
  const { api, healthy, model } = await fixture(t, [{ text: "first", stallMs: 100 }, { text: "second" }]);
  assert.equal((await api(`${session}/messages`, "POST", { text: " " })).status, 400);
  const active = await api(`${session}/messages`, "POST", { text: "first" });
  const busy = await api(`${session}/messages`, "POST", { text: "busy" });
  assert.equal(busy.status, 409);
  assert.match((await busy.json()).error, /already running/);
  assert.equal((await readSSE(active)).at(-1).status, "done");
  await healthy();
  assert.equal((await readSSE(await api(`${session}/messages`, "POST", { text: "second" }))).at(-1).text, "second");
  assert.equal(model.requests.length, 2);
});

test("automations API: invalid bodies/fields return 400 without persisting partial changes", { timeout: 15000 }, async (t) => {
  const { api, healthy, crane } = await fixture(t);
  const created = await api("/automations", "POST", automationInput);
  assert.equal(created.status, 200);
  const a = await created.json();
  const before = readFileSync(crane.automations.file, "utf8");
  const badFields = [
    { role: ["local"] }, { role: null }, { role: "../local" },
    { prompt: ["hello"] }, { prompt: null }, { prompt: " " },
    { title: ["title"] }, { title: 123 }, { title: null },
    { enabled: "false" }, { enabled: 0 }, { enabled: null },
    ...badSchedules.map((schedule) => ({ schedule })),
  ];
  for (const [method, path] of [["POST", "/automations"], ["PATCH", `/automations/${a.id}`]]) {
    const bodies = [null, [], true, "automation", ...badFields.map((field) => ({ ...automationInput, ...field }))];
    for (const body of bodies) {
      const response = await api(path, method, body);
      assert.equal(response.status, 400, `${method} ${JSON.stringify(body)}`);
      assert.equal(typeof (await response.json()).error, "string");
      assert.equal(readFileSync(crane.automations.file, "utf8"), before, "rejected writes are atomic");
      await healthy();
      const list = await (await api("/automations")).json();
      assert.equal(list.length, 1);
      assert.equal(list[0].id, a.id);
    }
  }
  const updated = await api(`/automations/${a.id}`, "PATCH", { title: "New title", enabled: false, schedule: { kind: "weekly", at: "09:00", days: [5, 1, 1] } });
  assert.equal(updated.status, 200);
  const valid = await updated.json();
  assert.deepEqual(valid.schedule.days, [1, 5]);
  assert.equal(valid.next, null);
  assert.equal(valid.title, "New title");
  assert.equal((await api("/automations", "POST", { ...automationInput, schedule: { kind: "daily", at: "23:59" } })).status, 200);
  assert.equal((await (await api("/automations")).json()).length, 2);
});

test("schedule validation accepts exact bounds but rejects non-finite numbers", () => {
  for (const everyMin of [15, 10080]) assert.deepEqual(validSchedule({ kind: "interval", everyMin }), { kind: "interval", everyMin });
  for (const everyMin of [NaN, Infinity, -Infinity]) assert.throws(() => validSchedule({ kind: "interval", everyMin }), { status: 400 });
  assert.deepEqual(validSchedule({ kind: "weekly", at: "00:00", days: [6, 0, 0] }), { kind: "weekly", at: "00:00", days: [0, 6] });
});

test("automations API: a failed manual run is replayable and a later run succeeds", { timeout: 10000 }, async (t) => {
  const { api, healthy, model } = await fixture(t, [{ status: 400, body: "automation failed" }, { text: "recovered" }]);
  const a = await (await api("/automations", "POST", automationInput)).json();
  let since = 0;
  for (const status of ["error", "done"]) {
    const stream = await api(`/roles/local/sessions/${a.sessionId}/events?since=${since}`);
    const run = await api(`/automations/${a.id}/run`, "POST");
    assert.equal(run.status, 200);
    assert.equal((await run.json()).lastStatus, "started");
    const events = await readSSE(stream, undefined, (e) => e.type === "done");
    assert.equal(events.at(-1).status, status);
    assert.equal(events.filter((e) => e.type === "error").length, status === "error" ? 1 : 0);
    since = events.at(-1).id;
    await healthy();
    const replay = await (await api(`/roles/local/sessions/${a.sessionId}/events?stream=0`)).json();
    assert.equal(replay.running, false);
    assert.equal(replay.events.at(-1).status, status);
  }
  assert.equal(model.requests.length, 2);
});

test("automations timer: corrupt persisted records are isolated and preserved while valid jobs keep running", { timeout: 10000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { api, healthy, crane, model, home } = await fixture(t, [{ text: "scheduled response" }], true);
  const a = await (await api("/automations", "POST", automationInput)).json();
  const original = crane.automations.get(a.id)!;
  const due = { ...original, created: Date.now() - 16 * 60_000 };
  const corrupt = [
    null, [], false, "broken", {},
    ...badSchedules.map((schedule) => ({ ...due, schedule })),
    ...[
      { id: "../unsafe" }, { sessionId: "../unsafe" }, { role: ["local"] }, { prompt: null }, { title: 1 },
      { enabled: "true" }, { created: "0" }, { created: null }, { created: 1e30 }, { lastRun: "0" },
      { lastRun: null }, { lastStatus: [] }, { lastError: {} },
    ].map((fields) => ({ ...due, ...fields })),
  ];
  const missingRole = { ...due, id: "removed-role", sessionId: "auto-removed-role", role: "removed" };
  writeFileSync(crane.automations.file, JSON.stringify({ version: 1, items: [...corrupt, missingRole, due] }));
  const autos = new Automations(home); // simulate a fresh load, not just API-created in-memory values
  assert.equal(autos.list().length, 2);
  const list = await api("/automations");
  assert.equal(list.status, 200);
  assert.equal((await list.json()).length, 2);
  assert.equal((await api(`/automations/${a.id}`, "PATCH", { title: "still editable" })).status, 200);
  const stream = await api(`/roles/local/sessions/${a.sessionId}/events`);
  t.mock.timers.tick(30_000); // run the actual callback installed by startServer
  const first = await readSSE(stream, undefined, (e) => e.type === "done");
  assert.equal(first.at(-1).status, "done");
  assert.equal(first.at(-1).text, "scheduled response");
  assert.equal(autos.get(missingRole.id)!.lastStatus, "error", "a deleted role does not block later jobs");
  assert.equal(autos.get(a.id)!.lastStatus, "done", "a finished run records its outcome, not just that it started");
  t.mock.timers.tick(30_000);
  assert.equal(model.requests.length, 1, "a completed slot is not fired repeatedly");
  autos.mark(a.id, { lastRun: Date.now() - 16 * 60_000 });
  const nextStream = await api(`/roles/local/sessions/${a.sessionId}/events?since=${first.at(-1).id}`);
  t.mock.timers.tick(30_000);
  assert.equal((await readSSE(nextStream, undefined, (e) => e.type === "done")).at(-1).status, "done");
  assert.equal(model.requests.length, 2, "the timer continues to process later slots");
  const saved = JSON.parse(readFileSync(autos.file, "utf8"));
  assert.deepEqual(saved.items.slice(2), corrupt, "normal edits and run metadata retain damaged data for repair");
  await healthy();
  assert.equal((await (await api("/automations")).json()).length, 2);
  for (const contents of ["null", "{not-json", '{"items":{}}']) {
    writeFileSync(autos.file, contents);
    t.mock.timers.tick(30_000);
    assert.deepEqual(await (await api("/automations")).json(), []);
    await healthy();
  }
});
