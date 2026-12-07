import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "./core-harness.ts";
import type { Sandbox } from "./sandbox.ts";

const ELECTRON_BIN = join(
  REPO_ROOT,
  "desktop",
  "electron",
  "node_modules",
  "electron",
  "dist",
  process.platform === "win32" ? "electron.exe" : "electron",
);
const MAIN_MJS = join(REPO_ROOT, "desktop", "electron", "main.mjs");

export interface ElectronSmokeResult {
  ok: boolean;
  exitCode: number | null;
  port: number | null;
  tls: boolean | null;
  stdout: string;
  stderr: string;
  logPath: string;
  logText: string;
}

export interface ElectronSessionHandle {
  readonly port: number;
  readonly baseUrl: string;
  readonly corePid: number;
  readonly electronPid: number;
  readonly logPath: string;
  readLog(): string;
  stdout(): string;
  stderr(): string;
  createLocalSession(): Promise<{ ok: boolean; token: string; deviceId: string }>;
  stop(): Promise<void>;
}

function assertElectronInstalled(): void {
  if (!existsSync(ELECTRON_BIN)) {
    throw new Error(`Electron binary not found at ${ELECTRON_BIN}`);
  }
  if (!existsSync(MAIN_MJS)) {
    throw new Error(`Electron main entry not found at ${MAIN_MJS}`);
  }
}

function buildElectronEnv(sandbox: Sandbox, extraEnv: Record<string, string | undefined>): Record<string, string> {
  const env = sandbox.childEnv(extraEnv);
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function desktopStatePath(craneHome: string): string {
  return join(craneHome, "state", "desktop.json");
}

function readDesktopState(craneHome: string): { pid?: number; port?: number } | null {
  const statePath = desktopStatePath(craneHome);
  if (!existsSync(statePath)) return null;
  try {
    return JSON.parse(readFileSync(statePath, "utf8")) as { pid?: number; port?: number };
  } catch {
    return null;
  }
}

function removeDesktopStateIfOwnedOrDead(craneHome: string, expectedPid?: number): void {
  const statePath = desktopStatePath(craneHome);
  if (!existsSync(statePath)) return;
  const state = readDesktopState(craneHome);
  const shouldRemove =
    expectedPid !== undefined
      ? state?.pid === expectedPid || !isPidAlive(state?.pid)
      : !isPidAlive(state?.pid);
  if (!shouldRemove) return;
  try {
    unlinkSync(statePath);
  } catch {
    // ignore ENOENT / transient lock
  }
}

function isPidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killPidTree(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
      });
      return;
    } catch {
      // fall through
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // ignore
  }
}

export async function runElectronSmoke(
  sandbox: Sandbox,
  extraEnv: Record<string, string | undefined> = {},
  opts: { timeoutMs?: number } = {},
): Promise<ElectronSmokeResult> {
  assertElectronInstalled();
  removeDesktopStateIfOwnedOrDead(sandbox.craneHome);
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const env = buildElectronEnv(sandbox, {
    CRANE_DESKTOP_SMOKE_TEST: "1",
    CRANE_DESKTOP_GPU: extraEnv.CRANE_DESKTOP_GPU ?? "off",
    ...extraEnv,
  });

  const child = spawn(ELECTRON_BIN, [MAIN_MJS], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stdout = "";
  let stderr = "";
  let timedOut = false;

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const exitCode = await new Promise<number | null>((resolve) => {
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      resolve(code);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
      killPidTree(child.pid);
      drainTimer = setTimeout(() => finish(1), 2000);
      drainTimer.unref?.();
    }, timeoutMs);

    child.on("exit", (code) => {
      if (settled || timedOut) return;
      drainTimer = setTimeout(() => finish(code), 1500);
      drainTimer.unref?.();
    });
    child.on("close", (code) => {
      finish(code);
    });
    child.on("error", (err) => {
      stderr += `\n${err.message}`;
      finish(1);
    });
  });

  // Ensure no Core child process outlives Electron smoke run
  const state = readDesktopState(sandbox.craneHome);
  if (state?.pid && isPidAlive(state.pid)) {
    killPidTree(state.pid);
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  removeDesktopStateIfOwnedOrDead(sandbox.craneHome, state?.pid);

  const logPath = join(sandbox.craneHome, "state", "desktop-app.log");
  const logText = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";

  const match = /DESKTOP_SMOKE_OK\s+port=(\d+)\s+tls=(true|false)\s+renderer=unified-shell\s+navigation=ok/.exec(stdout);
  const ok = !timedOut && exitCode === 0 && match !== null;

  return {
    ok,
    exitCode,
    port: match ? Number(match[1]) : null,
    tls: match ? match[2] === "true" : null,
    stdout,
    stderr: timedOut ? `${stderr}\nElectron smoke timed out after ${timeoutMs}ms` : stderr,
    logPath,
    logText,
  };
}

export async function spawnElectronSession(
  sandbox: Sandbox,
  extraEnv: Record<string, string | undefined> = {},
  opts: { timeoutMs?: number } = {},
): Promise<ElectronSessionHandle> {
  assertElectronInstalled();
  removeDesktopStateIfOwnedOrDead(sandbox.craneHome);
  const priorLivePid = (() => {
    const s = readDesktopState(sandbox.craneHome);
    return s?.pid && isPidAlive(s.pid) ? s.pid : undefined;
  })();
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const env = buildElectronEnv(sandbox, {
    CRANE_DESKTOP_GPU: extraEnv.CRANE_DESKTOP_GPU ?? "off",
    ...extraEnv,
  });
  delete env.CRANE_DESKTOP_SMOKE_TEST;

  const child = spawn(ELECTRON_BIN, [MAIN_MJS], {
    cwd: REPO_ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  if (!child.pid) {
    throw new Error("Failed to spawn Electron session (missing pid)");
  }
  const electronPid = child.pid;
  const logPath = join(sandbox.craneHome, "state", "desktop-app.log");

  let outBuf = "";
  let errBuf = "";
  let exited = false;
  let exitCode: number | null = null;

  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    outBuf += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    errBuf += chunk;
  });
  child.on("close", (code) => {
    exited = true;
    exitCode = code;
  });
  child.on("error", (err) => {
    errBuf += `\n${err.message}`;
  });

  const readLog = (): string => (existsSync(logPath) ? readFileSync(logPath, "utf8") : "");

  const deadline = Date.now() + timeoutMs;
  let readyState: { port: number; corePid: number } | null = null;

  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(
        `Electron exited prematurely (code=${exitCode})\nstderr: ${errBuf}\nlog: ${readLog().slice(-1500)}`,
      );
    }

    const state = readDesktopState(sandbox.craneHome);
    if (
      state &&
      typeof state.port === "number" &&
      Number.isInteger(state.port) &&
      state.port > 0 &&
      typeof state.pid === "number" &&
      Number.isInteger(state.pid) &&
      state.pid !== priorLivePid &&
      isPidAlive(state.pid)
    ) {
      try {
        const res = await fetch(`http://127.0.0.1:${state.port}/api/ping`, {
          signal: AbortSignal.timeout(1500),
        });
        if (res.status === 200) {
          const body = (await res.json()) as { ok?: unknown };
          if (body?.ok === true) {
            readyState = { port: state.port, corePid: state.pid };
            break;
          }
        }
      } catch {
        // Core still warming up
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  if (!readyState) {
    killPidTree(electronPid);
    const state = readDesktopState(sandbox.craneHome);
    const ownedCorePid = state?.pid !== priorLivePid ? state?.pid : undefined;
    killPidTree(ownedCorePid);
    removeDesktopStateIfOwnedOrDead(sandbox.craneHome, ownedCorePid);
    throw new Error(
      `Electron session readiness timeout after ${timeoutMs}ms\nstderr: ${errBuf}\nlog: ${readLog().slice(-1500)}`,
    );
  }

  const { port, corePid } = readyState;
  const baseUrl = `http://127.0.0.1:${port}`;

  const stop = async (): Promise<void> => {
    if (!exited) {
      try {
        child.kill();
      } catch {
        // ignore
      }
      const stopDeadline = Date.now() + 5000;
      while (!exited && Date.now() < stopDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (!exited) {
        killPidTree(electronPid);
      }
    }
    if (isPidAlive(corePid)) {
      killPidTree(corePid);
      const coreDeadline = Date.now() + 3000;
      while (isPidAlive(corePid) && Date.now() < coreDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    removeDesktopStateIfOwnedOrDead(sandbox.craneHome, corePid);
  };

  const createLocalSession = async (): Promise<{ ok: boolean; token: string; deviceId: string }> => {
    const res = await fetch(`${baseUrl}/api/local-session`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseUrl,
      },
      body: "{}",
      signal: AbortSignal.timeout(5000),
    });
    const body = (await res.json()) as { ok?: boolean; token?: string; deviceId?: string };
    if (res.status !== 200 || !body?.token) {
      throw new Error(`Electron local-session failed (${res.status}): ${JSON.stringify(body)}`);
    }
    return body as { ok: boolean; token: string; deviceId: string };
  };

  return {
    port,
    baseUrl,
    corePid,
    electronPid,
    logPath,
    readLog,
    stdout: () => outBuf,
    stderr: () => errBuf,
    createLocalSession,
    stop,
  };
}
