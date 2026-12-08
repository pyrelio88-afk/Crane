// Rules that used to live only as prose in NEXT_AGENT_PROMPT.md / NEXT_AGENT_PROMPT_0.10.1-linux-round.md,
// moved into a mechanical check (agent-text audit, see docs/agent-text-audit/). The prose was deleted once this passed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
const isTest = (p: string) => /^test\/|\/__tests__\/|\.test\.[cm]?[jt]sx?$/.test(p);
const textFile = (p: string) => /\.(ts|tsx|mjs|cjs|js|json|md|css|html|ya?ml|txt|ps1|cs|py)$/.test(p);
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// was: 「账号数据…禁止写入日志、截图、提交记录」「不要把测试数据、本地账号、代理配置、密钥、日志或截图打进源码」
test("no logs, credentials, archives, build output or stray screenshots are tracked", () => {
  const banned = tracked.filter((p) =>
    /(^|\/)(node_modules|dist|\.crane|test-home[^/]*)\//.test(p)
    || /\.(log|pem|key|p12|pfx|zip|7z|tar|gz|har)$/i.test(p)
    || /(^|\/)\.env(\.|$)|(^|\/)(secrets|keys|credentials)\.json$|(^|\/)CHANGES_[A-Z_]+\.txt$/i.test(p));
  assert.deepEqual(banned, []);
  // Images are product assets only; screenshots belong in an acceptance directory outside the repo.
  const IMAGE_DIRS = /^(assets\/|ui\/public\/|ui\/src\/assets\/|ui\/src\/avatar\/assets\/|docs\/readme-assets\/|android\/app\/src\/main\/res\/|desktop\/)/;
  const strayImages = tracked.filter((p) => /\.(png|jpe?g|webp|gif|bmp)$/i.test(p) && !IMAGE_DIRS.test(p));
  assert.deepEqual(strayImages, []);
});

test("no real-looking secrets in tracked non-test files", () => {
  const SECRET = /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}|\bghp_[A-Za-z0-9]{36}\b|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bxox[bap]-[0-9A-Za-z-]{20,}/;
  const hits = tracked.filter((p) => textFile(p) && !isTest(p) && !/package-lock\.json$/.test(p)
    && statSync(join(ROOT, p)).size < 2_000_000 && SECRET.test(read(p)));
  assert.deepEqual(hits, []);
});

// was: §1 Magpie 网关残留 —「删除所有网关、代理、中转、外部 CLI 运行时依赖、订阅传输路径」；
// 之后用户决定把 Magpie 集成整个移除（导入、发现、用量同步、网关识别、界面）。只剩老数据兼容：旧预设 / 旧请求头照常加载并标停用。
test("Magpie integration is removed: no import, discovery, usage sync, gateway detection or bridge module", () => {
  assert.ok(!tracked.includes("src/subscriptions.ts"), "src/subscriptions.ts must stay deleted");
  assert.ok(!tracked.includes("src/magpie-usage.ts"), "src/magpie-usage.ts must stay deleted");
  const RUNTIME = /\brunMagpieSync\b|\bsyncMagpie|discoverMagpie|readMagpieGatewayPort|isLocalMagpieGateway|isMagpieLoopbackGateway|MagpieSync|CRANE_MAGPIE_|import-magpie|discover-magpie|magpie:\/\/|["'`]magpie["'`]\s*,\s*\[\s*["'`](?:data|usage)["'`]|magpie usage --csv|magpie data\b/;
  const hits = tracked.filter((p) => /^(src|ui\/src|desktop|bin)\//.test(p) && /\.(ts|tsx|mjs|cjs|js)$/.test(p) && !isTest(p) && RUNTIME.test(read(p)));
  assert.deepEqual(hits, []);
});

// was: §5「禁止标语、副标题、次级标签和解释性文案，例如“轻点形象互动……”“还没有会话”」
test("banned explanatory copy does not ship in the UI", () => {
  const BANNED = ["轻点形象互动", "还没有会话"];
  const hits = tracked.filter((p) => /^ui\/src\/.*\.(tsx?|css)$/.test(p) && !isTest(p))
    .flatMap((p) => BANNED.filter((s) => read(p).includes(s)).map((s) => `${p}: ${s}`));
  assert.deepEqual(hits, []);
});

// was: 「账号数据…禁止写入…提交记录、测试报告」— Zhipu keys (`<32 hex>.<16 alnum>`) are the format of this project's real
// upstream; unlike the scan above this one covers tests and fixtures too. The single allowed value is the synthetic
// key test/rb1-bc22-pool-key-redact.test.ts uses to prove redaction.
test("no Zhipu-format API key anywhere in tracked files except the one synthetic redaction fixture", () => {
  const ZHIPU = /\b[0-9a-f]{32}\.[A-Za-z0-9]{16}\b/g;
  const FIXTURE = "test/rb1-bc22-pool-key-redact.test.ts";
  const hits = tracked.filter((p) => textFile(p) && !/package-lock\.json$/.test(p) && statSync(join(ROOT, p)).size < 2_000_000)
    .flatMap((p) => [...read(p).matchAll(ZHIPU)].map((m) => `${p}\t${m[0]}`));
  // The fixture holds exactly one synthetic key (the literal is not repeated here, so this file stays clean).
  assert.equal(hits.filter((h) => h.startsWith(`${FIXTURE}\t`)).length, 1);
  hits.splice(0, hits.length, ...hits.filter((h) => !h.startsWith(`${FIXTURE}\t`)));
  assert.deepEqual(hits, []);
});
