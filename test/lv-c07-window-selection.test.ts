// LV-C07（live-code 12-04）：上下文窗口按角色的全部渠道判定，没看会话实际选中的渠道。glmo 配了 contextWindow=16000、
// glma 没配时，钉在 glmo 上的会话照样发出 19661 token 的请求（configuredWindow 要求「所有渠道都配了」才算数）；
// 反过来钉在 glma 上的会话又被 glmo 的小窗口拖着提前压缩。离线：不发任何请求。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountPool } from "../src/accounts.ts";
import { SessionLog } from "../src/session.ts";
import { ContextManager, ContextOverflowError, configuredWindow, smallestWindow } from "../src/context.ts";

process.env.LV_C07_KEY = "local-test-only";

function setup(providerId: string) {
  const pool = new AccountPool([
    { id: "glmo-k", provider: "openai", poolProvider: "glmo", baseUrl: "http://127.0.0.1:9/v1", model: "glm-4.6", apiKeyEnv: "LV_C07_KEY", contextWindow: 16_000 } as any,
    { id: "glma-k", provider: "anthropic", poolProvider: "glma", baseUrl: "http://127.0.0.1:9/v1", model: "glm-4.6", apiKeyEnv: "LV_C07_KEY" } as any,
  ]);
  const dir = mkdtempSync(join(tmpdir(), "lv-c07-"));
  const log = new SessionLog(join(dir, "s.jsonl"), "coder");
  // ≈ 20k token of history (3 chars / token for CJK-free text in the estimator is generous; make it plainly large)
  log.append({ type: "user", text: "x ".repeat(45_000) } as any);
  const role: any = { id: "coder", name: "C", accounts: pool.slots.map((s: any) => s.cfg), model: "glm-4.6", context: { auto: false } };
  const execution = { kind: "pool" as const, providerId, model: "glm-4.6" };
  const cm = new ContextManager({ log, role, pool, workspace: dir, state: () => ({}) as any, emit: () => {}, mainAlias: "glm-4.6", execution });
  return { pool, role, cm, execution, dir };
}

test("LV-C07 钉在配了 16000 窗口的渠道上：按该渠道的窗口拒发，而不是照发", async () => {
  const { pool, role, cm, execution, dir } = setup("glmo");
  try {
    assert.equal(configuredWindow(role, pool, "glm-4.6", execution), 16_000);
    assert.equal(cm.window(), 16_000);
    const est = cm.estimate("system", []);
    assert.ok(est > 16_000, `fixture must exceed the window (est=${est})`);
    await assert.rejects(cm.maybeCompact("system", []), ContextOverflowError);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("LV-C07 钉在没配窗口的渠道上：用该渠道自己的窗口，不被别的渠道的 16000 拖小", async () => {
  const { pool, role, cm, execution, dir } = setup("glma");
  try {
    assert.equal(configuredWindow(role, pool, "glm-4.6", execution), undefined);
    assert.ok(smallestWindow(role, pool, "glm-4.6", execution) > 16_000, "glma's own (guessed) window");
    assert.ok(cm.window() > 16_000);
    assert.equal(await cm.maybeCompact("system", []), false, "fits glma's window: no overflow error, nothing to compact");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
