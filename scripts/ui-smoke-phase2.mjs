// Optional Phase 2 UI smoke test (not part of `npm test`; Crane itself has zero dependencies).
//   npm i --no-save jsdom && node --experimental-strip-types --no-warnings scripts/ui-smoke-phase2.mjs
// Plan mode from the mode switcher → plan approval card → todo panel → checkpoint diff + rewind →
// capabilities sheet → /mode slash command, against the real server and a fake streaming model.
import { JSDOM } from "jsdom";
const CR = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const { Crane } = await import(CR + "/src/engine.ts");
const { startServer } = await import(CR + "/src/server.ts");
const { fakeModel, tempHome } = await import(CR + "/test/helpers.ts");
process.env.UI_KEY = "sk-ui";
const model = await fakeModel([
  { tools: [{ name: "todo", args: { items: [{ text: "读代码", status: "in_progress" }, { text: "改文件" }] } }, { name: "write_file", args: { path: "a.txt", content: "early" } }] },
  { tools: [{ name: "exit_plan", args: { plan: "1. 写 a.txt\n2. 验证" } }] },
  { tools: [{ name: "write_file", args: { path: "a.txt", content: "planned" } }, { name: "todo", args: { update: [{ id: "1", status: "done" }, { id: "2", status: "done" }] } }] },
  { text: "完成。" },
]);
const { home, rolesDir } = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "agent", permissions: { write: "allow", exec: "ask" },
  accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "UI_KEY" }] }]);
const crane = new Crane({ home, rolesDir });
const { server, port, devices } = await startServer(crane, { port: 0 });
const { code } = devices.createPairing();
const base = `http://127.0.0.1:${port}`;
const html = await (await fetch(base + "/")).text();
const dom = new JSDOM(html, { url: `${base}/#pair=${code}`, runScripts: "dangerously", resources: "usable", pretendToBeVisual: true,
  beforeParse(w) { w.fetch = (u, o) => fetch(new URL(u, base), o); w.TextDecoder = TextDecoder; w.confirm = () => true; w.alert = () => {}; } });
const w = dom.window, d = w.document;
const wait = async (fn, ms = 6000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout: " + fn); await new Promise((r) => setTimeout(r, 20)); } };
await wait(() => d.querySelector(".role") && w.CraneLogic);
console.log("mode buttons:", [...d.querySelectorAll("#modes button")].map((b) => b.textContent + (b.classList.contains("on") ? "*" : "")).join(" "));
[...d.querySelectorAll("#modes button")].find((b) => b.textContent === "Plan").click();
console.log("after click (no session yet):", d.querySelector("#modes .on").textContent);
d.getElementById("input").value = "写 a.txt"; d.getElementById("send").click();
await wait(() => d.querySelector(".approve.plan button.yes"));
console.log("plan card:", d.querySelector(".approve.plan pre").textContent.replace(/\n/g, " / "));
console.log("todo panel:", d.getElementById("todo").style.display, d.querySelector("#todo .prog").textContent, d.querySelector("#todo .cur").textContent);
console.log("denied write while planning:", [...d.querySelectorAll(".tool pre")].some((p) => /plan mode/.test(p.textContent)));
console.log("mode while planning:", d.querySelector("#modes .on").textContent);
d.querySelector(".approve.plan textarea").value = "注意编码";
d.querySelector(".approve.plan button.yes").click();
await wait(() => [...d.querySelectorAll(".msg.assistant")].some((m) => m.textContent.includes("完成")));
await wait(() => d.getElementById("send").textContent === "↑");
console.log("plan result:", d.querySelector(".approve.plan .result").textContent);
console.log("mode after approval:", d.querySelector("#modes .on").textContent);
console.log("todo progress:", d.querySelector("#todo .prog").textContent);
console.log("checkpoint rows:", [...d.querySelectorAll(".cp span")].map((s) => s.textContent));
// checkpoint modal + diff + rewind
d.getElementById("cpBtn").click();
await wait(() => d.getElementById("modal").style.display === "grid" && d.querySelector("#sheet .dev"));
console.log("checkpoint list:", [...d.querySelectorAll("#sheet .dev span")].map((s) => s.firstChild.textContent));
[...d.querySelectorAll("#sheet .dev")].at(-1).querySelector("button").click();
await wait(() => d.querySelector("#sheet .diff"));
console.log("diff lines:", [...d.querySelectorAll("#sheet .diff div")].map((x) => x.className + ":" + x.textContent).filter((x) => /^(add|del)/.test(x)));
[...d.querySelectorAll("#sheet button")].find((b) => b.textContent === "回滚到此检查点").click();
await wait(() => d.querySelector("#sheet h3").textContent === "已回滚");
const { readFileSync, existsSync } = await import("node:fs");
console.log("a.txt exists after rewind:", existsSync(crane.agent("coder").role.workspace + "/a.txt"));
await wait(() => [...d.querySelectorAll(".note")].some((n) => /已回滚到/.test(n.textContent)));
console.log("rewind note rendered");
// capabilities
d.getElementById("capBtn").click();
await wait(() => d.querySelector("#sheet h3").textContent.includes("能力"));
console.log("caps:", [...d.querySelectorAll("#sheet h4")].map((h) => h.textContent).join(" | "));
// slash /mode ask
d.getElementById("input").value = "/mode ask"; d.getElementById("send").click();
await wait(() => d.querySelector("#modes .on").textContent === "Ask");
console.log("slash mode ok; server mode:", crane.mode("coder", crane.sessions("coder")[0].id));
server.close(); await model.close(); w.close(); process.exit(0);
