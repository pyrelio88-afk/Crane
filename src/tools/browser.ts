import { spawn, spawnSync } from "node:child_process";
import type { ToolSpec } from "../types.ts";
import { scrubbedEnv } from "../security/env.ts";
import { assertPublicUrl, extractUrls } from "../security/net.ts";
import { EGO_DOWNLOAD, egoBin, egoCommand } from "../ego.ts";

/**
 * Browser tool backed by ego lite (https://github.com/citrolabs/ego-lite).
 *
 * ego lite is "code-based, not CLI-based": the agent writes one JavaScript snippet against the
 * TaskSpace/Page API and `ego-browser nodejs` runs it in one pass. Crane fits that natively:
 * - `script` runs JavaScript through `ego-browser nodejs` (stdin), the documented path;
 * - each conversation owns one Space. Crane hands the script `CRANE_SPACE`, which is the
 *   numeric Space id once ego printed one (resume) or the conversation's Space name (create),
 *   so `await taskSpace(CRANE_SPACE)` always lands in the right Space;
 * - `args` still passes raw arguments (e.g. "skill" prints the version-specific usage guide);
 * - `task.handOff()` turns into a "your turn in ego lite" card in the UI.
 * Missing → the tool explains how to install ego lite instead of failing silently.
 */
export function egoBrowserBin(): string | null {
  const bin = egoBin();
  const cmd = egoCommand(bin, ["--version"]);
  const probe = spawnSync(cmd.command, cmd.args, { encoding: "utf8", timeout: 5000, windowsHide: true });
  return probe.error || probe.status !== 0 ? null : bin;
}

let cachedBin: string | null | undefined;
const bin = () => (cachedBin === undefined ? (cachedBin = egoBrowserBin()) : cachedBin);
export function resetEgoCache() { cachedBin = undefined; guide = undefined; }

/** The usage guide is version-specific and long; keep the last one so repeated `skill` calls are free. */
let guide: { bin: string; text: string } | undefined;

/** Split a command-line string into argv, honouring simple quotes. */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(s))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2] ?? m[3]);
  return out;
}

/** Prefix that tells the script which Space belongs to this conversation. */
export function spacePrelude(space: { spaceId?: number; name: string } | undefined): string {
  if (!space) return "";
  const v = space.spaceId !== undefined ? String(space.spaceId) : JSON.stringify(space.name);
  return `const CRANE_SPACE = ${v};\n`;
}

export const browser: ToolSpec = {
  name: "browser",
  description:
    "Operate the user's real browser through ego lite: open sites (with the user's own logins), read page snapshots, " +
    "click, fill forms, upload/download files, in this conversation's own ego lite Space so the user's tabs are never touched. " +
    "First call in a conversation: args=\"skill\" and follow the guide it prints (the API is version-specific). " +
    "Then pass JavaScript in `script`; it runs via `ego-browser nodejs`. Always open the Space with " +
    "`const task = await taskSpace(CRANE_SPACE)` (Crane sets CRANE_SPACE: the Space id to resume or this conversation's Space name) " +
    "and print `{ spaceId: task.spaceId }` once. Compose several steps in one script. " +
    "When a login, CAPTCHA or verification needs the user, call `await task.handOff()`, end the script, and tell the user what to do in ego lite. " +
    "Finish with `await task.finish({ keep: [] })` when the result is verified. Never ask for passwords or codes.",
  risk: "exec",
  parameters: {
    type: "object",
    properties: {
      script: { type: "string", description: "JavaScript for `ego-browser nodejs` (TaskSpace/Page API)" },
      args: { type: "string", description: 'raw ego-browser arguments, e.g. "skill" for the usage guide' },
      stdin: { type: "string", description: "optional text piped to ego-browser's stdin (with args)" },
      timeout_sec: { type: "integer" },
    },
  },
  async run(args, ctx) {
    const script = typeof args.script === "string" ? args.script : undefined;
    const raw = script !== undefined ? "nodejs" : String(args.args ?? "").trim();
    if (!raw) return "error: pass `script` (JavaScript for ego-browser nodejs) or `args` (e.g. \"skill\")";
    // Best effort: refuse to open loopback/private URLs named in the command or script.
    // (A page can still navigate on its own; ego lite runs in its own Space.)
    for (const u of extractUrls(`${raw} ${script ?? (typeof args.stdin === "string" ? args.stdin : "")}`)) {
      await assertPublicUrl(u.replace(/[),.;]+$/, ""), ctx.net);
    }
    const b = bin();
    if (!b) {
      return (
        "ego lite is not installed on this computer, so the browser tool is unavailable.\n" +
        `Install: download ego lite from ${EGO_DOWNLOAD} (macOS / Windows), ` +
        "or run `npx skills add citrolabs/ego-lite`, then restart Crane. " +
        "Until then, use web_fetch for read-only pages."
      );
    }
    const argv = splitArgs(raw);
    if (argv.length === 1 && argv[0] === "skill" && guide?.bin === b) return guide.text;
    const space = ctx.ego ? ctx.ego.spaces.get(ctx.ego.key) : undefined;
    const input = script !== undefined
      ? spacePrelude(ctx.ego ? { spaceId: space?.spaceId, name: ctx.ego.name } : undefined) + script
      : typeof args.stdin === "string" ? args.stdin : undefined;
    if (ctx.signal?.aborted) return "error: cancelled";
    const seconds = Number(args.timeout_sec ?? 180);
    if (!Number.isFinite(seconds) || seconds <= 0) return "error: timeout_sec must be a positive number";
    const timeout = Math.min(600, seconds) * 1000;
    const command = egoCommand(b, argv);
    const text = await new Promise<string>((done) => {
      const child = spawn(command.command, command.args, {
        cwd: ctx.workspace, windowsHide: true,
        env: scrubbedEnv(process.env, { ...ctx.env, set: { ...(ctx.env?.set ?? {}), CRANE_ROLE: ctx.roleId, ...(ctx.ego ? { CRANE_SPACE: space?.spaceId !== undefined ? String(space.spaceId) : ctx.ego.name } : {}) } }),
      });
      let out = "", err = "", truncated = false, stopped = "";
      const bounded = (previous: string, chunk: string) => {
        const next = previous + chunk;
        if (next.length <= 36_000) return next;
        truncated = true;
        return next.slice(0, 18_000) + next.slice(-18_000);
      };
      const abort = () => { stopped = "[cancelled]"; child.kill("SIGKILL"); };
      const timer = setTimeout(() => { stopped = `[killed after ${timeout / 1000}s]`; child.kill("SIGKILL"); }, timeout);
      const cleanup = () => { clearTimeout(timer); ctx.signal?.removeEventListener("abort", abort); };
      child.stdout.setEncoding("utf8").on("data", (d) => { out = bounded(out, d); });
      child.stderr.setEncoding("utf8").on("data", (d) => { err = (err + d).slice(-3000); });
      child.on("error", (e) => { cleanup(); done(`error: ${e.message}`); });
      child.on("close", (code) => {
        cleanup();
        done(`exit ${code}\n${out}${err ? `\n--- stderr\n${err}` : ""}${truncated ? "\n…[output truncated]" : ""}${stopped ? `\n${stopped}` : ""}`);
      });
      child.stdin.on("error", () => {});
      child.stdin.end(input);
      ctx.signal?.addEventListener("abort", abort, { once: true });
      if (ctx.signal?.aborted) abort();
    });
    if (argv.length === 1 && argv[0] === "skill" && /^exit 0/.test(text)) guide = { bin: b, text };
    if (script !== undefined && ctx.ego && /^exit 0\n/.test(text)) {
      const s = ctx.ego.spaces.note(ctx.ego.key, ctx.ego.name, script, text);
      const tail = [`[crane:space ${s.spaceId ?? s.name}]`];
      if (s.handoff) tail.push("[crane:handoff] The user now has to act in ego lite. Tell them exactly what to do there, then stop and wait.");
      return `${text}\n${tail.join("\n")}`;
    }
    return text;
  },
};
