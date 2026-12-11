// CI 用：在 runner 上起本地假模型 + 一份全新的 Crane Core（临时 CRANE_HOME，合成占位 Key），
// 供模拟器里的 instrumented 测试经 10.0.2.2 访问。状态写到 $CRANE_CI_STATE（默认 android/build/ci-core.json），
// 令牌只在这台 runner 的临时文件里，绝不进仓库或日志。进程常驻，直到作业结束。
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeModel } from "../../e2e/fake-model.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STATE = resolve(process.env.CRANE_CI_STATE ?? join(ROOT, "android", "build", "ci-core.json"));
const PORT = Number(process.env.CRANE_CI_PORT ?? 7788);
const SYNTHETIC_KEY = "sk-e2e-synthetic-placeholder-0000";

const model = await startFakeModel();
const home = mkdtempSync(join(tmpdir(), "crane-android-ci-"));
const userHome = join(home, "user-home");
mkdirSync(userHome, { recursive: true });
const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts"), "serve", "--port", String(PORT)], {
  cwd: home, env: { ...process.env, CRANE_HOME: home, CRANE_USER_HOME: userHome, HOME: userHome },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stderr.on("data", (d) => { log += d; process.stderr.write(d); });
const base = await new Promise((ok, fail) => {
  const t = setTimeout(() => fail(new Error(`Core 60 秒内没有启动：\n${log}`)), 60_000);
  child.stdout.on("data", (d) => {
    log += d;
    const m = /running on (http:\/\/127\.0\.0\.1:\d+)\//.exec(log);
    if (m) { clearTimeout(t); ok(m[1]); }
  });
  child.once("exit", (c) => { clearTimeout(t); fail(new Error(`Core 提前退出（${c}）：\n${log}`)); });
});
const r = await fetch(`${base}/api/local-session`, { method: "POST", headers: { origin: base } });
if (!r.ok) throw new Error(`local-session ${r.status}`);
const { token } = await r.json();
const api = async (path, init = {}) => {
  const res = await fetch(base + path, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} → ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
};
await api("/api/pool", { method: "POST", body: JSON.stringify({ name: "CI 假模型", purpose: "code", baseUrl: model.url, defaultModel: "e2e-model", models: ["e2e-model"], key: SYNTHETIC_KEY }) });
// 代码工作区测试用的本地仓库：一次提交，之后改一个文件、加一个新文件（没有 origin 远端）
const repo = join(home, "ci-repo");
mkdirSync(repo, { recursive: true });
const git = (...args) => execFileSync("git", ["-c", "user.name=Crane CI", "-c", "user.email=ci@crane.invalid", ...args], { cwd: repo, stdio: "pipe" });
git("init", "-q", "-b", "main");
git("config", "user.name", "Crane CI"); git("config", "user.email", "ci@crane.invalid"); // Core 的 HOME 是临时目录，提交身份写在仓库里
writeFileSync(join(repo, "README.md"), "# ci repo\n");
git("add", "-A"); git("commit", "-q", "-m", "ci: init");
writeFileSync(join(repo, "README.md"), "# ci repo\n\nchanged by CI\n");
writeFileSync(join(repo, "notes.txt"), "new file\n");
mkdirSync(dirname(STATE), { recursive: true });
writeFileSync(STATE, JSON.stringify({ base, port: PORT, token, home, repo, pid: child.pid }), { mode: 0o600 });
console.log(`CI Core 就绪：${base}（模拟器内用 http://10.0.2.2:${PORT}）`);
const stop = () => { child.kill("SIGTERM"); model.close?.(); process.exit(0); };
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
