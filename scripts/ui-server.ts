import { mkdtempSync, writeFileSync, mkdirSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crane } from "../src/engine.ts";
import { startServer } from "../src/server.ts";
import { fakeModel, tempHome } from "../test/helpers.ts";

// CRANE_PREVIEW_TOOLS=3: the first three sends each stop at an approval (for screenshots of several waiting chats)
const toolTurns = Math.max(1, Number(process.env.CRANE_PREVIEW_TOOLS || 1));
const model = await fakeModel([
  ...Array.from({ length: toolTurns - 1 }, () => ({ reasoning: "正在验证本地会话与工具审批。", text: "这是本地测试模型的回复，不会消耗 API 额度。", tools: [{ name: "write_file", args: { path: "demo.txt", content: "Crane 本地工具验证成功。" } }] })),
  { reasoning: "正在验证本地会话与工具审批。", text: "这是本地测试模型的回复，不会消耗 API 额度。", tools: [{ name: "write_file", args: { path: "demo.txt", content: "Crane 本地工具验证成功。" } }] },
  { text: "文件已保存，验证完成。工作区里的 crane.png 也能直接预览。" },
]);
const definitions = [
  ["coder", "程序员", "programmer", "编写代码、排查问题，将想法变成作品。"],
  ["scholar", "学者", "scholar", "查阅文献、整理证据，让研究更进一步。"],
  ["designer", "设计师", "designer", "发现灵感、推敲细节，赋予想法形状。"],
  ["guard", "守卫", "guard", "只读检查、逐项确认，守护你的工作环境。"],
];
const { home, rolesDir } = tempHome(definitions.map(([id, name, art, description]) => ({
  id, name, description, avatar: `crane:${art}`, persona: `你是${name}，这是明确标注的本地验收环境。`,
  runtime: "agent", snapshots: { enabled: false }, permissions: { read: "allow", write: "ask", exec: "ask", net: "ask" },
  accounts: [{ id: "shared", use: "*" }],
})));
const crane = new Crane({ home, rolesDir });
// one picture in the programmer's workspace, so the Files tab and the image viewer have something to show
try { const ws = crane.agents.get("coder")?.role.workspace; if (ws) { mkdirSync(ws, { recursive: true }); copyFileSync(new URL("../ui/public/icon-512.png", import.meta.url), join(ws, "crane.png")); } } catch { /* preview nicety */ }
crane.changePool(vault => vault.add({ name: "本地演示模型（无外部调用）", baseUrl: model.url, defaultModel: "local-test-model", key: "local-test-not-a-real-key" }));
const { server, port, devices } = await startServer(crane, { port: Number(process.env.CRANE_PREVIEW_PORT || 7789), automations: false });
const { code } = devices.createPairing();
const info = { url: `http://127.0.0.1:${port}/#pair=${code}`, home, port, model: "LOCAL TEST MODEL — no external calls" };
const outputDir = mkdtempSync(join(tmpdir(), "crane-preview-"));
writeFileSync(join(outputDir, "connection.json"), JSON.stringify(info));
console.log(JSON.stringify({ ...info, connectionFile: join(outputDir, "connection.json") }));
const close = async () => { server.close(); await model.close(); await crane.close(); };
process.once("SIGINT", close);
process.once("SIGTERM", close);
