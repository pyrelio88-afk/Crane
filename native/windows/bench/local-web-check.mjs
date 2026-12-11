// 本地自检 web-scenario.mjs（不是对照数据）：假模型 + 造数据 + Core 网页界面 + 无头 Chromium，把场景完整跑一遍。
//   node local-web-check.mjs <仓库根> [事件数]
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeModel } from "./fake-model.mjs";
import { runWebScenario, waitTitleEpoch } from "./web-scenario.mjs";

const root = process.argv[2];
const events = process.argv[3] ?? "3000";
const { chromium } = await import(join(root, "node_modules", "playwright", "index.mjs"));
const model = await startFakeModel();
const home = mkdtempSync(join(tmpdir(), "crane-webcheck-"));
execFileSync(process.execPath, [new URL("./seed.mjs", import.meta.url).pathname, "--home", home, "--core", root, "--model", model.url, "--events", events], { stdio: "inherit" });
const manifest = JSON.parse(readFileSync(join(home, "bench-manifest.json"), "utf8"));
const core = spawn(process.execPath, [join(root, "core-dist", "cli.mjs"), "serve", "--port", "0"], { cwd: root, env: { ...process.env, CRANE_HOME: home, CRANE_USER_HOME: join(home, "user-home") }, stdio: ["ignore", "pipe", "pipe"] });
let log = "";
core.stderr.on("data", (d) => (log += d));
const base = await new Promise((r) => core.stdout.on("data", (d) => { log += d; const m = /running on (http:\/\/127\.0\.0\.1:\d+)\//.exec(log); if (m) r(m[1]); }));
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1340, height: 880 } });
page.on("pageerror", (e) => console.error("[pageerror]", e.message));
try {
  await page.goto(base + "/");
  const epoch = await waitTitleEpoch(page, manifest.sessions[0].title);
  console.log("first title at", Math.round(epoch - Date.now()), "ms from now");
  const guide = page.getByRole("complementary", { name: "新手引导" });
  if (await guide.count()) await guide.getByRole("button", { name: "跳过引导" }).click().catch(() => {});
  const out = await runWebScenario(page, { manifest, app: "web-local-check", memory: async () => null, cpu: async () => null, log: (m) => console.log(new Date().toISOString(), m) });
  console.log(JSON.stringify(out, null, 2));
} catch (e) {
  await page.screenshot({ path: "/tmp/webcheck-fail.png" });
  throw e;
} finally {
  await browser.close();
  core.kill();
  await model.close();
  rmSync(home, { recursive: true, force: true });
}
