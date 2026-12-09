/**
 * The bash tool, moved out of tools/index.ts (which re-exports it) for BX-S08 (iter-1203 server fixes).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeJsonAtomic } from "../fs/atomic.ts";
import { isPlainObject } from "../http-status.ts";
import { loadStateFile } from "../store-guard.ts";
import type { ToolSpec } from "../types.ts";
import { scrubbedEnv } from "../security/env.ts";
import { instrumentChecks, annotateSegments } from "../roles/coder.ts";

// Same cap as the other built-in tools (tools/index.ts MAX_OUT).
const MAX_OUT = 400_000;

/** After the shell exits, how long its output pipes may stay open (held by a background job) before the tool returns. */
const BACKGROUND_GRACE_MS = 800;

/**
 * BX-S08 — background jobs a bash call leaves behind (`npm run dev &`, `cmd >/dev/null 2>&1 &`). Product decision (safest
 * option that keeps the dev-server workflow): they may outlive the tool call, but never Crane's management of them. Each
 * call's process group that still has live members is remembered here and is stopped when that turn is cancelled (its
 * signal aborts), when Crane closes (stopBackgroundJobs, called by Crane.close) and when the Crane process exits.
 * POSIX only: on Windows the shell is not a process group of its own (taskkill /T still covers a running call).
 */
const background = new Map<number, () => void>();

/**
 * LV-C10 — after Crane is killed outright (kill -9, a crash) nothing above runs, and the process groups of running and
 * background bash calls are orphaned. Each group a bash call starts is therefore also written to a registry file under the
 * Crane home (`useJobRegistry`, called at start-up), and every shell carries this process's mark in its environment
 * (CRANE_JOB_OWNER). At the next start the registry's groups left by a process that is gone are stopped — only when a
 * member still carries that mark (Linux /proc), so a group number reused by an unrelated program is never touched.
 */
const JOB_OWNER = randomUUID();
interface JobEntry { pgid: number; owner: string; ownerPid: number; at: number }
let jobFile: string | undefined;
const registered = new Map<number, number>(); // pgid → registered at
const validJobs = (raw: any): JobEntry[] =>
  (Array.isArray(raw?.jobs) ? raw.jobs : []).filter((j: any) => Number.isSafeInteger(j?.pgid) && j.pgid > 1 && typeof j.owner === "string" && Number.isSafeInteger(j.ownerPid));
function readJobs(file: string): JobEntry[] {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    return validJobs(raw);
  } catch { return []; }
}
function writeJobs(file: string, jobs: JobEntry[]) {
  try { mkdirSync(dirname(file), { recursive: true }); writeJsonAtomic(file, { v: 1, jobs }); } catch { /* the registry must never break a tool call */ }
}
function persistJobs() {
  if (!jobFile) return;
  const others = readJobs(jobFile).filter((j) => j.owner !== JOB_OWNER);
  writeJobs(jobFile, [...others, ...[...registered].map(([pgid, at]) => ({ pgid, owner: JOB_OWNER, ownerPid: process.pid, at }))]);
}
function registerJob(pgid: number) { if (!jobFile || registered.has(pgid)) return; registered.set(pgid, Date.now()); persistJobs(); }
function unregisterJob(pgid: number) { if (registered.delete(pgid)) persistJobs(); }
const pidAlive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
/** Does a live member of the group carry the owner's mark? Without /proc (macOS) the group being alive is all we can see. */
function groupMarked(pgid: number, owner: string): boolean {
  if (!existsSync("/proc/self/stat")) return true;
  const mark = `\0CRANE_JOB_OWNER=${owner}\0`;
  let names: string[] = [];
  try { names = readdirSync("/proc").filter((n) => /^\d+$/.test(n)); } catch { return false; }
  for (const name of names) {
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" "); // state ppid pgrp …
      if (Number(fields[2]) !== pgid) continue;
      if (`\0${readFileSync(`/proc/${name}/environ`, "latin1")}`.includes(mark)) return true;
    } catch { /* gone, or not ours to read */ }
  }
  return false;
}

/**
 * Use `file` as this process's bash job registry, and first stop the groups a previous Crane process left behind (LV-C10).
 * Entries of an owner that is still running are kept; entries whose group is gone are dropped.
 */
export function useJobRegistry(file: string): { reaped: number; kept: number } {
  // A truncated / hand-broken registry is kept as bash-jobs.json.corrupt-<time> and rebuilt; if it cannot be moved
  // aside it is never written over (jobs are then tracked in memory only).
  const loaded = loadStateFile(file, (v) => isPlainObject(v) && Array.isArray(v.jobs));
  jobFile = loaded.persist ? file : undefined;
  if (process.platform === "win32" || !jobFile) return { reaped: 0, kept: 0 };
  let reaped = 0;
  const kept: JobEntry[] = [];
  for (const job of validJobs(loaded.value)) {
    if (job.owner === JOB_OWNER) continue; // our own are rewritten from memory below
    if (!groupAlive(job.pgid)) continue;
    if (job.ownerPid !== process.pid && pidAlive(job.ownerPid)) { kept.push(job); continue; }
    if (!groupMarked(job.pgid, job.owner)) continue; // the number now belongs to someone else
    stopGroup(job.pgid);
    reaped++;
  }
  writeJobs(file, [...kept, ...[...registered].map(([pgid, at]) => ({ pgid, owner: JOB_OWNER, ownerPid: process.pid, at }))]);
  return { reaped, kept: kept.length };
}
const groupAlive = (pgid: number) => { try { process.kill(-pgid, 0); return true; } catch { return false; } };
function stopGroup(pgid: number) {
  try { process.kill(-pgid, "SIGTERM"); } catch { return; }
  setTimeout(() => { try { process.kill(-pgid, "SIGKILL"); } catch { /* gone */ } }, 1000).unref();
}
let exitHook = false;
function adoptBackground(pgid: number, signal: AbortSignal | undefined) {
  for (const id of [...background.keys()]) if (!groupAlive(id)) { background.delete(id); unregisterJob(id); } // jobs that ended on their own
  if (!groupAlive(pgid)) return false;
  const stop = () => { signal?.removeEventListener("abort", stop); background.delete(pgid); if (groupAlive(pgid)) stopGroup(pgid); unregisterJob(pgid); };
  background.set(pgid, stop);
  if (signal?.aborted) stop(); else signal?.addEventListener("abort", stop, { once: true });
  if (!exitHook) { exitHook = true; process.once("exit", () => { for (const id of background.keys()) try { process.kill(-id, "SIGKILL"); } catch { /* gone */ } }); }
  return true;
}
/** Stop every background job a bash call left running (Crane.close). */
export function stopBackgroundJobs() { for (const stop of [...background.values()]) stop(); }

const str = (v: unknown, name: string) => {
  if (typeof v !== "string") throw new Error(`${name} must be a string`);
  return v;
};

export const bash: ToolSpec = {
  name: "bash",
  description: "Run a shell command in the workspace directory. Returns exit code, stdout and stderr. Default timeout 120s.",
  risk: "exec",
  parameters: {
    type: "object",
    properties: { command: { type: "string" }, timeout_sec: { type: "integer" } },
    required: ["command"],
  },
  async run(args, ctx) {
    const command = str(args.command, "command");
    const seconds = Number(args.timeout_sec ?? 120);
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error("timeout_sec must be positive and finite");
    const timeout = Math.min(600, seconds) * 1000;
    if (ctx.signal?.aborted) return "exit null\n--- stdout\n\n--- stderr\n[cancelled before start]";
    return new Promise<string>((done) => {
      const windows = process.platform === "win32";
      // Resolve system executables from the parent, never the workspace/PATH or role overrides.
      const systemDir = join(process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows", "System32");
      const gitBash = windows ? resolveWindowsGitBash() : null;
      const useGitBash = Boolean(windows && gitBash && needsPosixShellOnWindows(command));
      const shell = windows ? (useGitBash ? gitBash! : join(systemDir, "cmd.exe")) : "/bin/sh";
      const argv = windows ? (useGitBash ? ["-c", command] : ["/d", "/s", "/v:off", "/c", `"${command}"`]) : ["-c", command];
      const env = scrubbedEnv(process.env, { ...ctx.env, set: { ...(ctx.env?.set ?? {}), CRANE_ROLE: ctx.roleId, ...(windows ? {} : { CRANE_JOB_OWNER: JOB_OWNER }) } });
      let child: ReturnType<typeof spawn> | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined, deadline: ReturnType<typeof setTimeout> | undefined;
      let settled = false, stopped = false, exited = false, closed = false, killing = false;
      let grace: ReturnType<typeof setTimeout> | undefined;
      let code: number | null = null, status = "";
      // Separate budgets preserve stderr even if stdout floods; continue draining after the cap.
      const cap = Math.floor((MAX_OUT - 4096) / 2);
      const output = [{ text: "", dropped: 0 }, { text: "", dropped: 0 }];
      const collect = (index: number, data: string) => {
        const entry = output[index], keep = data.slice(0, cap - entry.text.length);
        entry.text += keep; entry.dropped += data.length - keep.length;
      };
      const render = (index: number) => output[index].text + (output[index].dropped ? `\n[truncated ${output[index].dropped} chars]` : "");
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer); clearTimeout(deadline); clearTimeout(grace);
        ctx.signal?.removeEventListener("abort", abort);
        // a job still running in this call's process group stays under management (turn cancel, Crane.close, exit)
        const adopted = !windows && !stopped && Boolean(child?.pid) && adoptBackground(child!.pid!, ctx.signal);
        if (adopted && closed) status += `\n[background process still running in process group ${child!.pid}; stopped when the turn is cancelled or Crane closes]`;
        if (!adopted && child?.pid) unregisterJob(child.pid);
        done(`exit ${code}\n--- stdout\n${render(0)}\n--- stderr\n${render(1)}${status}`);
      };
      const killShell = () => {
        if (child && !exited) { try { child.kill("SIGKILL"); } catch {} }
      };
      const stop = (message: string) => {
        if (stopped || settled) return;
        stopped = true; status += `\n[${message}]`;
        clearTimeout(timer);
        // Even a failed tree kill or inherited pipe must not keep the tool promise pending.
        deadline = setTimeout(() => {
          killShell(); child?.stdout?.destroy(); child?.stderr?.destroy(); child?.unref();
          status += "\n[process cleanup deadline reached]"; finish();
        }, 3000);
        if (child?.pid) {
          if (windows && !exited) {
            killing = true;
            const killed = (error?: Error | null) => {
              if (!killing) return;
              killing = false;
              if (error) { status += `\n[tree termination failed: ${error.message.slice(0, 512)}]`; killShell(); }
              if (closed) finish();
            };
            try {
              // Only this invocation's live shell PID and its descendants; never /IM or global kills.
              const killer = spawn(join(systemDir, "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], {
                env: scrubbedEnv(process.env), windowsHide: true, stdio: "ignore", timeout: 2000,
              });
              killer.once("error", killed);
              killer.once("close", (exit) => killed(exit === 0 ? null : new Error(`taskkill exit ${exit}`)));
            } catch (error) { killed(error as Error); }
          } else if (!windows) {
            // detached creates a new group owned by this tool, including ordinary grandchildren.
            try { process.kill(-child.pid, "SIGKILL"); } catch { killShell(); }
          }
        }
        if (closed && !killing) finish();
      };
      const abort = () => stop("cancelled");
      try {
        child = spawn(shell, argv, {
          cwd: ctx.workspace, env, windowsHide: true, windowsVerbatimArguments: windows && !useGitBash,
          detached: !windows, stdio: ["ignore", "pipe", "pipe"],
        });
        if (!windows && child.pid) registerJob(child.pid); // LV-C10: survives a kill -9 of Crane
        child.stdout!.setEncoding("utf8").on("data", (data: string) => collect(0, data));
        child.stderr!.setEncoding("utf8").on("data", (data: string) => collect(1, data));
        child.on("error", (error) => {
          status = (status + `\n[spawn error: ${error.message.slice(0, 1024)}]`).slice(-2048);
          if (child?.pid && !closed) stop("process error"); else finish();
        });
        child.once("exit", (exit) => {
          exited = true;
          // a background job that inherited stdout keeps the pipes open: do not wait for the timeout (BX-S08)
          grace = setTimeout(() => {
            if (closed || stopped || settled) return;
            code = exit;
            status += `\n[background process still holds the output; still running in process group ${child!.pid}; stopped when the turn is cancelled or Crane closes]`;
            for (const pipe of [child!.stdout!, child!.stderr!]) { pipe.removeAllListeners("data"); pipe.resume(); (pipe as unknown as { unref?: () => void }).unref?.(); }
            child!.unref();
            finish();
          }, BACKGROUND_GRACE_MS);
        });
        child.once("close", (exit) => { code = exit; closed = true; if (!killing) finish(); });
        timer = setTimeout(() => stop(`killed after ${timeout / 1000}s`), timeout);
        ctx.signal?.addEventListener("abort", abort, { once: true });
        if (ctx.signal?.aborted) abort(); // covers cancellation between the initial check and listener registration
      } catch (error) { status += `\n[spawn error: ${String(error).slice(0, 1024)}]`; finish(); }
    });
  },
};

// Resolve Git Bash strictly from trusted Windows system ProgramFiles roots, never workspace/PATH.
function resolveWindowsGitBash(): string | null {
  const roots = [process.env.ProgramW6432, process.env.ProgramFiles, "C:\\Program Files", "C:\\Program Files (x86)"].filter(
    (x): x is string => typeof x === "string" && x.trim().length > 0,
  );
  for (const r of roots) {
    const p = join(r, "Git", "bin", "bash.exe");
    if (existsSync(p)) return p;
  }
  return null;
}

function hasUnquotedSemicolon(cmd: string): boolean {
  let q: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (q) {
      if (ch === q && cmd[i - 1] !== "\\") q = null;
      continue;
    }
    if (ch === "'" || ch === '"') { q = ch; continue; }
    if (ch === ";") return true;
  }
  return false;
}

function needsPosixShellOnWindows(cmd: string): boolean {
  if (/@@crane-exit|\/dev\/null|\$\?|\$\([^)]+\)|\$\{[A-Za-z_]/.test(cmd)) return true;
  if (hasUnquotedSemicolon(cmd)) return true;
  if (/(?:^|(?:&&|\|\||\|)\s*)(?:ls|cat|pwd|rm|cp|mv|mkdir\s+-p|export|which|head|tail|wc|grep|sed|awk|chmod|touch|printf|true|false)\b/.test(cmd.trim())) {
    return true;
  }
  return false;
}

// compound commands with several checks report each part's exit code, so the finish gate is never misled
const rawBashRun = bash.run.bind(bash);
bash.run = async (args, ctx) => {
  const inst = instrumentChecks(String(args.command ?? ""));
  if (!inst) return rawBashRun(args, ctx);
  return annotateSegments(await rawBashRun({ ...args, command: inst.script }, ctx), inst.segments);
};

