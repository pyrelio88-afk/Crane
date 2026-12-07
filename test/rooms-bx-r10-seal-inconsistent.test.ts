// BX-R10 回归：POST /api/rooms/:id/seal（Rooms.sealDeliverable）结果取决于 from：
//  - from 是成员：append() 先按正文自动封存，title 被当作正文首行、content 里混进标题行，传入的 title/content 被忽略；
//  - 已封存后再封存（from=system）：新的 [FINAL] 条目照写进记录，但 seal 不变、接口仍返回旧 seal（201），
//    而 from=成员 时又会覆盖旧 seal——同一接口两种语义，记录与 seal.entryId 对不上。
// 回归测试（iter-1203 会话层修复前在 2502c76 上失败）。合成数据，不调用任何模型。
import { test } from "node:test";
import assert from "node:assert/strict";
import { Crane } from "../src/engine.ts";
import { tempHome } from "./helpers.ts";

const role = (id: string) => ({ id, name: id, persona: "测试", runtime: "chat", tools: [], snapshots: { enabled: false }, accounts: [{ id: "a", provider: "openai", model: "m", apiKey: "local-test-key" }] });

test("BX-R10 sealDeliverable honours the given title/content and the returned seal matches the newest [FINAL] entry", async (t) => {
  const crane = new Crane(tempHome([role("writer"), role("editor")]));
  t.after(() => crane.close());
  const room = crane.rooms.create(["writer", "editor"], "封存");
  const problems: string[] = [];
  const a = crane.rooms.sealDeliverable(room.id, { from: "writer", title: "方案 A", content: "采用 A" });
  if (a.title !== "方案 A" || a.content !== "采用 A") problems.push(`member seal stored ${JSON.stringify({ title: a.title, content: a.content })}`);
  const b = crane.rooms.sealDeliverable(room.id, { from: "system", title: "方案 B", content: "改用 B" });
  const lastFinal = crane.rooms.entries(room.id).filter((e) => e.text.startsWith("[FINAL]")).at(-1)!;
  if (b.entryId !== lastFinal.id) problems.push(`second seal returned entry ${b.entryId} but the newest [FINAL] entry is ${lastFinal.id} ("${lastFinal.text.slice(0, 20)}")`);
  assert.deepEqual(problems, []);
});
