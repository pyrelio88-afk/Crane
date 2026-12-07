import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { fakeModel, tempHome } from "./helpers.ts";

test("the first message of a session carries a workspace snapshot for the model, kept apart from the typed text", async (t) => {
  const model = await fakeModel([{ text: "First reply" }, { text: "Second reply" }]);
  const crane = new Crane(tempHome([{
    id: "r", name: "Role", persona: "Answer briefly", runtime: "chat",
    accounts: [{ id: "fixture", provider: "openai", baseUrl: model.url, model: "fixture-model", apiKeyEnv: "CRANE_TEST_SNAPSHOT_KEY" }],
  }]));
  process.env.CRANE_TEST_SNAPSHOT_KEY = "local-fixture";
  t.after(async () => {
    await crane.close();
    delete process.env.CRANE_TEST_SNAPSHOT_KEY;
  });
  writeFileSync(join(crane.agent("r").role.workspace!, "workspace-test.txt"), "Fixture");
  await crane.send("r", "s", "First message");
  const first = crane.session("r", "s").latest("user");
  assert.equal(first?.text, "First message");
  assert.match(first?.snapshot ?? "", /workspace-test\.txt/);
  assert.equal(model.requests[0].body.messages.find((message: { role: string }) => message.role === "user").content,
    `${first?.snapshot}\n\nFirst message`);

  await crane.send("r", "s", "Second message");
  assert.equal(crane.session("r", "s").latest("user")?.snapshot, undefined);
  assert.equal(model.requests[1].body.messages.at(-1).content, "Second message");
});
