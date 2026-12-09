// 给性能门槛造一个真实的 CRANE_HOME：起一个 Core（serve，非桌面），经 API 跑真实回合（本地假模型），
// 然后正常停掉 Core。原生版与 Tauri 版各拷一份同样的 home 来测，数据完全相同。
//
//   node native/linux/bench/seed.mjs <home> <core entry: core-dist/cli.mjs | src/cli.ts> <model port>
//
// 产出：
//   会话「长会话 12500」：至少 BENCH_EVENTS（默认 12500）个持久事件，每 25 轮混一条 12k 或 19k 字、带代码块的长回复
//   会话「切换对照 B」：BENCH_B_TURNS 轮（默认 210，≈ ux1 的 420 行）
//   <home>/bench-seed.json：两个会话的 id、事件数、轮数、耗时
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [home, entry, modelPort] = process.argv.slice(2);
if (!home || !entry || !modelPort) { console.error("usage: seed.mjs <home> <core entry> <model port>"); process.exit(2); }
const TARGET = Number(process.env.BENCH_EVENTS ?? 12500);
const B_TURNS = Number(process.env.BENCH_B_TURNS ?? 210);
const SYNTHETIC_KEY = "sk-bench-synthetic-placeholder-0000";

mkdirSync(home, { recursive: true });
const userHome = join(home, "user-home");
mkdirSync(userHome, { recursive: true });
const args = entry.endsWith(".ts") ? ["--experimental-strip-types", "--no-warnings", entry] : ["--no-warnings", entry];
const child = spawn(process.execPath, [...args, "serve", "--port", "0"], {
  cwd: resolve(entry, "..", ".."),
  env: { ...process.env, CRANE_HOME: resolve(home), CRANE_USER_HOME: userHome, HOME: userHome },
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
child.stderr.on("data", (d) => { log += d; });
const base = await new Promise((ok, fail) => {
  const t = setTimeout(() => fail(new Error("Core 没在 30 s 内启动\n" + log)), 30_000);
  child.stdout.on("data", (d) => { log += d; const m = /running on (http:\/\/127\.0\.0\.1:\d+)\//.exec(log); if (m) { clearTimeout(t); ok(m[1]); } });
  child.once("exit", (c) => { clearTimeout(t); fail(new Error(`Core 退出 ${c}\n${log}`)); });
});
const { token } = await (await fetch(`${base}/api/local-session`, { method: "POST", headers: { origin: base } })).json();
const api = async (path, init = {}) => {
  const res = await fetch(base + path, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} → ${res.status} ${text.slice(0, 200)}`);
  try { return JSON.parse(text); } catch { return text; }
};
const lastText = {};
const send = async (sid, text) => {
  lastText[sid] = text;
  const res = await fetch(`${base}/api/roles/coder/sessions/${sid}/messages`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ text }) });
  if (!res.ok) throw new Error(`messages ${res.status} ${await res.text()}`);
  await res.text();
};
const countEvents = async (sid) => {
  let since = 0, n = 0;
  for (;;) {
    const p = await api(`/api/roles/coder/sessions/${sid}/events?stream=0&since=${since}&limit=200`);
    n += p.events.length;
    if (p.events.length) since = p.events[p.events.length - 1].id;
    if (!p.hasMore) return n;
  }
};

const t0 = performance.now();
await api("/api/pool", { method: "POST", body: JSON.stringify({ name: "Bench 假模型", purpose: "code", baseUrl: `http://127.0.0.1:${modelPort}/v1`, defaultModel: "bench-model", models: ["bench-model"], key: SYNTHETIC_KEY }) });
const b = (await api("/api/roles/coder/sessions", { method: "POST", body: JSON.stringify({ greet: false }) })).id;
for (let i = 0; i < B_TURNS; i++) await send(b, i === 0 ? "切换对照 B" : `B 第 ${i} 条`);
const a = (await api("/api/roles/coder/sessions", { method: "POST", body: JSON.stringify({ greet: false }) })).id;
let turns = 0, events = 0;
await send(a, "长会话 12500"); turns++;
// 先跑一批，按每轮实际事件数估出总轮数，再补齐、最后精确计数
for (;;) {
  const batch = turns < 50 ? 49 : Math.max(1, Math.ceil((TARGET - events) / Math.max(1, events / turns)));
  for (let i = 0; i < batch; i++) {
    const k = turns;
    await send(a, k % 25 === 0 ? `第 ${k} 条：E2E-LONG:${k % 50 === 0 ? 19000 : 12000}` : `第 ${k} 条消息`);
    turns++;
  }
  events = await countEvents(a);
  console.log(`seed: ${turns} 轮 → ${events} 个事件（${Math.round(performance.now() - t0)} ms）`);
  if (events >= TARGET) break;
}
const bEvents = await countEvents(b);
const threads = await api("/api/threads");
const titleOf = (id) => threads.find((t) => t.id === id)?.title ?? null;
const info = {
  a: { id: a, title: titleOf(a), turns, events, lastUserText: lastText[a] },
  b: { id: b, title: titleOf(b), turns: B_TURNS, events: bEvents, lastUserText: lastText[b] },
  seedMs: Math.round(performance.now() - t0),
};
if (!info.a.title || !info.b.title) throw new Error("seeded sessions have no title: " + JSON.stringify(threads.slice(0, 3)));
writeFileSync(join(home, "bench-seed.json"), JSON.stringify(info, null, 2));
console.log("SEED " + JSON.stringify(info));
child.kill("SIGTERM");
await new Promise((r) => { const t = setTimeout(() => { child.kill("SIGKILL"); r(); }, 10_000); child.once("exit", () => { clearTimeout(t); r(); }); });
