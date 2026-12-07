// @vitest-environment node
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Crane } from "../../src/engine.ts";
import { fakeModel, tempHome } from "../helpers.ts";

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
});

function fixture(url?: string) {
  const dirs = tempHome(["alpha", "beta"].map((id) => ({
    id, name: id, persona: "test", runtime: "chat",
    accounts: url ? [{ id: "fixture", provider: "openai", baseUrl: url, model: "fixture", apiKeyEnv: "CRANE_TEST_ROOM_KEY" }] : [],
  })));
  cleanup.push(() => rmSync(dirs.home, { recursive: true, force: true, maxRetries: 5 }));
  const crane = new Crane({ ...dirs, userHome: dirs.home });
  cleanup.push(() => crane.close());
  return crane;
}

it("reads a cold room roster tail across UTF-8 boundaries without caching the transcript", () => {
  const crane = fixture();
  const room = crane.rooms.create(["alpha", "beta"]);
  const file = join(crane.home, "rooms", `${room.id}.jsonl`);
  const original = { id: 1, ts: 1, from: "user", text: "早".repeat(32768) };
  const last = { id: 2, ts: 2, from: "alpha", text: "最新消息😀".repeat(1900) };
  writeFileSync(file, `${JSON.stringify(original)}\n${JSON.stringify(last)}\r\n{`);
  expect(crane.rooms.list().find((item) => item.id === room.id)?.last).toEqual(last);
  const newLast = { id: 3, ts: 3, from: "user", text: "之后才写入" };
  appendFileSync(file, `\n${JSON.stringify(newLast)}`);
  expect(crane.rooms.list().find((item) => item.id === room.id)?.last).toEqual(newLast);
  expect(crane.rooms.entries(room.id)).toEqual([original, last, newLast]);
});

it("publishes bounded room previews and completion state without a roster or transcript subscriber", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const model = await fakeModel([{ waitFor: gate, text: "模型回复".repeat(100) }]);
  cleanup.push(() => model.close());
  vi.stubEnv("CRANE_TEST_ROOM_KEY", "local-fixture");
  const crane = fixture(model.url);
  cleanup.push(release);
  const room = crane.rooms.create(["alpha", "beta"]);
  const emitted: Array<Record<string, unknown>> = [];
  const unsubscribe = crane.onEvent((type, data) => {
    if (type === "room_activity") emitted.push(data);
  });
  cleanup.push(unsubscribe);
  crane.rooms.post(room.id, "请回应 @alpha");
  await vi.waitFor(() => expect(emitted).toContainEqual(expect.objectContaining({
    roomId: room.id, running: true, last: expect.objectContaining({ id: 1, from: "user" }),
  })));
  release();
  await vi.waitFor(() => expect(emitted).toContainEqual(expect.objectContaining({ roomId: room.id, running: false })), { timeout: 15000 });
  expect(emitted).toContainEqual(expect.objectContaining({
    roomId: room.id, last: expect.objectContaining({ id: 2, from: "alpha", text: "模型回复".repeat(60) }),
  }));
  expect(crane.rooms.entries(room.id).at(-1)?.text).toBe("模型回复".repeat(100));
}, 20000);
