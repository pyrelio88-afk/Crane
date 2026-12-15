// 端到端测试的公共设施：在临时 CRANE_HOME 里启动打包后的 Core（core-dist/cli.mjs），用本机回环会话拿令牌，
// 用 Playwright 无头 Chromium 打开真实 UI。Key 一律是合成占位值，测试产物（截图、指标）写到 E2E_OUT。
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const OUT = resolve(process.env.E2E_OUT ?? join(ROOT, "e2e", ".out"));
export const SHOTS = join(OUT, "shots");
/** 合成占位 Key：形如真 Key，但明确不是。 */
export const SYNTHETIC_KEY = "sk-e2e-synthetic-placeholder-0000";

export function assertBuilt() {
  if (!existsSync(join(ROOT, "ui", "dist", "index.html"))) throw new Error("ui/dist 不存在：先运行 npm run build:ui");
  if (!existsSync(join(ROOT, "core-dist", "cli.mjs"))) throw new Error("core-dist 不存在：先运行 node scripts/bundle-core.mjs");
}

/** 当前进程树里某个 pid 的常驻内存（KB）；只在 Linux 上可读，其他平台返回 null。 */
export function rssKb(pid) {
  try {
    const m = /VmRSS:\s+(\d+)\s+kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return m ? Number(m[1]) : null;
  } catch { return null; }
}

/** Start the bundled Core in a fresh home. Resolves once it prints its address. */
export async function startCore({ home = mkdtempSync(join(tmpdir(), "crane-e2e-home-")), env = {}, seedUserHome } = {}) {
  assertBuilt();
  // 用户目录也是临时的：Core 读的 ~/.claude、~/.codex、~/.cc-switch 都在这里，不碰本机真实配置。
  const userHome = join(home, "user-home");
  mkdirSync(userHome, { recursive: true });
  seedUserHome?.(userHome);
  const startedAt = performance.now();
  const child = spawn(process.execPath, [join(ROOT, "core-dist", "cli.mjs"), "serve", "--port", "0"], {
    cwd: home, env: { ...process.env, ...env, CRANE_HOME: home, CRANE_USER_HOME: userHome, HOME: userHome, USERPROFILE: userHome },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stderr.on("data", (d) => { log += d; });
  const base = await new Promise((accept, reject) => {
    const timer = setTimeout(() => reject(new Error(`Core 30 秒内没有启动：\n${log}`)), 30_000);
    child.stdout.on("data", (d) => {
      log += d;
      const m = /running on (http:\/\/127\.0\.0\.1:\d+)\//.exec(log);
      if (m) { clearTimeout(timer); accept(m[1]); }
    });
    child.once("exit", (code) => { clearTimeout(timer); reject(new Error(`Core 提前退出（${code}）：\n${log}`)); });
  });
  const listenMs = performance.now() - startedAt;
  const r = await fetch(`${base}/api/local-session`, { method: "POST", headers: { origin: base } });
  if (!r.ok) throw new Error(`local-session ${r.status}`);
  const { token } = await r.json();
  const api = async (path, init = {}) => {
    const res = await fetch(base + path, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
    const text = await res.text();
    if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} → ${res.status} ${text.slice(0, 200)}`);
    try { return JSON.parse(text); } catch { return text; }
  };
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise((r) => child.once("close", r));
      const wait = (ms) => new Promise((r) => {
        const t = setTimeout(r, ms);
        closed.then(() => { clearTimeout(t); r(); });
      });
      await fetch(`${base}/api/shutdown`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(2000),
      }).catch(() => {});
      await wait(3000);
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32" && child.pid) {
          const systemDir = join(process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows", "System32");
          spawnSync(join(systemDir, "taskkill.exe"), ["/F", "/T", "/PID", String(child.pid)], {
            stdio: "ignore", windowsHide: true, timeout: 5000,
          });
          try { child.kill(); } catch {}
        } else {
          try { child.kill("SIGTERM"); } catch {}
          await wait(1500);
          if (child.exitCode === null && child.signalCode === null) {
            try { child.kill("SIGKILL"); } catch {}
          }
        }
        await wait(2000);
      }
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  };
  return { base, home, userHome, token, api, pid: child.pid, listenMs, startedAt, log: () => log, stop };
}

/** Send one Code message over the API and wait for the turn to end (reads the SSE stream to its close). */
export async function sendMessage(core, roleId, sessionId, text) {
  const res = await fetch(`${core.base}/api/roles/${encodeURIComponent(roleId)}/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${core.token}` }, body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`messages → ${res.status} ${await res.text()}`);
  await res.text();
}

export async function launchBrowser() {
  const { chromium } = await import("playwright");
  return chromium.launch({ args: ["--enable-precise-memory-info", "--js-flags=--expose-gc"] });
}

export function writeMetrics(name, data) {
  mkdirSync(OUT, { recursive: true });
  const file = join(OUT, "metrics.json");
  let all = {};
  try { all = JSON.parse(readFileSync(file, "utf8")); } catch { /* 第一次写 */ }
  all[name] = { ...data, at: new Date().toISOString() };
  writeFileSync(file, JSON.stringify(all, null, 2));
}

export async function shot(page, name) {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}
