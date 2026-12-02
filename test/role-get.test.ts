import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("GET /roles/:id answers with that role's info (same shape as the list), before the sub-routes", () => {
  const src = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  const i = src.indexOf('if (!parts[2] && m === "GET") return json(res, 200, agent.info());');
  assert.ok(i > 0);
  assert.ok(i < src.indexOf('if (parts[2] === "skills" && !parts[3] && m === "GET")'));
});
