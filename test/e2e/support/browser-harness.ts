import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "./core-harness.ts";
import { SELECTORS } from "./selectors.ts";

export interface BrowserViewport {
  width: number;
  height: number;
  deviceScaleFactor?: number;
  mobile?: boolean;
}

export interface BrowserRunOptions {
  baseUrl: string;
  spacePrefix?: string;
  viewport?: BrowserViewport;
  theme?: "light" | "dark";
  reducedMotion?: "reduce" | "no-preference";
  cleanStorage?: boolean;
  captureConsole?: boolean;
  timeoutMs?: number;
  screenshotsDir?: string;
  egoBinary?: string;
  waitForShell?: boolean;
}

export interface BrowserPageError {
  type: string;
  level?: string;
  text?: string;
  message?: string;
  [key: string]: unknown;
}

export interface BrowserRunResult<T> {
  result: T;
  pageErrors: BrowserPageError[];
  consoleMessages: BrowserPageError[];
  url: string;
  stdout: string;
  stderr: string;
}

export interface BrowserScriptContext {
  baseUrl: string;
  outFile: string;
  screenshotsDir: string | null;
  spaceName: string;
}

function assertUiBundlePresent(): void {
  const distIndex = join(REPO_ROOT, "ui", "dist", "index.html");
  if (!existsSync(distIndex)) {
    throw new Error(`UI bundle missing at ${distIndex}. Run "npm run build:ui" before running browser E2E tests.`);
  }
}

function toForwardSlash(p: string): string {
  return p.replace(/\\/g, "/");
}

function buildPageBootstrapPrelude(opts: BrowserRunOptions, ctx: BrowserScriptContext): string {
  const viewport = opts.viewport ?? { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false };
  const cleanStorage = opts.cleanStorage !== false;
  const captureConsole = opts.captureConsole !== false;
  const waitForShell = opts.waitForShell !== false;
  const features: Array<{ name: string; value: string }> = [
    { name: "prefers-reduced-motion", value: opts.reducedMotion ?? "no-preference" },
  ];
  if (opts.theme) {
    features.push({ name: "prefers-color-scheme", value: opts.theme });
  }

  return `
const fs = await import("node:fs/promises");
const path = await import("node:path");
const BASE = ${JSON.stringify(ctx.baseUrl.replace(/\/$/, ""))};
const OUT_FILE = ${JSON.stringify(toForwardSlash(ctx.outFile))};
const SHOT_DIR = ${JSON.stringify(ctx.screenshotsDir ? toForwardSlash(ctx.screenshotsDir) : null)};
const SELECTORS_JSON = ${JSON.stringify(SELECTORS)};
const CLEAN_STORAGE = ${JSON.stringify(cleanStorage)};
const WAIT_FOR_SHELL = ${JSON.stringify(waitForShell)};
const SHELL_ROOT_SEL = ${JSON.stringify(SELECTORS.shell.root)};

const takeShot = async (page, fileName, shotOpts = {}) => {
  if (!SHOT_DIR) throw new Error("screenshotsDir was not configured in BrowserRunOptions");
  const safeName = String(fileName).replace(/\\\\/g, "/");
  const target = path.posix.join(SHOT_DIR, safeName);
  await fs.mkdir(path.posix.dirname(target), { recursive: true });
  try {
    await page.screenshot({ path: target, ...shotOpts });
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (err?.code !== "EGO_PAGE_UNRESPONSIVE" && !msg.includes("EGO_PAGE_UNRESPONSIVE")) throw err;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await page.screenshot({ path: target, ...shotOpts });
  }
  return target;
};

const task = await taskSpace(${JSON.stringify(ctx.spaceName)});
let page = null;
let scriptError = null;
let userResult = null;
let pageErrors = [];
let consoleMessages = [];
let currentUrl = "";

try {
  page = task.page("p1");
  await page.cdp("Emulation.setDeviceMetricsOverride", {
    width: ${viewport.width},
    height: ${viewport.height},
    deviceScaleFactor: ${viewport.deviceScaleFactor ?? 1},
    mobile: ${Boolean(viewport.mobile)},
  });
  await page.cdp("Emulation.setEmulatedMedia", { features: ${JSON.stringify(features)} });
  ${captureConsole ? 'await page.cdp("egoAutomated.disable");\n  await page.cdp("Runtime.enable");' : ""}

  await page.goto(BASE + "/", { timeout: 25000 });
  await page.waitForLoadState();

  if (CLEAN_STORAGE) {
    await page.evaluate(() => {
      window.localStorage.clear();
      window.sessionStorage.clear();
    });
    await page.reload({ timeout: 25000 });
    await page.waitForLoadState();
  }

  if (WAIT_FOR_SHELL) {
    await page.waitForSelector(SHELL_ROOT_SEL, { state: "visible", timeout: 15000 });
  }

  userResult = await (async () => {
`;
}

function buildPageBootstrapEpilogue(): string {
  return `
  })();
} catch (err) {
  scriptError = {
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  };
} finally {
  if (page) {
    const formatCdpArg = (arg) => {
      if (!arg || typeof arg !== "object") return String(arg ?? "");
      if ("value" in arg && arg.value !== undefined) {
        return typeof arg.value === "string" ? arg.value : arg.value === null ? "null" : String(arg.value);
      }
      if (arg.type === "undefined") return "undefined";
      if (typeof arg.unserializableValue === "string") return arg.unserializableValue;
      if (typeof arg.description === "string") return arg.description;
      return String(arg.type ?? "");
    };
    const evs = await page.events().catch(() => []);
    const allEvents = Array.isArray(evs) ? evs : [];
    const extensionOriginRe = new RegExp("^(chrome|edge|moz)-extension://", "i");
    const extensionContextIds = new Set();
    for (const ev of allEvents) {
      if (ev?.method === "Runtime.executionContextCreated") {
        const ctxInfo = ev.params?.context;
        const origin = typeof ctxInfo?.origin === "string" ? ctxInfo.origin : "";
        if (ctxInfo?.id !== undefined && (ctxInfo?.auxData?.isDefault === false || extensionOriginRe.test(origin))) {
          extensionContextIds.add(ctxInfo.id);
        }
      }
    }
    const isExtensionNoise = (ev, msg) => {
      const details = ev?.params?.exceptionDetails;
      if (ev?.params?.executionContextId !== undefined && extensionContextIds.has(ev.params.executionContextId)) return true;
      if (details?.executionContextId !== undefined && extensionContextIds.has(details.executionContextId)) return true;
      const urls = [
        details?.url,
        ...(Array.isArray(ev?.params?.stackTrace?.callFrames) ? ev.params.stackTrace.callFrames.map((f) => f?.url) : []),
        ...(Array.isArray(details?.stackTrace?.callFrames) ? details.stackTrace.callFrames.map((f) => f?.url) : []),
      ];
      if (urls.some((u) => typeof u === "string" && extensionOriginRe.test(u))) return true;
      if (String(msg ?? "").includes("Could not establish connection. Receiving end does not exist.")) return true;
      return false;
    };
    for (const ev of allEvents) {
      if (!ev || typeof ev !== "object") continue;
      if (ev.method === "Runtime.exceptionThrown") {
        const details = ev.params?.exceptionDetails ?? {};
        const exc = details.exception ?? {};
        const message =
          (typeof exc.description === "string" && exc.description) ||
          (exc.value !== undefined ? String(exc.value) : "") ||
          (typeof details.text === "string" && details.text) ||
          "Uncaught exception";
        if (isExtensionNoise(ev, message)) continue;
        pageErrors.push({
          type: "pageerror",
          level: "error",
          message,
          text: typeof details.text === "string" ? details.text : message,
          method: ev.method,
          timestamp: ev.params?.timestamp,
        });
      } else if (ev.method === "Runtime.consoleAPICalled") {
        const level = typeof ev.params?.type === "string" ? ev.params.type : "log";
        const args = Array.isArray(ev.params?.args) ? ev.params.args : [];
        const text = args.map(formatCdpArg).join(" ");
        const isExt = level === "error" && isExtensionNoise(ev, text);
        const entry = {
          type: "console",
          level,
          text,
          message: text,
          method: ev.method,
          timestamp: ev.params?.timestamp,
        };
        if (!isExt) {
          consoleMessages.push(entry);
          if (level === "error") {
            pageErrors.push(entry);
          }
        }
      } else if (ev.type === "pageerror") {
        pageErrors.push(ev);
      } else if (ev.type === "console") {
        consoleMessages.push(ev);
        if (ev.level === "error") {
          pageErrors.push(ev);
        }
      }
    }
    currentUrl = await page.url().catch(() => "");
  }
  let finishTimer;
  try {
    await Promise.race([
      task.finish({ keep: [] }).catch(() => undefined),
      new Promise((resolve) => {
        finishTimer = setTimeout(resolve, 5000);
        finishTimer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(finishTimer);
  }
}

await fs.writeFile(
  OUT_FILE,
  JSON.stringify(
    {
      ok: scriptError === null,
      error: scriptError,
      result: userResult,
      pageErrors,
      consoleMessages,
      url: currentUrl,
    },
    null,
    2,
  ),
  "utf8",
);
if (scriptError !== null) {
  throw new Error(scriptError.message || "ego-browser script failed");
}
`;
}

function cleanupOrphanedTaskSpace(egoBin: string, spaceName: string): void {
  const cleanupScript = `
    const spaces = await listTaskSpaces();
    for (const s of spaces) {
      if (s && s.name === ${JSON.stringify(spaceName)}) {
        const t = await taskSpace(s.id);
        await t.finish({ keep: [] });
      }
    }
  `;
  try {
    spawnSync(egoBin, ["nodejs", "-e", cleanupScript], {
      cwd: REPO_ROOT,
      stdio: "ignore",
      windowsHide: true,
      timeout: 5000,
    });
  } catch {
    // best-effort cleanup
  }
}

export async function runBrowserScript<T = unknown>(
  opts: BrowserRunOptions,
  buildScript: (ctx: BrowserScriptContext) => string,
): Promise<BrowserRunResult<T>> {
  assertUiBundlePresent();
  if (opts.screenshotsDir) {
    mkdirSync(opts.screenshotsDir, { recursive: true });
  }

  const workDir = mkdtempSync(join(tmpdir(), "crane-e2e-ego-"));
  const scriptPath = join(workDir, "task.mjs");
  const outFile = join(workDir, "result.json");
  const spaceName = `${opts.spacePrefix ?? "crane-e2e"}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

  const ctx: BrowserScriptContext = {
    baseUrl: opts.baseUrl.replace(/\/$/, ""),
    outFile,
    screenshotsDir: opts.screenshotsDir ?? null,
    spaceName,
  };

  try {
    const fullScript = buildScript(ctx);
    writeFileSync(scriptPath, fullScript, "utf8");

    const egoBin = opts.egoBinary ?? process.env.CRANE_EGO_BROWSER ?? "ego-browser";
    const importUrl = pathToFileURL(scriptPath).href;
    const timeoutMs = opts.timeoutMs ?? 90_000;

    const runResult = await new Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
      const child = spawn(egoBin, ["nodejs", "-e", `await import(${JSON.stringify(importUrl)})`], {
        cwd: REPO_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
        if (process.platform === "win32" && child.pid) {
          spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
            stdio: "ignore",
            windowsHide: true,
            timeout: 5000,
          });
        }
      }, timeoutMs);

      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr, timedOut });
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}`, timedOut });
      });
    });

    if (runResult.timedOut) {
      cleanupOrphanedTaskSpace(egoBin, spaceName);
      throw new Error(
        `ego-browser timed out after ${timeoutMs}ms\nstdout: ${runResult.stdout.slice(-1000)}\nstderr: ${runResult.stderr.slice(-1000)}`,
      );
    }

    if (!existsSync(outFile)) {
      cleanupOrphanedTaskSpace(egoBin, spaceName);
      throw new Error(
        `ego-browser exited (${runResult.code}) without writing result JSON.\nstdout: ${runResult.stdout.slice(-1000)}\nstderr: ${runResult.stderr.slice(-1000)}`,
      );
    }

    const parsed = JSON.parse(readFileSync(outFile, "utf8")) as {
      ok: boolean;
      error?: { message?: string; stack?: string } | null;
      result: T;
      pageErrors?: BrowserPageError[];
      consoleMessages?: BrowserPageError[];
      url?: string;
    };

    if (!parsed.ok || runResult.code !== 0) {
      const errMsg = parsed.error?.message ?? `exit code ${runResult.code}`;
      const errDetail =
        parsed.pageErrors && parsed.pageErrors.length > 0
          ? `\npageErrors: ${JSON.stringify(parsed.pageErrors.slice(0, 5))}`
          : "";
      throw new Error(
        `ego-browser execution failed: ${errMsg}${errDetail}\nstdout: ${runResult.stdout.slice(-800)}\nstderr: ${runResult.stderr.slice(-800)}`,
      );
    }

    return {
      result: parsed.result,
      pageErrors: parsed.pageErrors ?? [],
      consoleMessages: parsed.consoleMessages ?? [],
      url: parsed.url ?? "",
      stdout: runResult.stdout,
      stderr: runResult.stderr,
    };
  } finally {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

export async function withCranePage<T = unknown>(
  opts: BrowserRunOptions,
  userBodyJs: string,
): Promise<BrowserRunResult<T>> {
  return runBrowserScript<T>(opts, (ctx) => {
    return `${buildPageBootstrapPrelude(opts, ctx)}\n${userBodyJs}\n${buildPageBootstrapEpilogue()}`;
  });
}
