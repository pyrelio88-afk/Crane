// Optional UI smoke test (not part of `npm test`; Crane itself has zero dependencies).
//   npm i --no-save jsdom && node --experimental-strip-types --no-warnings scripts/ui-smoke.mjs
// Web UI 冒烟测试： run the real server with a fake streaming model, load web/index.html in jsdom,
// pair via #pair=, send a message, approve "always", and check the rendered DOM.
import { JSDOM } from "jsdom";
const CR = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const { Crane } = await import(CR + "/src/engine.ts");
const { startServer } = await import(CR + "/src/server.ts");
const { fakeModel, tempHome } = await import(CR + "/test/helpers.ts");
process.env.UI_KEY = "sk-ui";
const model = await fakeModel([
  { reasoning: "先想想", text: "我来跑个命令看看。", tools: [{ name: "bash", args: { command: "echo ui-ok" } }] },
  { text: "命令输出了 ui-ok，完成。", chunk: 2 },
]);
const { home, rolesDir } = tempHome([{ id: "coder", name: "码匠", persona: "p", runtime: "agent", permissions: { exec: "ask" },
  accounts: [{ id: "a", provider: "openai", baseUrl: model.url, model: "m", apiKeyEnv: "UI_KEY" }] }]);
const crane = new Crane({ home, rolesDir });
const { server, port, devices } = await startServer(crane, { port: 0 });
const { code } = devices.createPairing();
const base = `http://127.0.0.1:${port}`;
const html = await (await fetch(base + "/")).text();
const dom = new JSDOM(html, { url: `${base}/#pair=${code}`, runScripts: "dangerously", resources: "usable", pretendToBeVisual: true,
  beforeParse(w) {
    w.fetch = (u, o) => fetch(new URL(u, base), o);
    w.TextDecoder = TextDecoder; w.confirm = () => true;
  } });
const w = dom.window, d = w.document;
const wait = async (fn, ms = 4000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error("timeout: " + fn); await new Promise((r) => setTimeout(r, 20)); } };
await wait(() => d.querySelector(".role"));
console.log("paired, token stored:", (w.localStorage.crane_token || "").startsWith("crd_"));
d.getElementById("input").value = "跑一下";
d.getElementById("send").click();
await wait(() => d.querySelector(".approve button.yes"));
console.log("approval card buttons:", [...d.querySelectorAll(".approve .row button")].map((b) => b.textContent).join(" | "));
console.log("pattern input:", d.querySelector(".approve input").value);
console.log("send button while running:", d.getElementById("send").textContent);
[...d.querySelectorAll(".approve .row button")].find((b) => b.textContent === "始终允许").click();
await wait(() => [...d.querySelectorAll(".msg.assistant")].some((m) => m.textContent.includes("完成")));
await wait(() => d.getElementById("send").textContent === "↑");
console.log("assistant msgs:", [...d.querySelectorAll(".msg.assistant")].map((m) => m.textContent));
console.log("thinking:", d.querySelector(".think pre")?.textContent);
console.log("tool:", d.querySelector(".tool")?.className, d.querySelector(".tool pre")?.textContent.includes("ui-ok"));
console.log("card result:", d.querySelector(".approve .result").textContent);
console.log("saved rules:", JSON.stringify(crane.agent("coder").rulesFile.load()));
// reopen the session from history (fresh render)
const sid = crane.sessions("coder")[0].id;
await w.eval(`openSession(${JSON.stringify(sid)})`);
await wait(() => d.querySelectorAll(".msg").length >= 3);
console.log("history render:", [...d.querySelectorAll(".msg")].map((m) => m.className + ":" + m.textContent.slice(0, 20)));
server.close(); await model.close(); w.close(); process.exit(0);
