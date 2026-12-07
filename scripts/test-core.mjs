import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VALUE_FLAGS = new Set([
  "--test-name-pattern",
  "--test-skip-pattern",
  "--test-concurrency",
  "--test-reporter",
  "--test-reporter-destination",
  "--test-shard",
  "--test-timeout",
  "--import",
  "--require",
  "-r",
  "--conditions",
  "-C",
  "--loader",
  "--experimental-loader",
  "--env-file",
  "--env-file-if-exists",
]);

const isTarget = (a) => existsSync(a) || /\.[mc]?[jt]s$/i.test(a) || /[\\/]/.test(a);

const raw = process.argv.slice(2);
const extra = [];
let hasFiles = false;
let afterDashDash = false;

for (let i = 0; i < raw.length; i++) {
  const a = raw[i];
  if (!afterDashDash) {
    if (a === "--test") continue;
    if (a === "--") {
      afterDashDash = true;
      extra.push(a);
      continue;
    }
    if (VALUE_FLAGS.has(a)) {
      extra.push(a);
      if (i + 1 < raw.length) extra.push(raw[++i]);
      continue;
    }
    if (a.startsWith("-")) {
      extra.push(a);
      continue;
    }
  }
  extra.push(a);
  if (isTarget(a)) hasFiles = true;
}

const files = hasFiles
  ? []
  : readdirSync("test")
      .filter((f) => f.endsWith(".test.ts"))
      .sort()
      .map((f) => join("test", f));
const concurrency = process.platform === "win32" ? "2" : "4";
const args = [
  "--experimental-strip-types",
  "--no-warnings",
  "--test",
  `--test-concurrency=${concurrency}`,
  ...extra,
  ...files,
];
// Tests never see the real user home: CRANE_USER_HOME and CRANE_HOME always point at a fresh throwaway
// directory, whatever the calling shell has set (test/test-home-isolation.test.ts checks this).
const testUserHome = mkdtempSync(join(tmpdir(), "crane-test-user-home-"));
const res = spawnSync(process.execPath, args, {
  stdio: "inherit",
  env: {
    ...process.env,
    CRANE_NO_TERMINAL: process.env.CRANE_NO_TERMINAL ?? "1",
    CRANE_USER_HOME: testUserHome,
    CRANE_HOME: join(testUserHome, ".crane"),
  },
});
rmSync(testUserHome, { recursive: true, force: true });
if (res.error) throw res.error;
process.exit(res.status ?? 1);
