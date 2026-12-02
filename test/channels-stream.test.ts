import { test } from "node:test";
import assert from "node:assert/strict";
import { splitMessage, statusFor, DraftStreamer } from "../src/channels/stream.ts";
import { RateLimited } from "../src/channels/types.ts";

function clock() {
  let t = 0;
  const q: { at: number; fn: () => void; dead: boolean }[] = [];
  return {
    now: () => t,
    timer: (fn: () => void, ms: number) => { const j = { at: t + ms, fn, dead: false }; q.push(j); return () => { j.dead = true; }; },
    async advance(ms: number) {
      const end = t + ms;
      for (;;) {
        q.sort((a, b) => a.at - b.at);
        const j = q.find((x) => !x.dead && x.at <= end);
        if (!j) break;
        j.dead = true; t = Math.max(t, j.at); j.fn();
        for (let i = 0; i < 20; i++) await Promise.resolve();
      }
      t = end;
      for (let i = 0; i < 20; i++) await Promise.resolve();
    },
  };
}
function fake() {
  const calls: string[] = [];
  const msgs = new Map<string, string>();
  let n = 0;
  return {
    calls, msgs,
    target: {
      async send(text: string, final: boolean) { const id = `m${++n}`; msgs.set(id, text); calls.push(`send ${id}${final ? " final" : ""}`); return id; },
      async edit(id: string, text: string) { msgs.set(id, text); calls.push(`edit ${id}`); },
      async finalize(id: string, text: string) { msgs.set(id, text); calls.push(`final ${id}`); },
    },
  };
}

test("splitMessage keeps chunks under the limit and prefers paragraph breaks", () => {
  const para = "一二三四五六七八九十".repeat(5);
  const text = [para, para, para, para].join("\n\n");
  const parts = splitMessage(text, 120);
  assert.ok(parts.every((p) => p.length <= 120));
  assert.equal(parts.join("\n\n"), text);
});

test("splitMessage falls back to sentence ends, spaces and hard cuts", () => {
  const s = "This is a sentence. ".repeat(30).trim();
  for (const p of splitMessage(s, 100)) { assert.ok(p.length <= 100); assert.ok(p.endsWith(".")); }
  const hard = "x".repeat(250);
  const parts = splitMessage(hard, 100);
  assert.equal(parts.join(""), hard);
  assert.ok(parts.every((p) => p.length <= 100));
});

test("splitMessage closes and reopens a code fence it cuts through", () => {
  const code = "```ts\n" + Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`).join("\n") + "\n```";
  const parts = splitMessage("Here:\n\n" + code, 200);
  assert.ok(parts.length > 1);
  for (const p of parts) {
    assert.ok(p.length <= 200, `chunk ${p.length}`);
    assert.equal((p.match(/```/g) ?? []).length % 2, 0, "every chunk has balanced fences");
  }
  assert.ok(parts[1].startsWith("```ts\n"));
});

test("statusFor names tools, thinking and approvals in one short line", () => {
  assert.equal(statusFor({ type: "thought", text: "x" }), "思考中…");
  assert.equal(statusFor({ type: "tool_call", call: { id: "1", name: "bash", args: {} }, risk: "exec", id: 1, ts: 0, turn: 1 } as any), "正在用 bash");
  assert.equal(statusFor({ type: "delta", text: "hi" }), null);
  assert.equal(statusFor({ type: "thought", text: "x" }, false), "Thinking…");
});

test("edit mode: placeholder, then throttled edits in place, then one finalize", async () => {
  const c = clock(); const f = fake();
  const s = new DraftStreamer(f.target, { maxLen: 4000, minEditMs: 1000 }, { now: c.now, timer: c.timer });
  await s.start();
  assert.deepEqual(f.calls, ["send m1"]);
  assert.equal(f.msgs.get("m1"), "…");
  s.update("Hel"); s.update("Hello"); s.status("正在用 bash");
  await c.advance(500);
  assert.equal(f.calls.length, 1, "no edit before the throttle window");
  await c.advance(600);
  assert.deepEqual(f.calls, ["send m1", "edit m1"]);
  assert.equal(f.msgs.get("m1"), "Hello\n\n· 正在用 bash");
  s.update("Hello world");
  await s.finish();
  assert.equal(f.calls.at(-1), "final m1");
  assert.equal(f.msgs.get("m1"), "Hello world");
});

test("edit mode: a long reply rolls over into new messages at the length limit", async () => {
  const c = clock(); const f = fake();
  const s = new DraftStreamer(f.target, { maxLen: 200, minEditMs: 100 }, { now: c.now, timer: c.timer });
  await s.start();
  const words = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
  s.update(words);
  await c.advance(200);
  await s.finish();
  assert.ok(s.messages.length >= 3);
  assert.ok([...f.msgs.values()].every((t) => t.length <= 200));
  assert.equal(s.messages.map((m) => m.text).join(" "), words);
});

test("final-only mode sends nothing until finish", async () => {
  const c = clock(); const f = fake();
  const s = new DraftStreamer(f.target, { maxLen: 4000, minEditMs: 1000 }, { mode: "final", now: c.now, timer: c.timer });
  await s.start(); s.update("partial"); await c.advance(5000);
  assert.deepEqual(f.calls, []);
  await s.finish("all done");
  assert.deepEqual(f.calls, ["send m1 final"]);
  assert.equal(f.msgs.get("m1"), "all done");
});

test("a rate limit waits retry-after, then the edit lands", async () => {
  const c = clock(); const f = fake();
  let busy = true;
  const target = { ...f.target, async edit(id: string, text: string) { if (busy) { busy = false; throw new RateLimited(3000); } return f.target.edit(id, text); } };
  const s = new DraftStreamer(target, { maxLen: 4000, minEditMs: 1000 }, { now: c.now, timer: c.timer });
  await s.start(); s.update("one");
  await c.advance(1000);
  assert.equal(s.errors, 1);
  await c.advance(1500);
  assert.equal(f.msgs.get("m1"), "…");
  await c.advance(2000);
  assert.equal(f.msgs.get("m1"), "one");
});

test("an empty reply finalizes with a short note instead of an empty message", async () => {
  const c = clock(); const f = fake();
  const s = new DraftStreamer(f.target, { maxLen: 4000, minEditMs: 1000 }, { now: c.now, timer: c.timer });
  await s.start(); await s.finish();
  assert.equal(f.msgs.get("m1"), "（没有文字回复）");
});
