import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";

const PRESERVED_OS_VARS = [
  "SystemRoot",
  "WINDIR",
  "PATH",
  "PATHEXT",
  "ComSpec",
  "TEMP",
  "TMP",
  "TMPDIR",
  "ProgramFiles",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "LANG",
  "LC_ALL",
  "TZ",
] as const;

export interface Sandbox {
  readonly root: string;
  readonly craneHome: string;
  readonly userHome: string;
  readonly appData: string;
  readonly localAppData: string;
  readonly xdgConfig: string;
  readonly xdgData: string;
  readonly xdgCache: string;
  readonly magpieDir: string;
  readonly botarkDir: string;
  readonly env: Record<string, string>;
  childEnv(extra?: Record<string, string | undefined>): Record<string, string>;
  cleanup(): Promise<void>;
}

function readEnvCaseInsensitive(name: string, source: NodeJS.ProcessEnv): string | undefined {
  if (source[name] !== undefined) return source[name];
  if (process.platform !== "win32") return undefined;
  const upper = name.toUpperCase();
  for (const [k, v] of Object.entries(source)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

function sanitizeLabel(label: string): string {
  const cleaned = label.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 32) : "run";
}

export function createSandbox(label = "run"): Sandbox {
  const safeLabel = sanitizeLabel(label);
  const root = mkdtempSync(join(tmpdir(), `crane-e2e-${safeLabel}-`));
  const craneHome = join(root, "crane-home");
  const userHome = join(root, "user-home");
  const appData = join(userHome, "AppData", "Roaming");
  const localAppData = join(userHome, "AppData", "Local");
  const xdgConfig = join(userHome, ".config");
  const xdgData = join(userHome, ".local", "share");
  const xdgCache = join(userHome, ".cache");
  const magpieDir = join(root, "isolated-magpie");
  const botarkDir = join(root, "isolated-botark");

  for (const dir of [craneHome, userHome, appData, localAppData, xdgConfig, xdgData, xdgCache, magpieDir]) {
    mkdirSync(dir, { recursive: true });
  }

  const baseEnv: Record<string, string> = {};
  const seenKeys = new Set<string>();
  for (const key of PRESERVED_OS_VARS) {
    const dedupeKey = process.platform === "win32" ? key.toUpperCase() : key;
    if (seenKeys.has(dedupeKey)) continue;
    const val = readEnvCaseInsensitive(key, process.env);
    if (val !== undefined) {
      seenKeys.add(dedupeKey);
      baseEnv[key] = val;
    }
  }

  if (process.platform === "win32") {
    const parsed = parse(userHome);
    if (parsed.root.length >= 2 && parsed.root[1] === ":") {
      baseEnv.HOMEDRIVE = parsed.root.slice(0, 2);
      baseEnv.HOMEPATH = userHome.slice(2);
    }
  }

  const env: Record<string, string> = {
    ...baseEnv,
    CRANE_HOME: craneHome,
    CRANE_USER_HOME: userHome,
    USERPROFILE: userHome,
    HOME: userHome,
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    CRANE_MAGPIE_CONFIG_DIR: magpieDir,
    CRANE_MAGPIE_DATA_DIR: magpieDir,
    CRANE_BOTARK_DIR: botarkDir,
    CRANE_NO_TERMINAL: "1",
    NO_COLOR: "1",
  };

  const childEnv = (extra?: Record<string, string | undefined>): Record<string, string> => {
    const merged: Record<string, string> = { ...env };
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (process.platform === "win32") {
          const upper = k.toUpperCase();
          for (const existingKey of Object.keys(merged)) {
            if (existingKey.toUpperCase() === upper && existingKey !== k) {
              delete merged[existingKey];
            }
          }
        }
        if (v === undefined) delete merged[k];
        else merged[k] = v;
      }
    }
    return merged;
  };

  const cleanup = async (): Promise<void> => {
    const delays = [0, 100, 200, 400, 600, 800];
    let lastErr: unknown;
    for (let attempt = 0; attempt < delays.length; attempt++) {
      if (delays[attempt] > 0) {
        await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
      }
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
        return;
      } catch (err: unknown) {
        const code = typeof err === "object" && err !== null && "code" in err ? (err as { code?: string }).code : undefined;
        if (code === "ENOENT") return;
        lastErr = err;
        if (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY") {
          throw err;
        }
      }
    }
    if (lastErr) throw lastErr;
  };

  return {
    root,
    craneHome,
    userHome,
    appData,
    localAppData,
    xdgConfig,
    xdgData,
    xdgCache,
    magpieDir,
    botarkDir,
    env,
    childEnv,
    cleanup,
  };
}
