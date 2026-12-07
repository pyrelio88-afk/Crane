// Offline, additive fixtures only. Never executes a model, shell snippet, or network request.
// CLI deliberately accepts only the two isolated Crane review homes.
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { BotRegistry } from "../src/bots.ts";

const fixture = "crane-r13-glass-demo-v1";
const sessionId = "demo-r13-glass-scroll";
const botId = "demo-r13-glass-bot";
const roomId = "demo-r13-glass-room";
const labels = { code: "【演示】滚动材质 · Code（36 条样例）", bot: "【演示】滚动材质 Bot", room: "【演示】玻璃材质讨论室" };
const samples = Array.from({ length: 18 }, (_, i) => {
  const n = i + 1;
  const code = i % 3 === 0
    ? '```typescript\ntype Surface = "content" | "controls";\nconst contrast = { foreground: "#202126", background: "#fafbfd" };\nexport function describe(surface: Surface): string {\n  return surface === "controls" ? "sample backdrop" : "solid content";\n}\n```'
    : i % 3 === 1
      ? '```css\n.demo-control {\n  color: #202126;\n  background: rgb(250 251 253 / 0.91);\n  border: 1px solid rgb(0 0 0 / 0.12);\n  backdrop-filter: blur(12px);\n}\n```'
      : '```json\n{\n  "fixture": "offline-demo",\n  "sample": true,\n  "networkRequests": 0,\n  "status": "not-a-benchmark"\n}\n```';
  return [
    { type: "user", text: i === 0 ? labels.code : `【演示 ${n}/18】检查第 ${n} 组文字、代码与层级。仅本地样例，无真实任务。` },
    { type: "assistant", text: `## 演示片段 ${n} · 真实滚动底图\n\n这是一段明确标注的离线样例，不是模型回答，也没有执行代码。请缓慢滚动，让本段标题、彩色语法和短段落经过顶部工具栏后方。\n\n### 阅读层与控制层\n\n正文保持清晰；工具栏只处理位于它下方的实际内容。这不是原生折射效果，也不代表视觉或性能已经通过验收。\n\n${code}\n\n- **检查对比度**：标题、图标和辅助文字能否持续读清。\n- **检查层次**：不要把代码块或每条消息做成玻璃。\n- **检查降级**：软件 GPU / 减少透明度应显示实底。\n\n第 ${n} 段结束。继续向上或向下滚动，并对比浅色与深色；不要点击发送、运行代码或连接外部账号。` },
  ];
}).flat();

function writeNew(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  if (existsSync(path)) return false;
  writeFileSync(path, value, { flag: "wx", mode: 0o600 });
  return true;
}
function backup(path) {
  if (!existsSync(path)) return;
  const dest = join(dirname(path), "demo-seed-backups", `${Date.now()}-${randomUUID()}-${path.split("/").at(-1)}`);
  mkdirSync(dirname(dest), { recursive: true }); copyFileSync(path, dest);
}
export function seedGlassDemo(home) {
  home = resolve(home);
  // Refuse unknown or real-user homes before making any writes.
  if (!["/workspace/crane-review/live-home", "/workspace/crane-review/live/electron-home"].includes(home)) throw new Error("Only isolated review demo homes are allowed");
  const projects = JSON.parse(readFileSync(join(home, "projects.json"), "utf8"));
  const project = projects.projects?.find((p) => p.name === "demo-repo");
  if (!project || !existsSync(join(home, "roles", "coder")) || !existsSync(join(home, "roles", "writer"))) throw new Error("Expected demo-repo/coder/writer fixture environment");
  const threadKey = `coder/${sessionId}`;
  const sessionPath = join(home, "roles", "coder", "sessions", `${sessionId}.jsonl`);
  const roomMetaPath = join(home, "rooms", `${roomId}.json`);
  const botRegistry = new BotRegistry(home, { userHome: "/workspace/crane-review/live-userhome" });
  const existing = botRegistry.get(botId);
  if (existing && existing.externalId !== fixture) throw new Error("Bot id collision; refusing overwrite");
  for (const path of [sessionPath, roomMetaPath]) {
    if (existsSync(path) && !readFileSync(path, "utf8").includes(fixture)) throw new Error(`Non-fixture collision: ${path}`);
  }
  const ts = Date.now() - 90 * 60_000;
  let eventId = 0;
  const events = [{ id: ++eventId, type: "session_start", roleId: "coder", v: 2, ts, turn: 0, demoFixture: fixture }];
  for (let i = 0; i < samples.length; i++) {
    events.push({ ...samples[i], id: ++eventId, ts: ts + (i + 1) * 60_000, turn: Math.floor(i / 2) + 1 });
    if (samples[i].type === "assistant") events.push({ id: ++eventId, type: "done", status: "done", ts: ts + (i + 1) * 60_000 + 1, turn: Math.floor(i / 2) + 1 });
  }
  writeNew(sessionPath, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  const worktreesPath = join(home, "worktrees.json");
  const worktrees = JSON.parse(readFileSync(worktreesPath, "utf8"));
  if (!worktrees.bindings[threadKey]) {
    const template = Object.values(worktrees.bindings).find((b) => b.projectId === project.id && b.mode === "local");
    if (!template) throw new Error("Expected local demo-repo binding");
    backup(worktreesPath);
    worktrees.bindings[threadKey] = { ...template, threadKey, createdAt: Date.now() };
    writeFileSync(worktreesPath, JSON.stringify(worktrees, null, 2) + "\n");
  }
  if (!existing) {
    backup(join(home, "bots.json"));
    // No URL, provider, credentials, Hermes preset or role connection. Stored history only.
    botRegistry.create({ id: botId, kind: "platform", transport: "native", name: labels.bot,
      description: "离线演示数据：36 条预写样例；不要发送或连接账号。", group: "演示 · 本地样例", pinned: true, externalId: fixture });
  }
  const messages = samples.map((s, i) => ({ ...s, id: `demo-${i + 1}`, ts: ts + (i + 1) * 60_000 }));
  writeNew(join(home, "bot-sessions", `${botId}.json`), JSON.stringify({ version: 1, botId, demoFixture: fixture, messages }, null, 2) + "\n");
  writeNew(roomMetaPath, JSON.stringify({ id: roomId, title: labels.room, members: ["coder", "writer"], sessions: {}, created: ts,
    mode: "manual", externalId: fixture, demoFixture: fixture }, null, 2) + "\n");
  writeNew(join(home, "rooms", `${roomId}.jsonl`), samples.map((s, i) => JSON.stringify({
    id: i + 1, ts: ts + (i + 1) * 60_000, from: s.type === "user" ? "user" : i % 4 === 1 ? "coder" : "writer",
    text: s.type === "user" && i === 0 ? "【演示】玻璃材质讨论室 · 本地预写记录，无实际讨论任务。" : s.text,
    status: "done", externalId: `${fixture}-${i + 1}`,
  })).join("\n") + "\n");
  writeNew(join(home, "demo-environment.json"), JSON.stringify({ demo: true, fixture, createdAt: Date.now() }) + "\n");
  const manifest = { fixture, home, threadKey, botId, roomId, labels, codeMessages: samples.length, botMessages: messages.length, roomEntries: samples.length,
    note: "New owned fixture files only; reruns never replace histories. Relaunch Core/app to reload cached registry/bindings. No external requests." };
  writeNew(join(home, "r13-glass-demo-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(seedGlassDemo(process.argv[2] || ""), null, 2));
}
