import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("roles-talk docs: every stop reason, the API and the stop conditions are documented, and the README links them", async () => {
  const doc = readFileSync(new URL("../docs/roles-talk.md", import.meta.url), "utf8");
  const { stopLine } = await import("../src/room-talk.ts");
  for (const r of ["turns", "tokens", "cost", "loop", "pingpong", "agree", "concluded", "quiet", "replies"] as const) {
    const head = stopLine(r, { maxTurns: 8, tokenCap: 1, costCap: 1, by: "甲" }).replace(/^甲(的|给出了)/, "").slice(0, 4);
    assert.ok(doc.includes(head) || (r === "concluded" && doc.includes("给出了结论")), `stop reason ${r} (${head}) is in the doc`);
  }
  for (const s of ["/discussion/pause", "`/resume`", "`/stop`", "ask_role(", "rr-<asker>", "【同意】", "【结论】", "room:<group id>"]) assert.ok(doc.includes(s), s);
  assert.match(readFileSync(new URL("../README.md", import.meta.url), "utf8"), /docs\/roles-talk\.md/);
  assert.match(readFileSync(new URL("../docs/channels.md", import.meta.url), "utf8"), /roles-talk\.md/);
});
