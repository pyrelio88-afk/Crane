// 深测发现（性能）：渠道多了以后 Core 冷启动从约 0.25 s 涨到约 2.9 s（300 渠道 / 100 CLI 账号 / 100 Bot，实测）。
// 根因：ProviderVault 每次 list()/get()/取密钥都重新读盘、校验并解密整份 providers.json 与 keys.json；
// 角色的 "*" 展开对每个渠道各调一次 get() 和一次取密钥，/api/pool 对每个渠道各 view() 一次——N 个渠道读 N 次整份文件，O(N²)。
// 这里数读盘次数（不计时，不受机器快慢影响）：展开 "*"、列出全部渠道视图，读 providers.json / keys.json 的次数与渠道数无关。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderVault } from "../src/vault.ts";

function countReads<T>(files: string[], fn: () => T): { result: T; reads: Record<string, number> } {
  const orig = fs.readFileSync;
  const reads: Record<string, number> = Object.fromEntries(files.map((f) => [f, 0]));
  (fs as any).readFileSync = function (p: any, ...rest: any[]) { const k = String(p); if (k in reads) reads[k]++; return (orig as any).call(this, p, ...rest); };
  syncBuiltinESMExports();
  try { return { result: fn(), reads }; } finally { (fs as any).readFileSync = orig; syncBuiltinESMExports(); }
}

test("vault: expanding \"*\" and listing every channel's view read providers.json and keys.json a fixed number of times, however many channels there are", (t) => {
  const home = mkdtempSync(join(tmpdir(), "crane-vault-cost-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const v = new ProviderVault(home);
  const N = 60;
  v.prepare((d) => { for (let i = 0; i < N; i++) d.add({ id: `ch${i}`, name: `渠道 ${i}`, protocol: "openai", baseUrl: `http://127.0.0.1:9/v${i}`, key: `sk-cost-test-${String(i).padStart(6, "0")}`, defaultModel: "m", purpose: "code" } as any); }).commit();
  const files = [v.file, v.secretsFile];
  const star = countReads(files, () => v.expand({ id: "a", use: "*" }, "coder"));
  assert.equal(star.result.length, N);
  assert.ok(star.result.every((s: any) => typeof s.apiKey === "string" && s.apiKey.startsWith("sk-cost-test-")));
  for (const f of files) assert.ok(star.reads[f] <= 2, `"*" read ${f} ${star.reads[f]} times for ${N} channels`);
  const views = countReads(files, () => v.list().map((p) => v.view(p)));
  assert.equal(views.result.length, N);
  for (const f of files) assert.ok(views.reads[f] <= 2, `views read ${f} ${views.reads[f]} times for ${N} channels`);
  // Still fresh: a change written by another process (another ProviderVault on the same files) is seen at once.
  const other = new ProviderVault(home);
  other.prepare((d) => { d.add({ id: "late", name: "后加", protocol: "openai", baseUrl: "http://127.0.0.1:9/late", key: "sk-cost-test-late00", defaultModel: "m", purpose: "code" } as any); }).commit();
  assert.ok(v.get("late"));
  assert.equal(v.expand({ id: "a", use: "*" }, "coder").length, N + 1);
  // Callers may edit what they read without touching the stored copy.
  v.list()[0].name = "被改了";
  assert.equal(v.get("ch0")?.name, "渠道 0");
  v.get("ch1")!.name = "也被改了";
  assert.equal(v.get("ch1")?.name, "渠道 1");
  assert.equal(v.list()[1].name, "渠道 1");
});
