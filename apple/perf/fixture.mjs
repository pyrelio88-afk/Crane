// 对话区性能门槛的共用夹具：在临时 CRANE_HOME 里启动 Core + 本地假模型，造两个各 12 500 事件的长会话，
// 然后开一个本机控制口，原生 App（macOS / iOS 模拟器）和网页版跑同一套场景、把指标交回这里。
// 不出网；Key 一律是合成占位值。
//
//   node apple/perf/fixture.mjs --out <dir>      # 前台运行，就绪后写 <dir>/fixture.json，收到 SIGTERM 退出
//
// 控制口（只监听 127.0.0.1）：
//   GET  /info            → { base, token, sessions:[{role,id,title,events,lastMarker}], streamPrompt }
//   POST /metric?client=  → 追加一条指标 JSON 到 <dir>/metrics-<client>.jsonl
//   POST /log?client=     → 追加一行文本到 <dir>/log-<client>.txt
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeModel } from "../../e2e/fake-model.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const SYNTHETIC_KEY = "sk-e2e-synthetic-placeholder-0000";
export const EVENTS_PER_SESSION = Number(process.env.CRANE_PERF_EVENTS ?? 12_500);
export const STREAM_SEGMENTS = Number(process.env.CRANE_PERF_SEGMENTS ?? 600);

const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = resolve(arg("--out", join(ROOT, "apple", "perf", ".out")));
mkdirSync(OUT, { recursive: true });

function coreCommand() {
  const bundled = join(ROOT, "core-dist", "cli.mjs");
  if (existsSync(bundled)) return [bundled];
  return ["--experimental-strip-types", "--no-warnings", join(ROOT, "src", "cli.ts")];
}

async function startCore(home, userHome) {
  const t0 = performance.now();
  const child = spawn(process.execPath, [...coreCommand(), "serve", "--port", "0"], {
    cwd: home, env: { ...process.env, CRANE_HOME: home, CRANE_USER_HOME: userHome, HOME: userHome, USERPROFILE: userHome },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stderr.on("data", (d) => { log += d; });
  const base = await new Promise((ok, fail) => {
    const timer = setTimeout(() => fail(new Error(`Core 60 秒内没有启动：\n${log}`)), 60_000);
    child.stdout.on("data", (d) => {
      log += d;
      const m = /running on (http:\/\/127\.0\.0\.1:\d+)\//.exec(log);
      if (m) { clearTimeout(timer); ok(m[1]); }
    });
    child.once("exit", (c) => { clearTimeout(timer); fail(new Error(`Core 退出（${c}）：\n${log}`)); });
  });
  const r = await fetch(`${base}/api/local-session`, { method: "POST", headers: { origin: base } });
  if (!r.ok) throw new Error(`local-session ${r.status}`);
  const { token } = await r.json();
  const api = async (path, init = {}) => {
    const res = await fetch(base + path, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}` } });
    const text = await res.text();
    if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} → ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  const stop = () => new Promise((done) => {
    if (child.exitCode !== null) return done();
    child.once("exit", () => done());
    child.kill("SIGTERM");
    setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } }, 5000);
  });
  return { base, token, api, pid: child.pid, child, stop, listenMs: performance.now() - t0 };
}

async function sendTurn(core, role, sid, text) {
  const res = await fetch(`${core.base}/api/roles/${role}/sessions/${sid}/messages`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${core.token}` }, body: JSON.stringify({ text }),
  });
  if (!res.ok) throw new Error(`messages ${res.status} ${await res.text()}`);
  await res.text();
}

// ---- synthetic history -------------------------------------------------------------------------------------------

const PARA = "Crane 的原生客户端只通过本机 HTTP 和 SSE 连接 Core。这一段是合成的对话正文，用来撑起长会话的排版与内存，"
  + "里面混有中文、English words、数字 12345 和 `inline code`，以便覆盖常见的字形组合。";
const CODE = [
  "```swift",
  "func layoutLiveRow(_ storage: NSTextStorage, appending delta: String) {",
  "    let start = storage.length",
  "    storage.beginEditing()",
  "    storage.append(NSAttributedString(string: delta, attributes: bodyAttributes))",
  "    storage.endEditing()",
  "    invalidate(range: NSRange(location: start, length: (delta as NSString).length))",
  "}",
  "```",
].join("\n");

function longText(chars, seed) {
  const parts = [`## 合成长消息 ${seed}`, ""];
  let n = 0, k = 0;
  while (n < chars) {
    const block = k % 4 === 3 ? CODE : `${k % 5 === 0 ? "- " : ""}${PARA}（第 ${k + 1} 段）`;
    parts.push(block, "");
    n += block.length + 1;
    k++;
  }
  return parts.join("\n").slice(0, chars);
}

function assistantText(turn) {
  if (turn % 97 === 13) return longText(19_000, turn);   // occasional 19k-char answer
  if (turn % 61 === 7) return longText(12_000, turn);    // and 12k-char ones
  if (turn % 5 === 0) return `第 ${turn} 轮：先看实现。\n\n${CODE}\n\n改完后只重排最后一行。`;
  if (turn % 3 === 0) return `第 ${turn} 轮回复。\n\n1. 读取会话\n2. 只追加\n3. 合帧刷新\n\n${PARA}`;
  return `第 ${turn} 轮回复：${PARA}`;
}

/** Appends synthetic turns to a session log (Core stopped) until it has exactly `total` events. */
function extendLog(file, total, marker) {
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  let id = lines.at(-1).id;
  let turn = lines.at(-1).turn;
  let ts = Date.now() - 86_400_000;
  const out = [];
  const push = (e) => { id++; ts += 37; out.push(JSON.stringify({ ...e, id, ts, turn })); };
  while (lines.length + out.length < total) {
    turn++;
    const left = total - lines.length - out.length;
    const withTool = turn % 2 === 0 && left >= 6;
    if (left < 4) { // pad with notices Core ignores in rendering (accounts) — keeps the count exact
      push({ type: "account", accountId: "shared.p.synthetic", model: "e2e-model" });
      continue;
    }
    push({ type: "user", text: turn % 89 === 5 ? longText(12_000, -turn) : `第 ${turn} 条消息：请继续。` });
    push({ type: "account", accountId: "shared.p.synthetic", model: "e2e-model" });
    if (withTool) {
      const callId = `call_syn_${turn}`;
      push({ type: "tool_call", call: { id: callId, name: "read_file", args: { path: `src/module-${turn % 40}.ts` } }, risk: "read" });
      push({ type: "tool_result", callId, name: "read_file", output: `export const value${turn} = ${turn};\n`.repeat(8), ok: true });
    }
    const text = assistantText(turn);
    push({ type: "assistant", text, model: "e2e-model", accountLabel: "Key 1", providerLabel: "假模型", stop: "end" });
    push({ type: "done", text, status: "done" });
  }
  // The last answer carries a marker, so a client can tell which long session is on screen.
  for (let i = out.length - 1; i >= 0; i--) {
    const e = JSON.parse(out[i]);
    if (e.type !== "assistant" && e.type !== "done") continue;
    e.text += `\n\n${marker}`;
    out[i] = JSON.stringify(e);
    if (e.type === "assistant") break;
  }
  appendFileSync(file, out.map((l) => l + "\n").join(""));
  return lines.length + out.length;
}

// ---- main --------------------------------------------------------------------------------------------------------

const t0 = performance.now();
const model = await startFakeModel();
const home = mkdtempSync(join(tmpdir(), "crane-perf-home-"));
const userHome = join(home, "user-home");
mkdirSync(userHome, { recursive: true });
let core = await startCore(home, userHome);
await core.api("/api/pool", { method: "POST", body: JSON.stringify({ name: "性能门槛假模型", purpose: "code", baseUrl: model.url, defaultModel: "e2e-model", models: ["e2e-model"], key: SYNTHETIC_KEY }) });
const titles = ["长会话 A（门槛）", "长会话 B（门槛）"];
const sessions = [];
for (const title of titles) {
  const { id } = await core.api("/api/roles/coder/sessions", { method: "POST", body: JSON.stringify({ greet: false }) });
  await sendTurn(core, "coder", id, title);
  sessions.push({ role: "coder", id, title });
}
await core.stop();

const sessDir = join(home, "roles", "coder", "sessions");
for (const s of sessions) {
  const file = readdirSync(sessDir).find((f) => f.endsWith(".jsonl") && f.includes(s.id));
  if (!file) throw new Error(`找不到会话日志 ${s.id}`);
  s.lastMarker = `${s.title}·末行`;
  s.events = extendLog(join(sessDir, file), EVENTS_PER_SESSION, s.lastMarker);
}
core = await startCore(home, userHome);
for (const s of sessions) {
  // read it back once through Core: the count is what clients will see
  let since = 0, n = 0, epoch;
  for (;;) {
    const page = await core.api(`/api/roles/coder/sessions/${s.id}/events?stream=0&since=${since}&limit=200${epoch ? `&epoch=${epoch}` : ""}`);
    epoch = page.epoch;
    n += page.events.length;
    if (page.events.length) since = page.events.at(-1).id;
    if (!page.hasMore) break;
  }
  if (n !== s.events) throw new Error(`会话 ${s.title} Core 读回 ${n} 条事件，期望 ${s.events}`);
}
const info = {
  base: core.base, token: core.token, corePid: core.pid,
  sessions,
  streamPrompt: `E2E-SLOW:${STREAM_SEGMENTS}`, streamSegments: STREAM_SEGMENTS,
  eventsPerSession: EVENTS_PER_SESSION, seedMs: Math.round(performance.now() - t0),
};

const control = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  let body = "";
  for await (const c of req) body += c;
  const client = (url.searchParams.get("client") ?? "unknown").replace(/[^a-z0-9_-]/gi, "");
  if (req.method === "GET" && url.pathname === "/info") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify(info));
  }
  if (req.method === "POST" && url.pathname === "/metric") {
    appendFileSync(join(OUT, `metrics-${client}.jsonl`), body.trim().replace(/\n/g, " ") + "\n");
    console.log(`[metric ${client}] ${body.trim().slice(0, 400)}`);
  } else if (req.method === "POST" && url.pathname === "/log") {
    appendFileSync(join(OUT, `log-${client}.txt`), body.trimEnd() + "\n");
  } else { res.writeHead(404); return res.end(); }
  res.writeHead(204); res.end();
});
await new Promise((r) => control.listen(Number(process.env.CRANE_PERF_PORT ?? 0), "127.0.0.1", r));
info.control = `http://127.0.0.1:${control.address().port}`;
writeFileSync(join(OUT, "fixture.json"), JSON.stringify(info, null, 2));
console.log(`CRANE-PERF-READY ${info.control} seed=${info.seedMs}ms events=${sessions.map((s) => s.events).join(",")}`);

const quit = async () => { control.close(); await core.stop(); await model.close(); process.exit(0); };
process.on("SIGTERM", quit);
process.on("SIGINT", quit);
