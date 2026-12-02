// @vitest-environment node
import { expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionCorruptError, SessionLog } from "../../src/session.ts";
import { registerSecret } from "../../src/security/redact.ts";

it.each([
  { type: "user", text: 4 },
  { type: "assistant", text: "hi", toolCalls: {} },
  { type: "assistant", text: "hi", toolCalls: [null] },
  { type: "approval", requestId: "request", call: null },
])("isolates a well-formed JSON event with a corrupt %j payload", (event) => {
  const dir = mkdtempSync(join(tmpdir(), "crane-session-payload-"));
  try {
    const path = join(dir, "session.jsonl");
    const content = JSON.stringify({ ...event, id: 1, ts: 1, turn: 1 }) + "\n";
    writeFileSync(path, content);
    expect(() => new SessionLog(path, "coder")).toThrow(SessionCorruptError);
    expect(readFileSync(path, "utf8")).toBe(content);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

it("redacts credential text from the active log while migrating a legacy session", () => {
  const dir = mkdtempSync(join(tmpdir(), "crane-session-migration-"));
  const sentinel = randomUUID();
  registerSecret(sentinel);
  try {
    const path = join(dir, "session.jsonl");
    writeFileSync(path, JSON.stringify({ role: "user", content: `credential: ${sentinel}` }) + "\n");
    expect(new SessionLog(path, "coder").messages()[0]?.content).not.toContain(sentinel);
    expect(readFileSync(path, "utf8")).not.toContain(sentinel);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
