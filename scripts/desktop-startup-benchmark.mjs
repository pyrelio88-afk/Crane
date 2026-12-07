// Run with the project Electron executable. Usage: electron scripts/desktop-startup-benchmark.mjs <ui/dist> [runs]
import { app, BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { readFile, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [, , distArg, runsArg, output] = process.argv;
const dist = resolve(distArg ?? "ui/dist");
const runs = Number(runsArg ?? 5);
if (!Number.isSafeInteger(runs) || runs < 1 || runs > 50) throw new Error("Runs must be between 1 and 50");
const profile = mkdtempSync(join(tmpdir(), "crane-benchmark-"));
app.setPath("userData", profile);
app.on("window-all-closed", () => {});
const types = new Map([
  [".js", "text/javascript"], [".css", "text/css"], [".png", "image/png"],
  [".svg", "image/svg+xml"], [".woff2", "font/woff2"], [".webmanifest", "application/manifest+json"],
]);
const roles = [{ id: "coder", name: "Coder" }, { id: "writer", name: "Writer" }];
const rooms = Array.from({ length: 30 }, (_, i) => ({
  id: `room-${i + 1}`, title: `Room ${i + 1}`, members: ["coder", "writer"], created: 1,
  updated: 2, running: false, last: { from: "user", text: `Preview ${i + 1}`, ts: 2 },
}));
const fixture = new Map([
  ["/api/health", { ok: true }], ["/api/local-session", { token: "local-fixture" }],
  ["/api/demo-environment", { demo: false }], ["/api/settings", { values: {} }],
  ["/api/approvals", []], ["/api/provider-instances", { instances: [] }],
  ["/api/quotas/unified", { summary: { totalAccounts: 0, healthyAccounts: 0 }, bars: [] }],
  ["/api/bot-accounts", { accounts: [] }], ["/api/bots", { bots: [], presets: [] }],
  ["/api/vault/mounts", { mounts: [] }], ["/api/rooms", rooms], ["/api/roles", roles],
  ["/api/tickets", { ticket: "local-fixture" }], ["/api/projects", { projects: [] }],
  ["/api/worktrees", { bindings: [] }],
  ["/api/threads", [{ key: "coder/fixture", kind: "dm", role: "coder", id: "fixture", title: "Fixture", updated: 1 }]],
]);
const composers = { code: 'textarea[aria-label="开发指令"]', bot: 'textarea[aria-label="群聊消息"]' };
let requests = [];
let mode = "code";
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    const { pathname } = url;
    if (pathname.startsWith("/api/")) {
      requests.push(pathname);
      if (url.searchParams.has("ticket")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(pathname === "/api/events" ? 'data: {"type":"ready"}\n\n' : ": connected\n\n");
        return;
      }
      const room = rooms.find((value) => pathname.startsWith(`/api/rooms/${value.id}/`));
      const body = fixture.get(pathname) ?? (room
        ? { room, members: room.members, entries: [room.last], running: false }
        : { running: false, events: [], items: [] });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
      return;
    }
    if (pathname === "/") {
      const html = await readFile(join(dist, "index.html"), "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html.replace("<head>", `<head><script>
        localStorage.setItem("crane_ui_mode", ${JSON.stringify(mode)});
        const findComposer = new MutationObserver(() => {
          const field = document.querySelector(${JSON.stringify(composers[mode])});
          if (field && !field.disabled) {
            window.craneBenchmarkReadyMs = Math.round(performance.now());
            findComposer.disconnect();
          }
        });
        findComposer.observe(document.documentElement, { attributes: true, attributeFilter: ["disabled"], childList: true, subtree: true });
      </script>`));
      return;
    }
    const path = resolve(dist, `.${decodeURIComponent(pathname)}`);
    if (!path.startsWith(`${dist}${sep}`)) { res.writeHead(404).end(); return; }
    const data = await readFile(path);
    res.writeHead(200, { "content-type": types.get(extname(path)) ?? "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});

function median(values) {
  const ordered = [...values].sort((a, b) => a - b);
  const half = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[half] : (ordered[half - 1] + ordered[half]) / 2;
}

async function run() {
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const url = `http://127.0.0.1:${server.address().port}/`;
  const report = [];
  for (mode of ["code", "bot"]) {
    const samples = [];
    for (let i = 0; i < runs; i++) {
      requests = [];
      const window = new BrowserWindow({
        show: false,
        webPreferences: { partition: `benchmark-${randomUUID()}`, backgroundThrottling: false, sandbox: true },
      });
      try {
        await window.loadURL(url);
        const readyMs = await window.webContents.executeJavaScript(`new Promise((done, fail) => {
          const check = () => {
            if (typeof window.craneBenchmarkReadyMs === "number") { done(window.craneBenchmarkReadyMs); return; }
            if (performance.now() > 10000) { fail(new Error("Composer not ready")); return; }
            requestAnimationFrame(check);
          };
          check();
        })`);
        await delay(1200);
        const scripts = await window.webContents.executeJavaScript(`performance.getEntriesByType("resource")
          .filter((entry) => new URL(entry.name).pathname.endsWith(".js"))
          .map((entry) => ({ name: new URL(entry.name).pathname.split("/").at(-1), bytes: entry.encodedBodySize }))`);
        samples.push({
          readyMs, requests: requests.length,
          roomEventRequests: requests.filter((path) => /^\/api\/rooms\/[^/]+\/events$/.test(path)).length,
          scripts: scripts.length, jsKB: Math.round(scripts.reduce((size, item) => size + item.bytes, 0) / 1024),
          startupChunks: scripts.map((item) => item.name.replace(/-[a-zA-Z0-9_-]{8}\.js$/, ".js")).sort(),
        });
      } finally {
        window.destroy();
      }
    }
    const measures = ["readyMs", "requests", "roomEventRequests", "scripts", "jsKB"];
    report.push({ mode, runs, median: Object.fromEntries(measures.map((key) =>
      [key, median(samples.map((sample) => sample[key]))])), startupChunks: samples[0].startupChunks, samples: samples.map((sample) => sample.readyMs) });
  }
  const json = JSON.stringify(report, null, 2);
  if (output) await writeFile(output, json);
  console.log(json);
}

void app.whenReady().then(run).catch(async (error) => {
  console.error(error);
  if (output) await writeFile(output, String(error)).catch(() => {});
  process.exitCode = 1;
}).finally(async () => {
  server.closeAllConnections();
  await new Promise((closed) => server.close(closed));
  // Chromium may still have opened files until it quits on Windows.
  void rm(profile, { force: true, recursive: true, maxRetries: 2 }).catch(() => {});
  app.exit(process.exitCode ?? 0);
});
