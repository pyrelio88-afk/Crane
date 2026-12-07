// BX-P 复现用的最小 stdio MCP 服务器（legacy 握手）。只读 stdin、写 stdout，不联网。
// 参数：
//   --grandchild <pidfile>  启动时再起一个 `sleep 300` 孙进程（不 detached，常见于 sh/npx/uvx 包装或服务自己的辅助进程），pid 写进文件
//   --hang-init             收到 initialize / server/discover 一律不回（挂起）
//   --nonl <MB>             initialize 前先往 stdout 写 N MB 不带换行的字节（日志误写 stdout / 二进制输出）
//   --stderr <MB>           启动后往 stderr 写 N MB
//   --pidfile <file>        把自己的 pid 写进文件
//   --ignore-eof            stdin 关闭后不退出（很多服务靠 SIGTERM 退出）
import { spawn } from "node:child_process";
import { writeFileSync, appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const opt = (n) => { const i = argv.indexOf(n); return i >= 0 ? (argv[i + 1] ?? true) : undefined; };
if (opt("--pidfile")) appendFileSync(opt("--pidfile"), `${process.pid}\n`);
if (opt("--grandchild")) {
  const g = spawn("sleep", ["300"], { stdio: "ignore" });
  writeFileSync(opt("--grandchild"), String(g.pid));
}
if (opt("--stderr")) { const chunk = "E".repeat(1 << 20) ; for (let i = 0; i < Number(opt("--stderr")); i++) process.stderr.write(chunk); }
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
let nonlDone = !opt("--nonl");
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.id === undefined) return;
  if (opt("--hang-init") && (m.method === "initialize" || m.method === "server/discover")) return;
  if (m.method === "server/discover") return send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } });
  if (m.method === "initialize") {
    if (!nonlDone) { nonlDone = true; const chunk = "x".repeat(1 << 20); for (let i = 0; i < Number(opt("--nonl")); i++) process.stdout.write(chunk); }
    return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "bxp" } } });
  }
  if (m.method === "tools/list") return send({ jsonrpc: "2.0", id: m.id, result: { tools: [{ name: "echo", description: "回显", inputSchema: { type: "object" } }] } });
  if (m.method === "tools/call") return send({ jsonrpc: "2.0", id: m.id, result: { content: [{ type: "text", text: "ok" }] } });
  send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "no" } });
});
rl.on("close", () => { if (!opt("--ignore-eof")) process.exit(0); });
if (opt("--ignore-eof")) setInterval(() => {}, 1 << 30);
