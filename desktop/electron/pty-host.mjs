import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const MAX_LINES = 5000;
const FILE_LINK_RE = /([A-Za-z]:\\[^\s:()]+|[./]?[\w./-]+\.[A-Za-z0-9]{1,8}):(\d+)(?::(\d+))?/g;

/** A terminal's cwd must be an existing directory; anything else is rejected, never a crash. */
export function assertTerminalCwd(cwd) {
  let ok = false;
  try { ok = statSync(cwd).isDirectory(); } catch { ok = false; }
  if (!ok) throw Object.assign(new Error(`terminal cwd does not exist or is not a directory: ${cwd}`), { status: 400 });
}

export function extractFileLinks(line) {
  const out = [];
  let m;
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
  constructor() {
    this.sessions = new Map();
  }

  ensure(id, opts = {}) {
    if (this.sessions.has(id)) return this.snapshot(id);
    const cwd = opts.cwd || process.cwd();
    assertTerminalCwd(cwd);
    const isWin = process.platform === "win32";
    const shell = opts.command || (isWin ? "powershell.exe" : process.env.SHELL || "/bin/bash");
    const args = opts.args || (isWin ? ["-NoLogo", "-NoProfile"] : ["-l"]);
    const child = spawn(shell, args, {
      cwd,
      windowsHide: true,
      env: { ...process.env, TERM: "xterm-256color" },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const rec = {
      id,
      threadKey: opts.threadKey || id,
      cwd,
      pid: child.pid || null,
      child,
      running: true,
      exitCode: null,
      seq: 0,
      lines: [],
      subs: new Set(),
      createdAt: Date.now(),
    };

    const pushChunk = (stream, text) => {
      for (const raw of text.match(/[^\n]*\n|[^\n]+/g) ?? []) {
        const line = raw.replace(/\r?\n$/, "");
        rec.seq++;
        const lineObj = {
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

    child.stdout.setEncoding("utf8").on("data", (d) => pushChunk("stdout", d));
    child.stderr.setEncoding("utf8").on("data", (d) => pushChunk("stderr", d));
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
    });

    this.sessions.set(id, rec);
    return this.snapshot(id);
  }

  runOneShot(threadKey, command, cwd) {
    const id = `${threadKey}-cmd-${randomUUID().slice(0, 6)}`;
    const args = process.platform === "win32"
      ? ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(command, "utf16le").toString("base64")]
      : ["-lc", command];
    return this.ensure(id, { threadKey, cwd, args });
  }

  write(id, data) {
    const rec = this.sessions.get(id);
    if (!rec || !rec.running || !rec.child.stdin.writable) return false;
    rec.child.stdin.write(data);
    return true;
  }

  read(id, sinceSeq = 0) {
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

  snapshot(id) {
    return this.read(id, 0);
  }

  subscribe(id, fn) {
    const rec = this.sessions.get(id);
    if (!rec) return () => {};
    rec.subs.add(fn);
    return () => rec.subs.delete(fn);
  }

  list(threadKey) {
    const out = [];
    for (const rec of this.sessions.values()) {
      if (threadKey && rec.threadKey !== threadKey) continue;
      out.push({ id: rec.id, threadKey: rec.threadKey, cwd: rec.cwd, pid: rec.pid, running: rec.running, exitCode: rec.exitCode, seq: rec.seq });
    }
    return out;
  }

  kill(id) {
    const rec = this.sessions.get(id);
    if (!rec) return false;
    try { rec.child.kill(); } catch {}
    this.sessions.delete(id);
    return true;
  }

  closeAll() {
    for (const id of [...this.sessions.keys()]) this.kill(id);
  }

  async discoverListeningPorts() {
    try {
      const ports = [];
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
        const { stdout } = await execFileAsync("ss", ["-Htlpn"]).catch(() => execFileAsync("lsof", ["-iTCP", "-sTCP:LISTEN", "-nP"]));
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
      const seen = new Set();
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
