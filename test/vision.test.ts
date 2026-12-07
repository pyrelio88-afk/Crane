import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { rmSync, mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, readSSE, tempHome } from "./helpers.ts";
import { attachImages, cleanImagePaths, requestForSlot, uploadName, visionCapable } from "../src/vision.ts";
import { OpenAIProvider } from "../src/providers/openai.ts";
import { AnthropicProvider } from "../src/providers/anthropic.ts";
import { ResponsesProvider } from "../src/providers/responses.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

test("vision flag: the account's own flag wins, else a conservative guess by model name", () => {
  for (const m of ["gpt-4o", "gpt-4.1-mini", "gpt-5", "claude-sonnet-4-5", "claude-3-5-haiku", "gemini-2.5-pro", "qwen2.5-vl-72b-instruct", "glm-4.5v", "llava:13b", "pixtral-large"]) assert.equal(visionCapable({}, m), true, m);
  for (const m of ["deepseek-chat", "deepseek-reasoner", "gpt-3.5-turbo", "text-embedding-3-small", "m", "", "kimi-k2"]) assert.equal(visionCapable({}, m), false, m);
  assert.equal(visionCapable({ vision: true }, "my-local-model"), true);
  assert.equal(visionCapable({ vision: false }, "gpt-4o"), false);
});

test("image paths: workspace-relative image files only, at most 4, no escapes", () => {
  assert.deepEqual(cleanImagePaths(undefined), []);
  assert.deepEqual(cleanImagePaths(["uploads/a.png", "./uploads/a.png", "b.JPG"]), ["uploads/a.png", "b.JPG"]);
  for (const bad of [["../x.png"], ["/etc/x.png"], ["C:/x.png"], ["a.svg"], ["a.txt"], [1], "a.png", ["a.png", "b.png", "c.png", "d.png", "e.png"]]) assert.equal(cleanImagePaths(bad), null, JSON.stringify(bad));
  assert.match(uploadName("截 图 (1).PNG", new Date(2026, 10, 19, 9, 5, 7))!, /^uploads\/20261119-090507-截-图-1\.png$/);
  assert.equal(uploadName("evil.svg"), null);
});

test("attach: newest images are read, older ones and missing ones become notes; blind slots get notes", () => {
  const ws = mkdtempSync(join(tmpdir(), "crane-vis-"));
  mkdirSync(join(ws, "uploads")); for (const n of ["1", "2", "3", "4", "5"]) writeFileSync(join(ws, "uploads", n + ".png"), PNG);
  const msgs: any[] = [
    { role: "user", content: "old", images: [{ path: "uploads/1.png", mime: "" }] },
    { role: "assistant", content: "ok" },
    { role: "user", content: "new", images: ["2", "3", "4", "5"].map((n) => ({ path: `uploads/${n}.png`, mime: "" })).concat([{ path: "uploads/gone.png", mime: "" }]) },
  ];
  const out = attachImages(msgs, ws);
  assert.equal(out[1], msgs[1], "messages without images are untouched");
  assert.equal(out[2].images!.length, 4); assert.equal(out[2].images![0].mime, "image/png"); assert.ok(out[2].images![0].data!.length > 10);
  assert.match(out[2].content, /uploads\/gone\.png：文件已不在工作区/);
  assert.equal(out[0].images, undefined); assert.match(out[0].content, /较早的图片/);
  const blind = requestForSlot({ messages: out } as any, false);
  assert.ok(blind.messages.every((m: any) => !m.images)); assert.match(blind.messages[2].content, /当前模型不能看图/);
  assert.equal(requestForSlot({ messages: out } as any, true).messages, out);
  rmSync(ws, { recursive: true, force: true });
});

test("wire formats: OpenAI image_url, Anthropic base64 image block, Responses input_image", () => {
  const m: any = [{ role: "user", content: "看这张", images: [{ path: "a.png", mime: "image/png", data: "QUJD" }] }];
  const o = OpenAIProvider.toWire("sys", m)[1];
  assert.deepEqual(o.content, [{ type: "text", text: "看这张" }, { type: "image_url", image_url: { url: "data:image/png;base64,QUJD" } }]);
  const a = AnthropicProvider.toWire(m)[0];
  assert.deepEqual(a.content[0], { type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } });
  assert.deepEqual(a.content[1], { type: "text", text: "看这张" });
  const r = ResponsesProvider.toInput(m)[0];
  assert.deepEqual(r.content[1], { type: "input_image", image_url: "data:image/png;base64,QUJD" });
  assert.equal(OpenAIProvider.toWire("s", [{ role: "user", content: "plain" }])[1].content, "plain", "no images → plain string as before");
});

async function serve(t: TestContext, model: string) {
  const fake = await fakeModel([{ text: "我看到了" }]);
  const dirs = tempHome([{ id: "r", name: "Vision test", persona: "Test", runtime: "chat", tools: [], snapshots: { enabled: false }, skills: [], projectInstructions: false,
    accounts: [{ id: "a", provider: "openai", baseUrl: fake.url, model, apiKey: "local-test-key" }] }]);
  const crane = new Crane({ ...dirs, userHome: dirs.home });
  const { server, port, devices } = await startServer(crane, { port: 0, host: "127.0.0.1", recover: false, automations: false });
  const device = devices.create("Vision test");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); await crane.close(); await fake.close?.(); rmSync(dirs.home, { recursive: true, force: true }); });
  const api = (path: string, body?: unknown) => fetch(`http://127.0.0.1:${port}/api${path}`, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${device.token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000) });
  return { api, fake, crane };
}

for (const [model, sees] of [["gpt-4o", true], ["deepseek-chat", false]] as const) {
  test(`server: upload an image, send it by path, the model ${sees ? "receives the picture" : "gets a note instead"} (${model})`, async (t) => {
    const { api, fake } = await serve(t, model);
    assert.equal((await api("/roles/r/uploads", { name: "x.svg", data: "QUJD" })).status, 400);
    const up = await api("/roles/r/uploads", { name: "shot.png", data: PNG.toString("base64") });
    assert.equal(up.status, 201); const { path } = await up.json(); assert.match(path, /^uploads\/\d{8}-\d{6}-shot\.png$/);
    const sid = (await (await api("/roles/r/sessions", {})).json()).id;
    assert.equal((await api(`/roles/r/sessions/${sid}/messages`, { text: "看", images: ["../x.png"] })).status, 400);
    assert.equal((await api(`/roles/r/sessions/${sid}/messages`, { text: "看", images: ["uploads/none.png"] })).status, 400);
    const res = await api(`/roles/r/sessions/${sid}/messages`, { text: "", images: [path] });
    assert.equal(res.status, 200); await readSSE(res);
    const sent = fake.requests.at(-1).body.messages.at(-1);
    if (sees) { assert.equal(sent.content[1].type, "image_url"); assert.match(sent.content[1].image_url.url, /^data:image\/png;base64,iVBOR/); }
    else { assert.equal(typeof sent.content, "string"); assert.match(sent.content, /当前模型不能看图/); }
    const evs = await (await api(`/roles/r/sessions/${sid}/events?since=0&stream=0`)).text();
    assert.match(evs, new RegExp(`"images":\\["${path.replace(/[.]/g, "\\.")}"\\]`), "the user event keeps the path for history");
  });
}

test("pool 看图 flags: per model, null clears back to the guess; slots carry the map; view shows the guess", async () => {
  const { ProviderVault } = await import("../src/vault.ts");
  const { mergeVisionFlags } = await import("../src/vision.ts");
  assert.deepEqual(mergeVisionFlags({ a: true }, { b: false, a: null }), { b: false });
  assert.deepEqual(mergeVisionFlags({ a: true }, null), {});
  for (const bad of [[true], { a: "yes" }, "x", { ["m".repeat(201)]: true }]) assert.equal(mergeVisionFlags({}, bad), null, JSON.stringify(bad));
  const vault = new ProviderVault(tempHome([]).home);
  const p = vault.add({ preset: "ollama", defaultModel: "my-local-vl" });
  assert.equal((vault.view(p) as any).visionAuto["my-local-vl"], false);
  vault.update(p.id, { vision: { "my-local-vl": true } } as any);
  const slot = vault.expand({ id: "shared", use: "*" }, "r")[0];
  assert.deepEqual(slot.vision, { "my-local-vl": true });
  assert.equal(visionCapable(slot, "my-local-vl"), true);
  assert.equal(visionCapable(slot, "gpt-4o"), true, "models without a flag keep the guess");
  assert.throws(() => vault.update(p.id, { vision: { x: 1 } } as any), /vision must map/);
  vault.update(p.id, { vision: { "my-local-vl": null } } as any);
  assert.equal(vault.list().find((x: any) => x.id === p.id)!.vision, undefined);
});
