// 性能门槛的测试数据：在一个全新的 CRANE_HOME 里造两个长会话（各 12,500 个事件），号池接本地假模型（合成占位 Key）。
// 先用真实 Core 建号池渠道和会话（走 API，格式由 Core 自己定），关掉 Core 后再把事件写进会话日志
// （roles/coder/sessions/<id>.jsonl，src/session.ts 的格式：id 递增、turn 不减）。两个客户端（原生版、Tauri 版）各拿一份拷贝。
//
//   node seed.mjs --home <dir> --core <Core 目录：core-dist/cli.mjs 所在> --model <假模型 base URL> [--events 12500]
// 输出：<home>/bench-manifest.json（会话 id、标题、最后事件 id、事件数）。
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SYNTHETIC_KEY = "sk-bench-synthetic-placeholder-0000";

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
}

/** 确定性的伪随机数（同一种子每次生成同样的内容，两个客户端看到的数据完全一样）。 */
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}

const WORDS = ["连接层", "时间线", "号池", "流式输出", "虚拟化", "会话", "握手", "令牌", "Core", "渠道", "审批", "工具调用", "worktree", "diff", "测试", "构建", "内存", "冷启动", "滚动", "布局"];
const EN = ["the request", "a stream", "this session", "the native list", "each row", "the scheduler", "an event", "the cursor"];

function sentence(r) {
  const n = 6 + Math.floor(r() * 14);
  const parts = [];
  for (let i = 0; i < n; i++) parts.push(r() < 0.8 ? WORDS[Math.floor(r() * WORDS.length)] : EN[Math.floor(r() * EN.length)]);
  return parts.join(r() < 0.5 ? "" : " ") + (r() < 0.7 ? "。" : "，然后继续。");
}

function paragraph(r, sentences) {
  const out = [];
  for (let i = 0; i < sentences; i++) out.push(sentence(r));
  return out.join("");
}

function codeBlock(r, lines) {
  const out = ["```ts"];
  for (let i = 0; i < lines; i++) {
    const v = Math.floor(r() * 1000);
    out.push(r() < 0.3 ? `  // 第 ${i + 1} 行：检查 ${WORDS[v % WORDS.length]}` : `  const v${i} = await client.get("/api/roles/coder/sessions/${v}");`);
  }
  out.push("```");
  return out.join("\n");
}

/** 一条助手回复：段落、列表、标题、代码块混排；target 是大致字数。 */
function markdown(r, target) {
  const blocks = [];
  let size = 0;
  while (size < target) {
    const pick = r();
    let b;
    if (pick < 0.12) b = `## ${WORDS[Math.floor(r() * WORDS.length)]}小结`;
    else if (pick < 0.3) b = codeBlock(r, 3 + Math.floor(r() * 14));
    else if (pick < 0.42) b = Array.from({ length: 2 + Math.floor(r() * 4) }, () => `- ${sentence(r)}`).join("\n");
    else b = paragraph(r, 1 + Math.floor(r() * 5));
    blocks.push(b);
    size += b.length;
  }
  return blocks.join("\n\n");
}

/** 一个会话的事件（不含 session_start）：每轮 user → assistant(带一个工具调用) → tool_result → assistant → done。 */
export function sessionEvents({ seed, total, firstText, startId, startTs }) {
  const r = rng(seed);
  const events = [];
  let id = startId, turn = 0, ts = startTs;
  const push = (e) => { events.push({ ...e, id: ++id, ts: (ts += 1000), turn }); };
  while (events.length < total) {
    turn++;
    push({ type: "user", text: turn === 1 ? firstText : `第 ${turn} 轮：${sentence(r)}` });
    if (events.length >= total) break;
    const callId = `call_${seed}_${turn}`;
    push({ type: "assistant", text: `先看一下第 ${turn} 轮要改的文件。`, toolCalls: [{ id: callId, name: "bash", args: { command: `rg -n "turn${turn}" src` } }], model: "bench-model" });
    if (events.length >= total) break;
    push({ type: "tool_result", callId, name: "bash", output: Array.from({ length: 1 + Math.floor(r() * 6) }, (_, k) => `src/file${k}.ts:${10 + k}: const turn${turn} = ${k};`).join("\n"), ok: r() > 0.05 });
    if (events.length >= total) break;
    // 大多数回复几百字；每 97 轮一条约 12k 字、每 151 轮一条约 19k 字的长回复
    const target = turn % 151 === 0 ? 19000 : turn % 97 === 0 ? 12000 : 200 + Math.floor(r() * 900);
    push({ type: "assistant", text: markdown(r, target), model: "bench-model" });
    if (events.length >= total) break;
    push({ type: "done", text: "", status: "done" });
  }
  // 以 done 收尾（会话不在运行中），超出的部分不要；差的几个用前几轮的 account 事件补齐（真实 Core 每轮开头也会记一条），总数正好是 total
  while (events.length && events.at(-1).type !== "done") events.pop();
  const short = total - events.length;
  if (short > 0) {
    const out = [];
    let added = 0, prevTurn = 0;
    for (const e of events) {
      if (e.type === "user" && added < short && e.turn !== prevTurn) { out.push({ type: "account", accountId: "bench", model: "bench-model", turn: e.turn, ts: e.ts }); added++; }
      prevTurn = e.turn;
      out.push(e);
    }
    let next = startId;
    for (const e of out) e.id = ++next;
    return out;
  }
  return events;
}

async function main() {
  const home = arg("home");
  const coreDir = arg("core");
  const modelUrl = arg("model");
  const total = Number(arg("events", "12500"));
  if (!home || !coreDir || !modelUrl) throw new Error("usage: seed.mjs --home <dir> --core <dir> --model <url> [--events n]");
  const userHome = join(home, "user-home");
  mkdirSync(userHome, { recursive: true });
  const node = arg("node", process.execPath);
  const child = spawn(node, ["--no-warnings", join(coreDir, "core-dist", "cli.mjs"), "serve", "--port", "0"], {
    cwd: coreDir, env: { ...process.env, CRANE_HOME: home, CRANE_USER_HOME: userHome }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let log = "";
  child.stderr.on("data", (d) => { log += d; });
  const base = await new Promise((accept, reject) => {
    const t = setTimeout(() => reject(new Error(`Core did not start in 60 s\n${log}`)), 60_000);
    child.stdout.on("data", (d) => { log += d; const m = /running on (http:\/\/127\.0\.0\.1:\d+)\//.exec(log); if (m) { clearTimeout(t); accept(m[1]); } });
    child.once("exit", (c) => { clearTimeout(t); reject(new Error(`Core exited (${c})\n${log}`)); });
  });
  const session = await fetch(`${base}/api/local-session`, { method: "POST", headers: { origin: base } });
  if (!session.ok) throw new Error(`local-session ${session.status}`);
  const { token } = await session.json();
  const api = async (path, body) => {
    const res = await fetch(base + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, origin: base }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    if (!res.ok) throw new Error(`${path} → ${res.status} ${text.slice(0, 200)}`);
    return JSON.parse(text);
  };
  await api("/api/pool", { name: "Bench 假模型", purpose: "code", baseUrl: modelUrl, defaultModel: "bench-model", models: ["bench-model"], key: SYNTHETIC_KEY });
  // B 的事件 id 从 20001 起（id 只要求递增），两个会话的行 id 不重复，切换时按 id 认得出是哪个会话的行
  const specs = [{ title: "长会话 A（性能门槛）", seed: 11, idBase: 0 }, { title: "长会话 B（性能门槛）", seed: 23, idBase: 20000 }];
  const sessions = [];
  for (const s of specs) sessions.push({ ...s, id: (await api("/api/roles/coder/sessions", { greet: false })).id });
  await fetch(`${base}/api/shutdown`, { method: "POST", headers: { authorization: `Bearer ${token}`, origin: base, "content-type": "application/json" }, body: "{}" }).catch(() => {});
  await new Promise((r) => { if (child.exitCode !== null) return r(); const t = setTimeout(() => { child.kill(); r(); }, 8000); child.once("exit", () => { clearTimeout(t); r(); }); });

  const manifest = { events: total, sessions: [] };
  let ts = Date.now() - 86_400_000 * 3;
  for (const s of sessions) {
    const file = join(home, "roles", "coder", "sessions", `${s.id}.jsonl`);
    const existing = (() => { try { return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } })();
    const head = existing.length ? existing : [{ type: "session_start", v: 2, roleId: "coder", skipGreeting: true, id: 1, ts, turn: 0 }];
    const startId = Math.max(head.at(-1).id, s.idBase);
    const events = sessionEvents({ seed: s.seed, total: total - head.length, firstText: s.title, startId, startTs: ts });
    ts += 86_400_000;
    writeFileSync(file, head.map((e) => JSON.stringify(e)).join("\n") + "\n");
    // 分块追加，免得一次拼出几十 MB 的字符串
    for (let i = 0; i < events.length; i += 1000) appendFileSync(file, events.slice(i, i + 1000).map((e) => JSON.stringify(e)).join("\n") + "\n");
    const chars = events.reduce((n, e) => n + (e.text?.length ?? 0) + (e.output?.length ?? 0), 0);
    const lastAssistant = events.findLast((e) => e.type === "assistant");
    const firstUser = events.find((e) => e.type === "user");
    manifest.sessions.push({ id: s.id, roleId: "coder", title: s.title, lastEventId: events.at(-1).id, lastRowEventId: lastAssistant.id, firstRowEventId: firstUser.id, eventCount: head.length + events.length, textChars: chars });
  }
  writeFileSync(join(home, "bench-manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify(manifest));
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/").split("/").pop())) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
