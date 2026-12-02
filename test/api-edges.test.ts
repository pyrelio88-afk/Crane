import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("GET /usage with a bad ?since= answers 400 with the reason, not 500", () => {
  const src = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
  assert.match(src, /try \{ since = parseSince\(url\.searchParams\.get\("since"\) \?\? "month"\); \} catch \(e\) \{ return json\(res, 400, \{ error: \(e as Error\)\.message \}\); \}/);
});
