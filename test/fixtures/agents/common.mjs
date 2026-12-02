// Shared helpers for the fake agent CLIs (test fixtures; they speak each vendor's machine protocol).
import { appendFileSync, writeFileSync } from "node:fs";
export const mode = process.env.FAKE_MODE ?? "ok";
export function record(extra = {}) {
  if (!process.env.FAKE_LOG) return;
  writeFileSync(process.env.FAKE_LOG, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, ...extra }));
}
export function log(line) { if (process.env.FAKE_LOG) appendFileSync(process.env.FAKE_LOG + ".in", JSON.stringify(line) + "\n"); }
export const out = (m) => process.stdout.write(JSON.stringify(m) + "\n");
export function lines(onMsg) {
  let buf = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (c) => {
    buf += c; let i;
    while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) { const m = JSON.parse(l); log(m); onMsg(m); } }
  });
}
