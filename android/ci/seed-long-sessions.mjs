// CI 用：给 CI Core 的 coder 角色灌两个长会话（各 12,500 个持久事件），用于对话区性能门槛实测。
// 直接写会话 jsonl（Core 按目录列会话、首次访问才加载），再经 API 改标题并核对事件数。不调用任何模型。
// 内容：2,499 轮「用户 → 工具调用 → 工具结果 → 回复 → done」，混有 12k / 19k 字的长回复和大量代码块；
// 末尾一条压缩记录（让后续真实对话的模型上下文从最后几轮开始）、一轮收尾，最后一条回复带标记文本，便于黑盒驱动判断「已显示最新」。
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const STATE = resolve(process.env.CRANE_CI_STATE ?? join(ROOT, "android", "build", "ci-core.json"));
const { base, token, home } = JSON.parse(readFileSync(STATE, "utf8"));
const TOTAL = 12_500;
const api = async (path, init = {}) => {
  const res = await fetch(base + path, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`${init.method ?? "GET"} ${path} → ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
};

await api("/api/roles"); // 确保角色已加载、目录已建
const dir = join(home, "roles", "coder", "sessions");
mkdirSync(dir, { recursive: true });

// 老版客户端一次拉全量、响应上限 3,000,000 字节：单个会话的全量 JSON 控制在约 2 MB，让老版也能打开（才有可比的基线）
const para = (k, tag) => `第 ${k} 轮（${tag}）回复：已修改边界条件并补上单元测试。`;
const code = (k) => "```ts\n" + Array.from({ length: 16 }, (_, i) => `export const f${k}_${i} = (x: number) => x * ${i} + ${k};`).join("\n") + "\n```";
const longText = (chars, tag) => { let s = ""; let i = 0; while (s.length < chars) { s += `【长回复 ${tag} 第 ${++i} 段】` + "这是很长的一段说明文字，用来覆盖超长消息的排版与滚动。".repeat(6) + "\n\n"; if (i % 5 === 0) s += code(i) + "\n\n"; } return s.slice(0, chars); };

function build(tag) {
  const out = [];
  let id = 0, turn = 0;
  const t0 = Date.now() - TOTAL * 1000;
  const push = (e) => { id++; if (e.type === "user") turn++; out.push(JSON.stringify({ ...e, id, ts: t0 + id * 1000, turn })); };
  push({ type: "session_start", v: 2, roleId: "coder" });
  const TURNS = (TOTAL - 1 - 4) / 5; // 2,499
  for (let k = 1; k <= TURNS; k++) {
    push({ type: "user", text: k === 1 ? `长对话起点${tag}` : `第 ${k} 条（${tag}）：继续。` });
    push({ type: "tool_call", call: { id: `c${k}`, name: "bash", args: { cmd: `ls src/m${k}` } }, risk: "low" });
    push({ type: "tool_result", callId: `c${k}`, name: "bash", output: `f${k}.ts f${k}.test.ts`, ok: true });
    let text = para(k, tag);
    if (k % 50 === 0) text += "\n\n" + code(k);
    if (k === 1000) text = longText(12_000, `${tag}-12k`);
    if (k === 2000) text = longText(19_000, `${tag}-19k`);
    push({ type: "assistant", text, model: "e2e-model" });
    push({ type: "done", text: "", status: "ok" });
  }
  const keepFrom = id + 2;
  push({ type: "compaction", summary: `（合成摘要）会话 ${tag} 之前的 ${TURNS} 轮都是常规编程任务。`, keepFrom, coveredUpTo: id, tokensBefore: 900000, tokensAfter: 2000, window: 128000, by: "auto" });
  push({ type: "user", text: `收尾（${tag}）` });
  push({ type: "assistant", text: `长会话${tag}末条标记：全部 ${TOTAL} 个事件已就位。`, model: "e2e-model" });
  push({ type: "done", text: "", status: "ok" });
  if (id !== TOTAL) throw new Error(`event count ${id}`);
  return out.join("\n") + "\n";
}

const t = Date.now();
// A/B 给老版跑、C/D 给新版跑（流式实测会往会话里追加一轮，两边各用各的，互不影响）
const SESSIONS = [["long-a", "A"], ["long-b", "B"], ["long-c", "C"], ["long-d", "D"]];
const sizes = {};
for (const [sid, tag] of SESSIONS) {
  const title = `长会话 ${tag}`;
  const p = join(dir, `${sid}.jsonl`);
  if (!existsSync(p)) writeFileSync(p, build(tag));
  await api(`/api/roles/coder/sessions/${sid}`, { method: "PATCH", body: JSON.stringify({ title }) });
  const all = await api(`/api/roles/coder/sessions/${sid}/events?since=0&stream=0`);
  if (all.events.length !== TOTAL) throw new Error(`${sid}: ${all.events.length} events`);
  const bytes = Buffer.byteLength(JSON.stringify(all));
  sizes[sid] = bytes;
  console.log(`${sid}: ${all.events.length} events, ${(bytes / 1024 / 1024).toFixed(2)} MB JSON`);
}
mkdirSync(join(ROOT, "android", "build", "metrics"), { recursive: true });
writeFileSync(join(ROOT, "android", "build", "metrics", "seed.json"), JSON.stringify({ sessions: SESSIONS.map(([s]) => s), eventsEach: TOTAL, fullJsonBytes: sizes, seedMs: Date.now() - t }, null, 2));
