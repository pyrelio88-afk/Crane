import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_LINES = 5000;
/** Finished one-shot terminals are kept this long (or until more than MAX_FINISHED_ONESHOTS have finished), then dropped. */
const ONESHOT_KEEP_MS = 10 * 60_000;
const MAX_FINISHED_ONESHOTS = 20;
/** Grace between SIGTERM and SIGKILL to a terminal's process group. */
const KILL_GRACE_MS = 1500;
const FILE_LINK_RE = /([A-Za-z]:\\[^\s:()]+|[./]?[\w./-]+\.[A-Za-z0-9]{1,8}):(\d+)(?::(\d+))?/g;

export interface TerminalFileLink {
  path: string;
  line: number;
  col?: number;
}

export interface TerminalLine {
  seq: number;
  stream: "stdout" | "stderr" | "system";
  text: string;
  raw: string;
  links: TerminalFileLink[];
  ts: number;
}

export interface TerminalSnapshot {
  id: string;
  threadKey: string;
  cwd: string;
  pid: number | null;
  running: boolean;
  exitCode: number | null;
  seq: number;
  lines: TerminalLine[];
}

export interface TerminalSummary {
  id: string;
  threadKey: string;
  cwd: string;
  pid: number | null;
  running: boolean;
  exitCode: number | null;
  seq: number;
}

export type TerminalEvent = { type: "line"; id: string; line: TerminalLine; running: boolean; exitCode: number | null };

interface TerminalSessionRecord {
  id: string;
  threadKey: string;
  cwd: string;
  pid: number | null;
  child: ChildProcessWithoutNullStreams;
  running: boolean;
  exitCode: number | null;
  seq: number;
  lines: TerminalLine[];
  subs: Set<(ev: TerminalEvent) => void>;
  createdAt: number;
  oneShot?: boolean;
  endedAt?: number;
}

/**
 * Stop a terminal and everything started in it (BX-S05). POSIX shells are spawned as their own process group, so the
 * group gets SIGTERM, then SIGKILL after a grace; Windows uses taskkill /T /F on the shell's tree.
 */
function killTree(pid: number | null, child: ChildProcessWithoutNullStreams) {
  if (!pid) { try { child.kill(); } catch {} return; }
  if (process.platform === "win32") {
    try { execFile("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true }, () => {}); } catch { try { child.kill(); } catch {} }
    return;
  }
  const signal = (sig: NodeJS.Signals) => { try { process.kill(-pid, sig); } catch { /* group already gone */ } };
  signal("SIGTERM");
  try { child.kill("SIGTERM"); } catch {}
  setTimeout(() => signal("SIGKILL"), KILL_GRACE_MS).unref();
}

/** A terminal's cwd must be an existing directory; anything else is a 400, never a crash. */
export function assertTerminalCwd(cwd: string): void {
  let ok = false;
  try { ok = statSync(cwd).isDirectory(); } catch { ok = false; }
  if (!ok) throw Object.assign(new Error(`terminal cwd does not exist or is not a directory: ${cwd}`), { status: 400 });
}

export function extractFileLinks(line: string): TerminalFileLink[] {
  const out: TerminalFileLink[] = [];
  let m: RegExpExecArray | null;
  FILE_LINK_RE.lastIndex = 0;
  while ((m = FILE_LINK_RE.exec(line)) !== null) {
    out.push({ path: m[1], line: Number(m[2]), ...(m[3] ? { col: Number(m[3]) } : {}) });
  }
  return out;
}

/**
 * Zero-dependency per-thread persistent shell host with 5,000-line scrollback buffer
 * and OS loopback listening port discovery.
 */
export class PersistentPtyHost {
  private sessions = new Map<string, TerminalSessionRecord>();

  ensure(
    id: string,
    opts: { threadKey?: string; cwd?: string; command?: string; args?: string[] } = {},
  ): TerminalSnapshot {
    const existing = this.sessions.get(id);
    if (existing?.running) return this.snapshot(id)!;
    // An exited shell keeps its scrollback for reading, but `ensure` means "give me a shell that
    // takes input": never hand back a dead one. Replace it in place and tell old subscribers.
    if (existing) {
      for (const fn of existing.subs) {
        try { fn({ type: "line", id, line: { seq: existing.seq + 1, stream: "system", text: "[terminal replaced]", raw: "[terminal replaced]\r\n", links: [], ts: Date.now() }, running: false, exitCode: existing.exitCode }); } catch {}
      }
      this.sessions.delete(id);
    }
    const cwd = opts.cwd || process.cwd();
    assertTerminalCwd(cwd);
    const isWin = process.platform === "win32";
    const shell = opts.command || (isWin ? "powershell.exe" : process.env.SHELL || "/bin/bash");
    const args = opts.args || (isWin ? ["-NoLogo", "-NoProfile"] : ["-l"]);
    const child = spawn(shell, args, {
      cwd,
      windowsHide: true,
      detached: !isWin, // own process group: closing the terminal stops what was started in it (BX-S05)
      env: { ...process.env, TERM: "xterm-256color" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rec: TerminalSessionRecord = {
      id,
      threadKey: opts.threadKey || id,
      cwd,
      pid: child.pid ?? null,
      child,
      running: true,
      exitCode: null,
      seq: 0,
      lines: [],
      subs: new Set(),
      createdAt: Date.now(),
    };

    const pushChunk = (stream: "stdout" | "stderr" | "system", text: string) => {
      for (const raw of text.match(/[^\n]*\n|[^\n]+/g) ?? []) {
        const line = raw.replace(/\r?\n$/, "");
        rec.seq++;
        const lineObj: TerminalLine = {
          seq: rec.seq,
          stream,
          text: line,
          raw: stream === "system" ? `${line}\r\n` : raw,
          links: extractFileLinks(line),
          ts: Date.now(),
        };
        rec.lines.push(lineObj);
        if (rec.lines.length > MAX_LINES) rec.lines.splice(0, rec.lines.length - MAX_LINES);
        for (const fn of rec.subs) {
          try { fn({ type: "line", id: rec.id, line: lineObj, running: rec.running, exitCode: rec.exitCode }); } catch {}
        }
      }
    };

    child.stdout.setEncoding("utf8").on("data", (d: string) => pushChunk("stdout", d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => pushChunk("stderr", d));
    // spawn() reports a missing shell or cwd asynchronously via 'error'. Without a listener
    // that event is fatal for the whole process (Core, or the Electron main process).
    child.on("error", (err) => {
      if (!rec.running && rec.exitCode !== null) return;
      rec.running = false;
      rec.exitCode = -1;
      pushChunk("system", `[spawn failed: ${String(err?.message ?? err)}]`);
    });
    child.stdin.on("error", () => {});
    child.on("close", (code, signal) => {
      if (!rec.running && rec.exitCode === -1) return;
      rec.running = false;
      rec.exitCode = code;
      pushChunk("system", signal ? `[process ended with signal ${signal}]` : `[process exited with code ${code}]`);
      if (rec.oneShot) this.reapOneShot(rec);
    });

    this.sessions.set(id, rec);
    return this.snapshot(id)!;
  }

  runOneShot(threadKey: string, command: string, cwd?: string): TerminalSnapshot {
    const id = `${threadKey}-cmd-${randomUUID().slice(0, 6)}`;
    const args = process.platform === "win32"
      ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")]
      : ["-lc", command];
    const snap = this.ensure(id, { threadKey, cwd, args });
    const rec = this.sessions.get(id);
    if (rec) { rec.oneShot = true; if (!rec.running) this.reapOneShot(rec); }
    return snap;
  }

  /** A finished one-shot is dropped after ONESHOT_KEEP_MS, and at once when more than MAX_FINISHED_ONESHOTS have finished. */
  private reapOneShot(rec: TerminalSessionRecord) {
    rec.endedAt ??= Date.now();
    setTimeout(() => { if (this.sessions.get(rec.id) === rec) this.sessions.delete(rec.id); }, ONESHOT_KEEP_MS).unref();
    const finished = [...this.sessions.values()].filter((r) => r.oneShot && !r.running).sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
    for (const r of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_ONESHOTS))) this.sessions.delete(r.id);
  }

  write(id: string, data: string): boolean {
    const rec = this.sessions.get(id);
    if (!rec || !rec.running || !rec.child.stdin.writable) return false;
    rec.child.stdin.write(data);
    return true;
  }

  read(id: string, sinceSeq = 0): TerminalSnapshot | null {
    const rec = this.sessions.get(id);
    if (!rec) return null;
    return {
      id: rec.id,
      threadKey: rec.threadKey,
      cwd: rec.cwd,
      pid: rec.pid,
      running: rec.running,
      exitCode: rec.exitCode,
      seq: rec.seq,
      lines: sinceSeq > 0 ? rec.lines.filter((l) => l.seq > sinceSeq) : rec.lines.slice(-400),
    };
  }

  snapshot(id: string): TerminalSnapshot | null {
    return this.read(id, 0);
  }

  subscribe(id: string, fn: (ev: TerminalEvent) => void): () => void {
    const rec = this.sessions.get(id);
    if (!rec) return () => {};
    rec.subs.add(fn);
    return () => { rec.subs.delete(fn); };
  }

  list(threadKey?: string): TerminalSummary[] {
    const out: TerminalSummary[] = [];
    for (const rec of this.sessions.values()) {
      if (threadKey && rec.threadKey !== threadKey) continue;
      out.push({
        id: rec.id,
        threadKey: rec.threadKey,
        cwd: rec.cwd,
        pid: rec.pid,
        running: rec.running,
        exitCode: rec.exitCode,
        seq: rec.seq,
      });
    }
    return out;
  }

  kill(id: string): boolean {
    const rec = this.sessions.get(id);
    if (!rec) return false;
    killTree(rec.pid, rec.child); // the shell's whole process group, not just the shell
    this.sessions.delete(id);
    const line: TerminalLine = { seq: rec.seq + 1, stream: "system", text: "[terminal closed]", raw: "[terminal closed]\r\n", links: [], ts: Date.now() };
    for (const fn of rec.subs) { try { fn({ type: "line", id, line, running: false, exitCode: rec.exitCode }); } catch {} }
    rec.subs.clear();
    return true;
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.kill(id);
  }

  async discoverListeningPorts(): Promise<Array<{ port: number; pid: number | null; url: string }>> {
    try {
      const ports: Array<{ port: number; pid: number | null; url: string }> = [];
      if (process.platform === "win32") {
        const { stdout } = await execFileAsync("netstat", ["-ano", "-p", "tcp"], { windowsHide: true });
        for (const line of String(stdout).split(/\r?\n/)) {
          if (!/LISTENING/i.test(line)) continue;
          const m = /(127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i.exec(line);
          if (!m) continue;
          const port = Number(m[2]);
          if (port >= 1024 && port <= 65535) {
            ports.push({ port, pid: Number(m[3]), url: `http://127.0.0.1:${port}` });
          }
        }
      } else {
        const { stdout } = await execFileAsync("ss", ["-Htlpn"]).catch(() =>
          execFileAsync("lsof", ["-iTCP", "-sTCP:LISTEN", "-nP"]),
        );
        for (const line of String(stdout).split(/\r?\n/)) {
          const m = /:(\d+)\b/.exec(line);
          if (!m) continue;
          const port = Number(m[1]);
          const pidM = /pid=(\d+)/.exec(line);
          if (port >= 1024 && port <= 65535) {
            ports.push({ port, pid: pidM ? Number(pidM[1]) : null, url: `http://127.0.0.1:${port}` });
          }
        }
      }
      const seen = new Set<number>();
      return ports.filter((p) => {
        if (seen.has(p.port)) return false;
        seen.add(p.port);
        return true;
      });
    } catch {
      return [];
    }
  }
}
