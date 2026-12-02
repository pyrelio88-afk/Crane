import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { writeJsonAtomic } from "./fs/atomic.ts";
import type { EgoSpace, ToolEgoSpaces } from "./types/ego.ts";

/**
 * ego lite integration (https://github.com/citrolabs/ego-lite).
 *
 * Crane is a local, unsandboxed harness, so it can run `ego-browser` on the host directly —
 * the "host execution" ego lite's custom-harness guide asks for. On top of the raw CLI we keep:
 *  - status: is the app/CLI installed, which version, is the shared `ego-browser` skill present
 *    under ~/.agents/skills (Crane's skill scanner already reads that directory);
 *  - one Space per conversation: every (role, session) gets a stable Space name, and the numeric
 *    Space id ego prints is remembered so the next call resumes the same Space instead of opening
 *    a new one (ego's docs: "Resume with the numeric ID instead of creating another Space");
 *  - hand-off: when a script calls `task.handOff()`, the conversation shows a "your turn in
 *    ego lite" card; the user finishes the login/verification there and tells the role to go on.
 */

export interface EgoStatus {
  installed: boolean;
  bin?: string;
  version?: string;
  skill: boolean;            // ~/.agents/skills/ego-browser/SKILL.md present
  platform: NodeJS.Platform;
  supported: boolean;        // ego lite ships for macOS and Windows
  download: string;
}

export const EGO_DOWNLOAD = "https://github.com/citrolabs/ego-lite";

export function egoBin(): string {
  return process.env.CRANE_EGO_BROWSER || "ego-browser";
}

export function egoCommand(bin: string, args: string[]) {
  return /\.(?:mjs|cjs|js)$/i.test(bin)
    ? { command: process.execPath, args: [bin, ...args] }
    : { command: bin, args };
}

let cache: { at: number; bin: string; userHome: string; s: EgoStatus } | undefined;
export function resetEgoStatus() { cache = undefined; }

export function egoStatus(userHome = homedir(), maxAgeMs = 30_000): EgoStatus {
  const bin = egoBin();
  if (cache && cache.bin === bin && cache.userHome === userHome && Date.now() - cache.at < maxAgeMs) return cache.s;
  const cmd = egoCommand(bin, ["--version"]);
  const probe = spawnSync(cmd.command, cmd.args, { encoding: "utf8", timeout: 5000, windowsHide: true });
  const installed = !probe.error && probe.status === 0;
  const version = installed ? (/(\d+\.\d+(?:\.\d+){0,2})/.exec(`${probe.stdout ?? ""} ${probe.stderr ?? ""}`)?.[1]) : undefined;
  const s: EgoStatus = {
    installed, bin: installed ? bin : undefined, version,
    skill: existsSync(join(userHome, ".agents", "skills", "ego-browser", "SKILL.md")),
    platform: process.platform,
    supported: process.platform === "darwin" || process.platform === "win32",
    download: EGO_DOWNLOAD,
  };
  cache = { at: Date.now(), bin, userHome, s };
  return s;
}

/** A readable, stable Space name for one conversation, e.g. "Crane · 码匠 · 3f9a". */
export function spaceName(roleName: string, sessionId: string): string {
  return `Crane · ${roleName} · ${sessionId.replace(/[^a-z0-9]/gi, "").slice(-4) || "main"}`;
}

/** Facts ego-browser printed that are worth remembering about the Space. */
export function parseEgoOutput(out: string): { spaceId?: number; url?: string; title?: string; pages: string[]; handoff: boolean; finished: boolean } {
  const num = /\b(?:taskSpaceId|spaceId)['"]?\s*[:=]\s*(\d+)/.exec(out) ?? /taskSpace\((\d+)\)/.exec(out);
  const url = [...out.matchAll(/\burl['"]?\s*[:=]\s*['"]?(https?:\/\/[^\s'",}]+)/g)].pop()?.[1];
  const title = [...out.matchAll(/\btitle['"]?\s*[:=]\s*['"]([^'"\n]{1,160})['"]/g)].pop()?.[1];
  const pages = [...new Set([...out.matchAll(/\bpage['"]?\s*[:=]\s*['"](p\d+)['"]/g)].map((m) => m[1]))];
  return {
    spaceId: num ? Number(num[1]) : undefined, url, title, pages,
    handoff: /handOff\(\)|handed? (?:control )?(?:off|over) to the user|\[ego-browser[^\]]*hand-?off/i.test(out),
    finished: /task\.finish\(|\bfinished\b.*\bspace\b/i.test(out),
  };
}

/** Per-conversation Space records, persisted under <home>/state/ego-spaces.json. */
export class EgoSpaces implements ToolEgoSpaces {
  private file: string;
  constructor(home: string) { this.file = join(home, "state", "ego-spaces.json"); }

  private read(): Record<string, EgoSpace> {
    try { return JSON.parse(readFileSync(this.file, "utf8")).spaces ?? {}; } catch { return {}; }
  }
  private write(all: Record<string, EgoSpace>) {
    mkdirSync(dirname(this.file), { recursive: true });
    writeJsonAtomic(this.file, { note: "ego lite Spaces used by Crane conversations", spaces: all });
  }
  get(key: string): EgoSpace | undefined { return this.read()[key]; }
  list(): EgoSpace[] { return Object.values(this.read()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }

  /** Record one ego-browser call for a conversation. */
  note(key: string, name: string, script: string, out: string): EgoSpace {
    const all = this.read();
    const p = parseEgoOutput(`${script}\n${out}`);
    const prev = all[key];
    const fromOut = parseEgoOutput(out);
    const next: EgoSpace = {
      key, name,
      spaceId: fromOut.spaceId ?? prev?.spaceId ?? p.spaceId,
      pages: [...new Set([...(prev?.pages ?? []), ...fromOut.pages])],
      url: fromOut.url ?? prev?.url, title: fromOut.title ?? prev?.title,
      handoff: p.handoff && !fromOut.finished,
      finished: fromOut.finished || /task\.finish\(/.test(script),
      calls: (prev?.calls ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    if (next.finished) { next.handoff = false; }
    all[key] = next;
    this.write(all);
    return next;
  }
  /** The user finished the step in ego lite. */
  resume(key: string): EgoSpace | undefined {
    const all = this.read();
    if (!all[key]) return undefined;
    all[key].handoff = false; all[key].updatedAt = new Date().toISOString();
    this.write(all);
    return all[key];
  }
  forget(key: string) { const all = this.read(); delete all[key]; this.write(all); }
}
