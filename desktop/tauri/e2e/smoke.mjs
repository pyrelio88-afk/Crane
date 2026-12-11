#!/usr/bin/env node
// Real-window smoke test for the Tauri shell (CI: .github/workflows/tauri.yml, all three platforms).
//
//   node desktop/tauri/e2e/smoke.mjs <path to the built crane-desktop binary>
//
// 1. Starts the app with CRANE_DESKTOP_SMOKE_TEST=1 on a fresh CRANE_HOME. The shell itself (src/smoke.rs)
//    waits for the Core handshake and the main page, checks window.CraneDesktop, creates a webview Bot for a
//    local test page, mounts it through CraneDesktop.botView.mount, waits for it to load, writes
//    state/desktop-smoke.json and quits the normal way.
//    It also mounts Bots with a dedicated proxy (CRANE_DESKTOP_SMOKE_PROXY_BOTS): an HTTP proxy with a sign-in,
//    the same proxy with a wrong password, a proxy that is down, and a SOCKS5 proxy with a sign-in. Their pages
//    live on made-up `.test` hosts that only this script's proxies can reach, and a "canary" server on loopback
//    that the proxies never forward to: any request it receives went around the proxy.
// 2. Checks that result, that the test page was really fetched by the WebView, the proxy outcomes, and that
//    Core is gone after quit.
// 3. Starts the app again normally, kills the shell process outright and checks that Core went with it (Windows:
//    the job object; everywhere: Core watches the pipe the shell holds and the shell's pid, src/shutdown-signals.ts).
// 4. Plants a fake leftover Core (`… serve --desktop`, whose recorded shell is gone) in desktop.json and starts
//    the app: it must stop the leftover and start normally instead of refusing.
// 5. Starts it with phone access over HTTPS (CRANE_DESKTOP_SMOKE_PHONE=https): the window stays on plain loopback,
//    phones get TLS with Crane's own certificate on the phone port, and that port refuses plain HTTP.
// On Linux run it under xvfb-run. Prints a table and appends it to $GITHUB_STEP_SUMMARY; exits 1 on a failed check.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { createServer, request } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

const app = process.argv[2];
if (!app || !existsSync(app)) {
  console.error(`usage: smoke.mjs <crane-desktop binary> (not found: ${app ?? "(none)"})`);
  process.exit(2);
}
const isWindows = process.platform === "win32";
const isMac = process.platform === "darwin";
const results = [];
const check = (name, ok, detail = "", required = true) => {
  results.push({ name, ok: Boolean(ok), detail: String(detail ?? "").slice(0, 300), required });
  console.log(`${ok ? "PASS" : required ? "FAIL" : "INFO"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
};
async function goneWithin(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await sleep(200);
  }
  return !alive(pid);
}
const readJson = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
// HTTPS to a self-signed server: accept it here, hand back the certificate it showed so the caller can compare.
const httpsPing = (port) => new Promise((resolve) => {
  const req = httpsRequest({ host: "127.0.0.1", port, path: "/api/ping", timeout: 5000, rejectUnauthorized: false, agent: false }, (res) => {
    const fingerprint = res.socket.getPeerCertificate()?.fingerprint256 ?? null;
    res.resume(); resolve({ ok: res.statusCode === 200, fingerprint });
  });
  req.on("error", () => resolve({ ok: false, fingerprint: null }));
  req.on("timeout", () => { req.destroy(); resolve({ ok: false, fingerprint: null }); });
  req.end();
});
const ping = (port) => new Promise((resolve) => {
  const req = request({ host: "127.0.0.1", port, path: "/api/ping", timeout: 2000 }, (res) => { res.resume(); resolve(res.statusCode === 200); });
  req.on("error", () => resolve(false));
  req.on("timeout", () => { req.destroy(); resolve(false); });
  req.end();
});

// A page for the Bot webview. Only a real browser engine fetches it (the shell itself never does).
const hits = [];
const DOWNLOAD_BYTES = 4 * 1024 * 1024;
const pageServer = createServer((req, res) => {
  hits.push({ path: req.url, ua: String(req.headers["user-agent"] ?? "") });
  if (req.url === "/favicon.ico") { res.writeHead(404).end(); return; }
  // A slow download with a known size: the shell must report bytes while it comes in.
  if (req.url === "/download") {
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(DOWNLOAD_BYTES), "content-disposition": 'attachment; filename="crane-e2e.bin"', "cache-control": "no-store" });
    let sent = 0;
    const chunk = Buffer.alloc(DOWNLOAD_BYTES / 16, 7);
    const timer = setInterval(() => {
      res.write(chunk); sent += chunk.length;
      if (sent >= DOWNLOAD_BYTES) { clearInterval(timer); res.end(); }
    }, 200);
    req.on("close", () => clearInterval(timer));
    return;
  }
  if (req.url.startsWith("/perm-result")) { res.writeHead(204).end(); return; }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end("<!doctype html><title>Crane E2E Bot</title><h1>Crane E2E Bot page</h1>");
});
await new Promise((r) => pageServer.listen(0, "127.0.0.1", r));
const botUrl = `http://127.0.0.1:${pageServer.address().port}/bot`;
const pagePort = pageServer.address().port;

// ---------------------------------------------------------------- dedicated-proxy fixtures (synthetic sign-ins)
// Requests that reach the canary bypassed the proxy (the proxies refuse to forward there).
const canaryHits = [];
const canary = createServer((req, res) => { canaryHits.push(req.url); res.writeHead(204).end(); });
await new Promise((r) => canary.listen(0, "127.0.0.1", r));
const canaryPort = canary.address().port;
const PROXY_USER = "crane-e2e", PROXY_PASS = "synthetic-proxy-pass-7f3a";
const FAKE_HOSTS = new Set(["crane-e2e-proxied.test", "crane-e2e-wrongpass.test", "crane-e2e-socks.test"]);
const viaPage = []; // requests the page server got through a proxy: { path, via }
const proxiedPage = (path) => `<!doctype html><title>Crane E2E proxied</title><h1>${path}</h1>`
  + `<img src="http://127.0.0.1:${canaryPort}/leak-img${path}" width="1" height="1">`
  + `<script>fetch("http://127.0.0.1:${canaryPort}/leak-fetch${path}").catch(()=>{})</script>`;
const viaServer = createServer((req, res) => {
  viaPage.push({ path: req.url, via: String(req.headers["x-crane-e2e-via"] ?? "tunnel") });
  if (req.url === "/favicon.ico") { res.writeHead(404).end(); return; }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(proxiedPage(req.url));
});
await new Promise((r) => viaServer.listen(0, "127.0.0.1", r));
const viaPort = viaServer.address().port;

const httpProxyLog = []; // { kind, target, auth: "ok" | "missing" | "wrong" }
const authOf = (header) => {
  if (!header) return "missing";
  const m = /^Basic\s+(.+)$/i.exec(String(header));
  return m && Buffer.from(m[1], "base64").toString("utf8") === `${PROXY_USER}:${PROXY_PASS}` ? "ok" : "wrong";
};
const httpProxy = createServer((req, res) => {
  let target;
  try { target = new URL(req.url); } catch { res.writeHead(400).end(); return; }
  const auth = authOf(req.headers["proxy-authorization"]);
  httpProxyLog.push({ kind: "GET", target: target.host, path: target.pathname, auth });
  if (auth !== "ok") { res.writeHead(407, { "proxy-authenticate": 'Basic realm="crane-e2e"' }).end(); return; }
  if (!FAKE_HOSTS.has(target.hostname)) { res.writeHead(403).end(); return; }
  const headers = { ...req.headers, "x-crane-e2e-via": "http-proxy" };
  delete headers["proxy-authorization"];
  const up = request({ host: "127.0.0.1", port: viaPort, path: target.pathname + target.search, method: req.method, headers }, (r) => { res.writeHead(r.statusCode ?? 502, r.headers); r.pipe(res); });
  up.on("error", () => { try { res.writeHead(502).end(); } catch {} });
  req.pipe(up);
});
httpProxy.on("connect", (req, socket, head) => {
  const [host] = String(req.url).split(":");
  const auth = authOf(req.headers["proxy-authorization"]);
  httpProxyLog.push({ kind: "CONNECT", target: req.url, auth });
  if (auth !== "ok") { socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="crane-e2e"\r\nContent-Length: 0\r\n\r\n'); return; }
  if (!FAKE_HOSTS.has(host)) { socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"); return; }
  const up = netConnect(viaPort, "127.0.0.1", () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head?.length) up.write(head); up.pipe(socket); socket.pipe(up); });
  up.on("error", () => socket.destroy());
  socket.on("error", () => up.destroy());
});
await new Promise((r) => httpProxy.listen(0, "127.0.0.1", r));
const httpProxyPort = httpProxy.address().port;

// Minimal SOCKS5 (RFC 1928 / 1929) with a user name and password; only the fake hosts are reachable.
const socksLog = []; // { target, auth }
const socks = createTcpServer((sock) => {
  let buf = Buffer.alloc(0), stage = "greet", auth = "missing";
  sock.on("error", () => {});
  sock.on("data", function onData(chunk) {
    buf = Buffer.concat([buf, chunk]);
    if (stage === "greet" && buf.length >= 2 && buf.length >= 2 + buf[1]) {
      const methods = buf.subarray(2, 2 + buf[1]);
      buf = buf.subarray(2 + buf[1]);
      if (!methods.includes(0x02)) { socksLog.push({ target: "", auth: "missing" }); sock.end(Buffer.from([5, 0xff])); return; }
      sock.write(Buffer.from([5, 2])); stage = "auth";
    }
    if (stage === "auth" && buf.length >= 2) {
      const ul = buf[1]; if (buf.length < 3 + ul) return; const pl = buf[2 + ul]; if (buf.length < 3 + ul + pl) return;
      const user = buf.subarray(2, 2 + ul).toString(), pass = buf.subarray(3 + ul, 3 + ul + pl).toString();
      buf = buf.subarray(3 + ul + pl);
      auth = user === PROXY_USER && pass === PROXY_PASS ? "ok" : "wrong";
      if (auth !== "ok") { socksLog.push({ target: "", auth }); sock.end(Buffer.from([1, 1])); return; }
      sock.write(Buffer.from([1, 0])); stage = "request";
    }
    if (stage === "request" && buf.length >= 5) {
      const atyp = buf[3];
      let host = "", end = 0;
      if (atyp === 3) { const n = buf[4]; if (buf.length < 7 + n) return; host = buf.subarray(5, 5 + n).toString(); end = 5 + n; }
      else if (atyp === 1) { if (buf.length < 10) return; host = [...buf.subarray(4, 8)].join("."); end = 8; }
      else { sock.end(Buffer.from([5, 8, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
      const port = buf.readUInt16BE(end); const rest = buf.subarray(end + 2);
      socksLog.push({ target: `${host}:${port}`, auth });
      sock.off("data", onData);
      if (!FAKE_HOSTS.has(host)) { sock.end(Buffer.from([5, 2, 0, 1, 0, 0, 0, 0, 0, 0])); return; }
      const up = netConnect(viaPort, "127.0.0.1", () => { sock.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0])); if (rest.length) up.write(rest); up.pipe(sock); sock.pipe(up); });
      up.on("error", () => sock.destroy());
    }
  });
});
await new Promise((r) => socks.listen(0, "127.0.0.1", r));
const socksPort = socks.address().port;
// A port with nothing listening: the "proxy is down" case.
const deadPort = await new Promise((r) => { const t = createTcpServer(); t.listen(0, "127.0.0.1", () => { const p = t.address().port; t.close(() => r(p)); }); });
const proxyBots = [
  { name: "http-auth", url: "http://crane-e2e-proxied.test/proxied", proxyUrl: `http://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:${httpProxyPort}` },
  { name: "http-wrong-pass", url: "http://crane-e2e-wrongpass.test/wrongpass", proxyUrl: `http://${PROXY_USER}:not-the-password@127.0.0.1:${httpProxyPort}` },
  { name: "proxy-down", url: `http://127.0.0.1:${canaryPort}/dead-direct`, proxyUrl: `http://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:${deadPort}` },
  { name: "socks5-auth", url: "http://crane-e2e-socks.test/socks", proxyUrl: `socks5://${PROXY_USER}:${PROXY_PASS}@127.0.0.1:${socksPort}` },
];

function launch(home, extraEnv) {
  const child = spawn(app, [], {
    env: { ...process.env, CRANE_HOME: home, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (b) => { out += b; });
  child.stderr.on("data", (b) => { out += b; });
  const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
  return { child, exited, output: () => out };
}
const logTail = (home) => { try { return readFileSync(join(home, "state", "desktop-app.log"), "utf8").split("\n").slice(-60).join("\n"); } catch { return "(no desktop-app.log)"; } };

// ---------------------------------------------------------------- 1. smoke run
const home1 = mkdtempSync(join(tmpdir(), "crane-tauri-e2e-"));
const run = launch(home1, { CRANE_DESKTOP_SMOKE_TEST: "1", CRANE_DESKTOP_SMOKE_BOT_URL: botUrl, CRANE_DESKTOP_SMOKE_CRASH: "1", CRANE_DESKTOP_SMOKE_BOT_EXTRAS: "1", CRANE_DESKTOP_SMOKE_PROXY_BOTS: JSON.stringify(proxyBots) });
const timeout = sleep(300_000).then(() => "timeout");
const outcome = await Promise.race([run.exited, timeout]);
if (outcome === "timeout") run.child.kill("SIGKILL");
const smoke = readJson(join(home1, "state", "desktop-smoke.json"));
check("应用在时限内自行退出 / app quit by itself", outcome !== "timeout", outcome === "timeout" ? "timed out after 300 s" : `exit ${outcome.code ?? outcome.signal}`);
check("退出码 0 / exit code 0", outcome !== "timeout" && outcome.code === 0, outcome?.code);
check("冒烟结果已写出 / smoke result written", Boolean(smoke), smoke ? "" : run.output().slice(-500));
const core = smoke?.core ?? {};
const page = smoke?.page ?? {};
const bot = smoke?.bot ?? {};
check("Core 握手成功（桌面令牌、pid、端口）/ Core handshake", core.ready === true && core.pid > 0 && core.port > 0, JSON.stringify(core));
check("主界面已加载（统一外壳）/ main UI loaded", page.shellUi === true, `origin=${page.origin ?? "?"}`);
check("页面经回环访问 Core / page reaches Core", page.ping === 200, `ping=${page.ping}`);
check("window.CraneDesktop 存在 / bridge present", page.craneDesktop === "object" && page.isDesktopApp === true && page.shell === "tauri" && page.frozen === true, `type=${page.craneDesktop} shell=${page.shell} frozen=${page.frozen}`);
check("IPC 往返（getWindowEnv）/ IPC round trip", page.windowEnvShell === "tauri", `windowEnv.shell=${page.windowEnvShell}`);
check("打开 Bot webview（botView.mount）/ Bot view mounted", bot.mount?.mount?.ok === true, JSON.stringify(bot.mount ?? bot.error ?? null));
check("Bot 使用独立分区 / Bot on its own partition", typeof bot.partition === "string" && bot.partition === `persist:crane-bot-${bot.botId}`, bot.partition);
check("Bot 网页加载完成 / Bot page finished loading", bot.loads > 0 && bot.ok === true, `loads=${bot.loads} url=${bot.viewUrl}`);
const botStates = Array.isArray(smoke?.botStates) ? smoke.botStates : [];
check("Bot 状态事件到达主界面 / Bot state events reach the Core page", botStates.includes(`${bot.botId}:ready`), JSON.stringify(botStates).slice(0, 200));
const pageHits = hits.filter((h) => h.path === "/bot" || h.path.startsWith("/bot?"));
check("测试页确由 WebView 请求 / test page fetched by the WebView", pageHits.length > 0 && pageHits.every((h) => /Mozilla\//.test(h.ua)), pageHits[0]?.ua ?? "no request");
const crash = smoke?.crash ?? {};
check("Bot 网页进程崩溃后显示中断提示 / crash state shown after the page process died", crash.crashStates > 0, JSON.stringify(crash).slice(0, 260));
check("点刷新后 Bot 网页恢复 / refresh brings the page back", crash.recovered === true, `loads ${crash.loadsBefore} → ${crash.loadsAfter}`);

// ---- back / forward from the WebView's own history
const nav = smoke?.nav ?? {};
check("Bot 网页后退后可前进 / forward is offered after going back", nav.afterBack?.[1] === true && nav.afterBack?.[0] === false, JSON.stringify(nav).slice(0, 260));
check("前进回到第二页、不再可前进 / forward goes back to page 2", nav.afterForward?.[0] === true && nav.afterForward?.[1] === false && hits.some((h) => h.path === "/bot?page=2"), JSON.stringify(nav.afterForward ?? null));
check("界面收到可前进的状态 / the Core page got canGoForward", Array.isArray(nav.states) && nav.states.includes(`${bot.botId}:ready:fwd`), JSON.stringify(nav.states ?? null).slice(0, 200));
// ---- download with byte progress
const dl = smoke?.download ?? {};
const dlEvents = Array.isArray(dl.events) ? dl.events : [];
const midway = dlEvents.filter((e) => e.state === "progressing" && e.receivedBytes > 0 && e.receivedBytes < DOWNLOAD_BYTES);
const doneEvent = dlEvents.find((e) => e.state === "completed");
check("下载过程中报告已收字节 / bytes reported while downloading", midway.length > 0, `${midway.length} progress event(s): ${midway.map((e) => e.receivedBytes).slice(0, 6).join(", ")}`);
check("下载过程中报告总字节（Windows / Linux）/ total bytes known (Windows / Linux)", isMac || midway.some((e) => e.totalBytes === DOWNLOAD_BYTES), JSON.stringify(midway[0] ?? null), !isMac);
check("下载完成且字节数正确 / download completed with the right size", doneEvent?.receivedBytes === DOWNLOAD_BYTES && dl.size === DOWNLOAD_BYTES, `event=${doneEvent?.receivedBytes} file=${dl.size}`);
// ---- permission prompt answered without a reload (Windows / Linux; macOS still reloads after an allow)
const perm = smoke?.permission ?? {};
const permHit = hits.find((h) => h.path.startsWith("/perm-result"));
const immediate = perm.prompted === true && perm.reloaded === false && permHit?.path === "/perm-result?granted";
check("权限允许后立即生效、不刷新页面（Windows / Linux）/ allow applies at once (Windows / Linux)", isMac || immediate, `${JSON.stringify(perm).slice(0, 200)} hit=${permHit?.path ?? "none"}`, !isMac);

// ---- dedicated proxy (no relay: the WebView itself talks to the proxy)
const pb = Object.fromEntries((smoke?.proxyBots ?? []).map((b) => [b.name, b]));
const show = (b) => JSON.stringify({ mount: b?.mount?.mount ?? b?.mount ?? b?.error ?? null, loads: b?.loads, url: b?.viewUrl, createMs: b?.createMs }).slice(0, 260);
check("代理 Bot：打开成功 / proxied Bot mounted", pb["http-auth"]?.mount?.mount?.ok === true, show(pb["http-auth"]));
check("代理 Bot：页面经 HTTP 代理加载 / page loaded through the HTTP proxy", viaPage.some((h) => h.path === "/proxied"), JSON.stringify(viaPage.slice(0, 4)));
check("代理 Bot：带用户名密码通过代理认证 / proxy sign-in answered", httpProxyLog.some((e) => e.auth === "ok" && /crane-e2e-proxied/.test(e.target)), JSON.stringify(httpProxyLog.slice(0, 6)));
check("代理 Bot：错误密码不会加载页面 / wrong password never loads", !viaPage.some((h) => h.path === "/wrongpass"), JSON.stringify(httpProxyLog.filter((e) => /wrongpass/.test(e.target)).slice(0, 4)));
check("代理 Bot：代理不可用时不回落直连 / no direct fallback when the proxy is down", !canaryHits.some((p) => p.startsWith("/dead-direct")), JSON.stringify(canaryHits), !isMac);
check("代理 Bot：子资源不绕过代理 / subresources never bypass the proxy", !canaryHits.some((p) => p.startsWith("/leak-")), JSON.stringify(canaryHits), !isMac);
if (isWindows) {
  const m = pb["socks5-auth"]?.mount?.mount;
  check("代理 Bot：Windows 拒绝带认证的 SOCKS5 并说明 / Windows refuses SOCKS5 with a sign-in", m?.ok === false && m?.blocked === true && /SOCKS5/.test(m?.reason ?? ""), show(pb["socks5-auth"]));
  check("代理 Bot：被拒绝时 SOCKS5 代理未被连接 / refused SOCKS5 proxy never contacted", socksLog.length === 0 && !viaPage.some((h) => h.path === "/socks"), JSON.stringify(socksLog));
} else {
  check("代理 Bot：页面经 SOCKS5 代理（带认证）加载 / page loaded through SOCKS5 with a sign-in", viaPage.some((h) => h.path === "/socks") && socksLog.some((e) => e.auth === "ok"), JSON.stringify(socksLog.slice(0, 4)));
}
const appLog = (() => { try { return readFileSync(join(home1, "state", "desktop-app.log"), "utf8"); } catch { return ""; } })();
check("代理密码不出现在桌面日志 / proxy password never logged", appLog.length > 0 && !appLog.includes(PROXY_PASS), `${appLog.length} bytes`);
const corePid = core.pid;
check("退出后 Core 进程不残留 / Core gone after quit", corePid > 0 && (await goneWithin(corePid, 10_000)), `pid=${corePid}`);
const log1 = logTail(home1);
check("Core 正常关闭（未被强制结束）/ graceful Core stop", !/core killed after shutdown timeout/.test(log1), "", false);
if (results.some((r) => r.required && !r.ok)) console.log(`--- desktop-app.log (tail)\n${log1}\n--- app output (tail)\n${run.output().slice(-1500)}`);

// ---------------------------------------------------------------- 2. shell killed outright
const home2 = mkdtempSync(join(tmpdir(), "crane-tauri-e2e-kill-"));
const run2 = launch(home2, {});
let state = null;
const end = Date.now() + 120_000;
while (Date.now() < end) {
  state = readJson(join(home2, "state", "desktop.json"));
  if (state?.pid && state?.port && (await ping(state.port))) break;
  state = null;
  await sleep(500);
}
check("第二次启动 Core 就绪 / second launch reached Core", Boolean(state), state ? `core pid=${state.pid}` : logTail(home2));
if (state) {
  run2.child.kill("SIGKILL"); // TerminateProcess on Windows: no Exit event, no graceful shutdown
  await run2.exited;
  const gone = await goneWithin(state.pid, 15_000);
  check("壳被强杀后 Core 随之结束 / Core ends with a killed shell", gone, gone ? "ended" : "still running");
  if (!gone) { try { process.kill(state.pid, "SIGKILL"); } catch {} }
} else {
  run2.child.kill("SIGKILL");
}

// ---------------------------------------------------------------- 3. a leftover Core from a killed shell
const home3 = mkdtempSync(join(tmpdir(), "crane-tauri-e2e-orphan-"));
const fake = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)", "--", "serve", "--desktop"], { stdio: "ignore", detached: !isWindows });
fake.unref();
await sleep(500);
const deadShell = await new Promise((r) => { const p = spawn(process.execPath, ["-e", ""], { stdio: "ignore" }); p.on("exit", () => r(p.pid)); });
mkdirSync(join(home3, "state"), { recursive: true });
writeFileSync(join(home3, "state", "desktop.json"), JSON.stringify({ pid: fake.pid, port: 1, startedAt: Date.now() }));
writeFileSync(join(home3, "state", "desktop-shell.json"), JSON.stringify({ shellPid: deadShell, corePid: fake.pid }));
const run3 = launch(home3, {});
let state3 = null;
const end3 = Date.now() + 120_000;
while (Date.now() < end3) {
  state3 = readJson(join(home3, "state", "desktop.json"));
  if (state3?.pid && state3.pid !== fake.pid && state3?.port && (await ping(state3.port))) break;
  state3 = null;
  await sleep(500);
}
check("残留的 Core 被清理 / leftover Core stopped", !alive(fake.pid), `fake pid=${fake.pid} ${alive(fake.pid) ? "still running" : "gone"}`);
check("清理后正常启动 / started after the cleanup", Boolean(state3), state3 ? `core pid=${state3.pid}` : logTail(home3));
run3.child.kill("SIGKILL");
await run3.exited;
if (state3?.pid) await goneWithin(state3.pid, 15_000);
try { process.kill(fake.pid, "SIGKILL"); } catch {}

// ---------------------------------------------------------------- 4. phone access over HTTPS
// The window keeps plain loopback (the system WebView never sees Crane's self-signed certificate); phones get
// TLS on the phone port with the certificate from $CRANE_HOME/tls.
const home4 = mkdtempSync(join(tmpdir(), "crane-tauri-e2e-https-"));
const run4 = launch(home4, { CRANE_DESKTOP_SMOKE_TEST: "1", CRANE_DESKTOP_SMOKE_PHONE: "https" });
let state4 = null, tlsPing = null, plainOnTls = null, peer = null;
const end4 = Date.now() + 120_000;
while (Date.now() < end4 && !state4) {
  const s = readJson(join(home4, "state", "desktop.json"));
  if (s?.pid && s?.phonePort && s?.port && (await ping(s.port))) state4 = s;
  else await sleep(300);
}
if (state4) {
  const r = await httpsPing(state4.phonePort);
  tlsPing = r.ok; peer = r.fingerprint;
  plainOnTls = await ping(state4.phonePort);
}
const timeout4 = sleep(180_000).then(() => "timeout");
if ((await Promise.race([run4.exited, timeout4])) === "timeout") run4.child.kill("SIGKILL");
const smoke4 = readJson(join(home4, "state", "desktop-smoke.json"));
let certFp = null;
try { certFp = new X509Certificate(readFileSync(join(home4, "tls", "cert.pem"))).fingerprint256; } catch {}
check("HTTPS 手机连接：desktop.json 分出窗口端口与手机端口 / window and phone ports recorded", Boolean(state4 && state4.phoneTls === true && state4.phonePort !== state4.port), state4 ? `port=${state4.port} phonePort=${state4.phonePort}` : logTail(home4));
check("HTTPS 手机连接：主窗口经明文回环进入 Core 页面 / window on plain loopback", smoke4?.ok === true && /^http:\/\/127\.0\.0\.1:/.test(smoke4?.page?.origin ?? ""), JSON.stringify(smoke4?.page ?? smoke4 ?? null).slice(0, 200));
check("HTTPS 手机连接：手机端口是 TLS、证书即 Crane 自签证书 / phone port serves TLS with Crane's certificate", tlsPing === true && Boolean(certFp) && peer === certFp, `ping=${tlsPing} peer=${peer?.slice(0, 20)} cert=${certFp?.slice(0, 20)}`);
check("HTTPS 手机连接：手机端口不接受明文 / no plain HTTP on the phone port", plainOnTls === false, String(plainOnTls));
check("HTTPS 手机连接：壳记下的手机端口与 Core 一致 / shell knows the phone port", smoke4?.phone?.phonePort === state4?.phonePort && smoke4?.phone?.port === state4?.port, JSON.stringify(smoke4?.phone ?? null));
if (state4?.pid) await goneWithin(state4.pid, 15_000);

pageServer.close();
for (const srv of [canary, viaServer, httpProxy, socks]) srv.close();
for (const dir of [home1, home2, home3, home4]) { try { rmSync(dir, { recursive: true, force: true }); } catch {} }

const rows = results.map((r) => `| ${r.ok ? "✅" : r.required ? "❌" : "ℹ️"} | ${r.name} | ${r.detail.replace(/\|/g, "\\|").replace(/\n/g, " ")} |`);
const md = [`### Tauri e2e smoke (${process.platform})`, "", "| | check | detail |", "|---|---|---|", ...rows, ""].join("\n");
// The summary file may not be writable from a de-elevated process (Windows WebDriver step); the log has it too.
if (process.env.GITHUB_STEP_SUMMARY) { try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${md}\n`); } catch { console.log(md); } }
const failed = results.filter((r) => r.required && !r.ok);
console.log(failed.length ? `E2E_SMOKE_FAIL ${failed.length} check(s)` : "E2E_SMOKE_OK");
process.exit(failed.length ? 1 : 0);
