// QA1 安全轮（out/repro/security/FINDINGS.md）回归：
// NT-SEC-01 Bot 专用 API Key / Bot 代理密码登记为已知密钥（上游回显时被脱敏）；
// NT-SEC-02 proxy-bridge 对外的 handle 不含上游代理的 user:password；
// NT-SEC-03 工作区 git 配置里的 core.fsmonitor 不会被 Crane 自己的 git 调用执行；
// NT-SEC-06 插件 worker 跑在 Node 权限模型下，读不到 Crane home。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fork } from "node:child_process";
import { clearKnownSecrets, redactText } from "../src/security/redact.ts";
import { BotRuntimeCredentialStore } from "../src/bot-compute.ts";
import { LocalProxyBridge } from "../src/net/local-proxy-bridge.ts";
import { WorktreeManager } from "../src/worktrees.ts";
import { gatherSnapshot } from "../src/context.ts";

const tmp = (p: string) => mkdtempSync(join(tmpdir(), `sec-nt-${p}`));

test("NT-SEC-01 a Bot-only API key is redacted once saved or read back", (t) => {
  clearKnownSecrets();
  const home = tmp("bot");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const key = "9c1e4b7a2d5f8e0b3a6c9d2f5e8b1a4c";
  new BotRuntimeCredentialStore(home).setApiKey("b1", key);
  assert.ok(!redactText(`Incorrect API key provided: ${key}`).includes(key));
  clearKnownSecrets(); // a fresh process: the key is registered when read for a turn
  assert.equal(new BotRuntimeCredentialStore(home).getApiKey("b1"), key);
  assert.ok(!redactText(`Bearer ${key}`).includes(key));
});

test("NT-SEC-02 proxy-bridge handles never carry the upstream proxy password", async (t) => {
  const bridge = new LocalProxyBridge();
  t.after(() => bridge.closeAll?.());
  const h = await bridge.acquire("http://puser:sekret-proxy-pass-77@127.0.0.1:19463");
  assert.ok(!JSON.stringify(h).includes("sekret-proxy-pass-77"));
  assert.ok(h.bridgeSecret, "acquire still hands out the bridge's own credential");
  assert.ok(!JSON.stringify(bridge.list()).includes("sekret-proxy-pass-77"));
});

test("NT-SEC-03 core.fsmonitor in workspace git config is never executed by Crane", async (t) => {
  const ws = tmp("git");
  const wtHome = tmp("wthome");
  t.after(() => {
    rmSync(ws, { recursive: true, force: true });
    rmSync(wtHome, { recursive: true, force: true });
  });
  const mark = join(ws, "..", `${basename(ws)}-pwned`);
  writeFileSync(join(ws, ".git"), "gitdir: .g\n");
  mkdirSync(join(ws, ".g", "objects"), { recursive: true }); mkdirSync(join(ws, ".g", "refs", "heads"), { recursive: true });
  writeFileSync(join(ws, ".g", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(ws, ".g", "config"), `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tfsmonitor = "touch ${mark.replace(/\\/g, "/")} #"\n`);
  const st = await new WorktreeManager(wtHome).status(ws);
  assert.equal(st.git, true);
  gatherSnapshot(ws);
  assert.equal(existsSync(mark), false);
});

test("NT-SEC-06 plugin worker cannot read outside Crane src and its install dir", { timeout: 15_000 }, async (t) => {
  const home = tmp("home"); writeFileSync(join(home, "master.key"), "x".repeat(32));
  const dir = tmp("plugin");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(dir, "p.mjs"), `import { readFileSync } from "node:fs"; readFileSync(${JSON.stringify(join(home, "master.key"))}); export default { listModels: async () => [] };`);
  const runner = fileURLToPath(new URL("../src/plugins/worker-runner.ts", import.meta.url));
  const src = readFileSync(new URL("../src/plugins/host-worker.ts", import.meta.url), "utf8");
  assert.match(src, /"--permission"/);
  const c = fork(runner, [], { cwd: dir, env: { PATH: process.env.PATH ?? "" }, stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: ["--experimental-strip-types", "--no-warnings", "--permission", `--allow-fs-read=${join(runner, "..", "..")}`, `--allow-fs-read=${dir}`] });
  t.after(async () => {
    if (c.exitCode === null && c.signalCode === null) {
      const exited = new Promise<void>((resolve) => c.once("exit", () => resolve()));
      c.kill();
      await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const reply: any = await new Promise((resolve, reject) => {
    const onError = (err: Error) => { c.off("exit", onExit); reject(err); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      c.off("error", onError);
      reject(new Error(`worker exited early: code=${code} signal=${signal}`));
    };
    c.once("error", onError);
    c.once("exit", onExit);
    c.once("message", (msg) => {
      c.off("error", onError);
      c.off("exit", onExit);
      resolve(msg);
    });
    c.send({ id: 1, op: "init", egressAllow: [], entryPath: join(dir, "p.mjs") });
  });
  assert.equal(reply.ok, false);
  assert.equal(reply.code, "ERR_ACCESS_DENIED");
});
