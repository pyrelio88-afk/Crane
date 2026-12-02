/**
 * 各角色检查函数（src/roles/*）的工具入口：模型在工作流里直接调用，结果是确定性的检查报告，不靠模型自评。
 * 只读工具（risk: read）；文件路径一律限制在角色工作区内。唯一联网的是 research_lookup（risk: net）。
 * 说明文字 ≤320 字符（每次请求都要带上，越短前缀越小），有测试守住。
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve, relative, isAbsolute } from "node:path";
import type { ToolSpec, ToolContext } from "../types.ts";
import { execFileSync } from "node:child_process";
import { tokenLint, contrastRatio } from "../roles/design.ts";
import { parseReferences, uncitedClaims, numberConflicts, citationVerdict } from "../roles/research.ts";
import { validateShots, alignDurations, estimateVideoCost, qaReport, subtitleIssues, type Shot, type ProbeInfo } from "../roles/video.ts";
import { CRANE_USER_AGENT } from "../version.ts";

/** A path inside the role's workspace, or an error. */
export function inWorkspace(ctx: Pick<ToolContext, "workspace">, p: unknown): string {
  if (typeof p !== "string" || !p.trim()) throw new Error("path required");
  const abs = resolve(ctx.workspace, p), rel = relative(ctx.workspace, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`path outside the workspace: ${p}`);
  return abs;
}
const readJson = (ctx: ToolContext, p: unknown): unknown => JSON.parse(readFileSync(inWorkspace(ctx, p), "utf8"));
const report = (title: string, problems: string[]) => problems.length ? `${title}：未通过（${problems.length} 项）\n- ${problems.join("\n- ")}` : `${title}：通过`;

/** 视频导演 — 校验分镜 shots.json。 */
export const video_check_shots: ToolSpec = {
  name: "video_check_shots",
  description: "Validate a storyboard file (shots.json: id, visual, duration 0–60s, transition) before generating anything. Returns pass or the exact problems.",
  risk: "read",
  parameters: { type: "object", properties: { path: { type: "string", description: "shots.json path in the workspace" }, target_seconds: { type: "number" } }, required: ["path"] },
  async run(args, ctx) {
    const j = readJson(ctx, args.path), errs = validateShots(j);
    // the storyboard must also fit the agreed length (±10%), and every reference image it names must exist
    const shots = shotsOf(j), total = shots.reduce((n, x) => n + (Number(x.duration) || 0), 0), target = Number(args.target_seconds);
    if (target > 0 && Math.abs(total - target) > target * 0.1) errs.push(`分镜合计 ${Math.round(total * 10) / 10} 秒，与约定的 ${target} 秒相差超过 10%`);
    for (const x of shots) for (const ref of Array.isArray(x.refs) ? x.refs : []) { try { readFileSync(inWorkspace(ctx, ref)); } catch { errs.push(`镜头 ${x.id} 引用的参考图不存在：${ref}`); } }
    return report("分镜校验", errs);
  },
};

const shotsOf = (j: unknown): Shot[] => (Array.isArray(j) ? j : (j as { shots?: Shot[] })?.shots ?? []) as Shot[];

/** 视频导演 — 按实测配音毫秒数对齐镜头时长，返回对齐后的 shots JSON（只读，不改文件）。 */
export const video_align_durations: ToolSpec = {
  name: "video_align_durations",
  description: "After generating voice-over, align each shot's duration to the measured voice length (+300ms pad). Input: shots.json path and {shotId: milliseconds}. Returns the aligned shots JSON to write back.",
  risk: "read",
  parameters: { type: "object", properties: { path: { type: "string" }, voice_ms: { type: "object", additionalProperties: { type: "number" } } }, required: ["path", "voice_ms"] },
  async run(args, ctx) { return JSON.stringify({ shots: alignDurations(shotsOf(readJson(ctx, args.path)), (args.voice_ms ?? {}) as Record<string, number>) }, null, 1); },
};

/** 视频导演 — 图生视频前估费，超上限明确要求先问用户。 */
export const video_estimate_cost: ToolSpec = {
  name: "video_estimate_cost",
  description: "Before generating clips, estimate the cost: total shot seconds × price per second × takes. If over max_cost, stop and ask the user before generating.",
  risk: "read",
  parameters: { type: "object", properties: { path: { type: "string" }, price_per_second: { type: "number" }, takes: { type: "integer" }, max_cost: { type: "number" } }, required: ["path", "price_per_second"] },
  async run(args, ctx) {
    // a missing or non-positive price would estimate 0 and wave through any spend — refuse instead
    if (!(Number(args.price_per_second) > 0)) throw new Error("price_per_second must be a positive number (cost per generated second)");
    const { cost, over } = estimateVideoCost(shotsOf(readJson(ctx, args.path)), Number(args.price_per_second), Number(args.takes ?? 1), args.max_cost === undefined ? undefined : Number(args.max_cost));
    return over ? `预计费用 ${cost}，超过上限 ${args.max_cost}：先停下，把费用告诉用户并等确认，不要直接生成。` : `预计费用 ${cost}${args.max_cost !== undefined ? `（上限 ${args.max_cost} 以内）` : ""}`;
  },
};

/** ffprobe -show_format -show_streams 的 JSON → 质检需要的字段。 */
export function probeInfoFrom(j: any): ProbeInfo {
  const v = (j?.streams ?? []).find((s: any) => s.codec_type === "video") ?? {};
  const a = (j?.streams ?? []).find((s: any) => s.codec_type === "audio");
  return { duration: Number(j?.format?.duration ?? v.duration ?? 0), width: Number(v.width ?? 0), height: Number(v.height ?? 0), ...(a ? { audioDuration: Number(a.duration ?? j?.format?.duration ?? 0) } : {}) };
}

/** 数 ffmpeg blackdetect / silencedetect 日志里的黑帧段与静音段。 */
export function countDetections(log: string): { black: number; silent: number } {
  const t = String(log ?? "");
  return { black: (t.match(/black_start:/g) ?? []).length, silent: (t.match(/silence_start:/g) ?? []).length };
}

/** 视频导演 — 成片质检：ffprobe 读出时长 / 分辨率 / 音轨，按分镜与目标尺寸跑 qaReport。 */
export const video_qa: ToolSpec = {
  name: "video_qa",
  description: "Quality-check a rendered video against its storyboard: duration vs shots total (±0.5s), audio/video drift (<100ms), target resolution. Run before telling the user the video is done.",
  risk: "read",
  parameters: { type: "object", properties: { video: { type: "string" }, shots: { type: "string" }, width: { type: "integer" }, height: { type: "integer" }, deep: { type: "boolean", description: "also scan for black frames and silences (slower)" } }, required: ["video", "shots", "width", "height"] },
  async run(args, ctx) {
    let j: unknown;
    try { j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", inWorkspace(ctx, args.video)], { encoding: "utf8", timeout: 20_000 })); }
    catch (e) { throw new Error(`ffprobe failed (is ffmpeg installed?): ${(e as Error).message.split("\n")[0]}`); }
    const info = probeInfoFrom(j);
    if (args.deep === true) {
      // deep check scans the whole file for black frames (≥0.5s) and silences (≥1s, -50dB)
      try {
        execFileSync("ffmpeg", ["-hide_banner", "-nostats", "-i", inWorkspace(ctx, args.video), "-vf", "blackdetect=d=0.5", "-af", "silencedetect=n=-50dB:d=1", "-f", "null", "-"], { encoding: "utf8", timeout: 120_000, stdio: ["ignore", "ignore", "pipe"] });
      } catch (e) { const err = (e as { stderr?: string }).stderr ?? ""; if (!/black_start|silence_start|Output/.test(err)) throw new Error(`ffmpeg deep check failed: ${(e as Error).message.split("\n")[0]}`); Object.assign(info, (({ black, silent }) => ({ blackSegments: black, silentSegments: silent }))(countDetections(err))); }
    }
    return report("成片质检", qaReport(info, shotsOf(readJson(ctx, args.shots)), { width: Number(args.width), height: Number(args.height) }));
  },
};

/** .srt → 每条字幕的文字与显示秒数。 */
export function parseSrt(srt: string): { text: string; seconds: number }[] {
  const t = (h: string) => { const m = /(\d+):(\d+):(\d+)[,.](\d+)/.exec(h); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000 : 0; };
  return String(srt ?? "").replace(/\r/g, "").split(/\n\s*\n/).map((b) => {
    const ls = b.trim().split("\n"), i = ls.findIndex((l) => l.includes("-->"));
    if (i < 0) return null;
    const [a, z] = ls[i].split("-->");
    return { text: ls.slice(i + 1).join(""), seconds: Math.round((t(z) - t(a)) * 1000) / 1000 };
  }).filter((x): x is { text: string; seconds: number } => !!x && !!x.text);
}

/** 视频导演 — 字幕检查：读 .srt，按画面宽与字号查行数越界和读不完。 */
export const video_subtitle_check: ToolSpec = {
  name: "video_subtitle_check",
  description: "Check an .srt subtitle file against the frame: lines over max_lines at this width/font, or cues shown too briefly to read (<0.12s per character).",
  risk: "read",
  parameters: { type: "object", properties: { path: { type: "string" }, width: { type: "integer" }, font_px: { type: "integer" }, max_lines: { type: "integer" } }, required: ["path", "width", "font_px"] },
  async run(args, ctx) { return report("字幕检查", subtitleIssues(parseSrt(readFileSync(inWorkspace(ctx, args.path), "utf8")), Number(args.width), Number(args.font_px), Number(args.max_lines ?? 2))); },
};

/** 设计师 — 对工作区里的 CSS 文件跑 token 门禁（硬编码颜色 / 裸 px）。 */
export const design_token_lint: ToolSpec = {
  name: "design_token_lint",
  description: "Lint CSS files against the design tokens: list hard-coded colours (#hex, rgb, hsl) and raw px sizes outside token definitions. Run on every stylesheet you changed before showing the design.",
  risk: "read",
  parameters: { type: "object", properties: { paths: { type: "array", items: { type: "string" } }, dir: { type: "string", description: "lint every .css under this folder instead" } } },
  async run(args, ctx) {
    // "dir" lints every stylesheet under a folder (up to 40), so the designer cannot skip one it forgot it changed
    let paths = Array.isArray(args.paths) ? args.paths.slice(0, 40) : [];
    if (typeof args.dir === "string" && args.dir) {
      const root = inWorkspace(ctx, args.dir);
      paths = (readdirSync(root, { recursive: true }) as string[]).filter((f) => /\.(css|scss|less)$/.test(f) && !/node_modules/.test(f)).slice(0, 40).map((f) => relative(ctx.workspace, resolve(root, f)).replace(/\\/g, "/"));
    }
    return report("设计 token 检查", paths.flatMap((p) => tokenLint(readFileSync(inWorkspace(ctx, p), "utf8"), String(p))));
  },
};

/** 设计师 — WCAG 对比度检查（前景 / 背景色值对，正文 ≥4.5，大字 ≥3）。 */
export const design_contrast: ToolSpec = {
  name: "design_contrast",
  description: "Check WCAG contrast for colour pairs (hex). Body text needs ≥4.5:1, large text and UI graphics ≥3:1. Pass every text/background pair you used.",
  risk: "read",
  parameters: { type: "object", properties: { pairs: { type: "array", items: { type: "object", properties: { fg: { type: "string" }, bg: { type: "string" }, large: { type: "boolean" } }, required: ["fg", "bg"] } } }, required: ["pairs"] },
  async run(args) {
    const pairs = (Array.isArray(args.pairs) ? args.pairs : []).slice(0, 60) as { fg: string; bg: string; large?: boolean }[];
    const bad = pairs.filter((p) => /^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(p.fg) && /^#?[0-9a-f]{3}([0-9a-f]{3})?$/i.test(p.bg)).map((p) => ({ ...p, r: contrastRatio(p.fg, p.bg) })).filter((p) => p.r < (p.large ? 3 : 4.5));
    return report("对比度检查", bad.map((p) => `${p.fg} on ${p.bg} = ${p.r}:1，需 ≥ ${p.large ? 3 : 4.5}:1`));
  },
};

const textArg = (ctx: ToolContext, a: Record<string, unknown>): string => typeof a.path === "string" && a.path ? readFileSync(inWorkspace(ctx, a.path), "utf8") : String(a.text ?? "");

/** 研究员 — 从稿件里抽出全部 DOI 与 arXiv 编号，作为逐条核验的清单。 */
export const research_refs: ToolSpec = {
  name: "research_refs",
  description: "List every DOI and arXiv id in a draft (file path or text), deduplicated. Verify each one with research_lookup before the draft goes out.",
  risk: "read",
  parameters: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } } },
  async run(args, ctx) { const r = parseReferences(textArg(ctx, args)); return `DOI ${r.dois.length} 个：${r.dois.join("，") || "无"}\narXiv ${r.arxiv.length} 个：${r.arxiv.join("，") || "无"}`; },
};

const LOOKUP_CACHE = new Map<string, { found: string | null; src: string }>();

/** 研究员 — 逐条查证引用：DOI 走 CrossRef，arXiv 走 arXiv API，按标题相似度给通过 / 警告 / 失败。查不到 ≠ 编造，但必须标出。 */
export const research_lookup: ToolSpec = {
  name: "research_lookup",
  description: "Verify one reference: give a DOI or an arXiv id and the paper title as cited (the title, not the sentence citing it). Looks it up (CrossRef / arXiv) and returns pass / warn / fail with the title found. Fail means the id does not exist or points to another paper.",
  risk: "net",
  parameters: { type: "object", properties: { doi: { type: "string" }, arxiv: { type: "string" }, title: { type: "string" } }, required: ["title"] },
  async run(args) {
    const claimed = String(args.title ?? "");
    // one lookup per id per process — a draft cites the same paper many times; no repeated network round-trips
    const key = typeof args.doi === "string" && args.doi ? `doi:${args.doi.toLowerCase()}` : typeof args.arxiv === "string" && args.arxiv ? `arxiv:${args.arxiv}` : "";
    const hit = key ? LOOKUP_CACHE.get(key) : undefined;
    if (hit) { const v = citationVerdict(claimed, hit.found); return `${v === "pass" ? "通过" : v === "warn" ? "警告" : "失败"}（${hit.src}，缓存）：${hit.found ? `查到「${hit.found}」` : "查无此条"}`; }
    let found: string | null = null, src = "";
    try {
      if (typeof args.doi === "string" && args.doi) {
        src = "CrossRef";
        const r = await fetch(`https://api.crossref.org/works/${encodeURIComponent(args.doi)}`, { headers: { "user-agent": `${CRANE_USER_AGENT} (research check)` }, signal: AbortSignal.timeout(15_000) });
        if (r.ok) { const j: any = await r.json(); found = (j?.message?.title ?? [])[0] ?? null; }
        // CrossRef only knows CrossRef DOIs. arXiv (10.48550), Zenodo and many datasets are DataCite DOIs — ask DataCite
        // before calling the reference missing, otherwise real papers are reported as fabricated.
        if (!found) {
          const d = await fetch(`https://api.datacite.org/dois/${encodeURIComponent(args.doi)}`, { signal: AbortSignal.timeout(15_000) });
          if (d.ok) { const j: any = await d.json(); const t = j?.data?.attributes?.titles?.[0]?.title; if (t) { found = String(t); src = "DataCite"; } }
        }
      } else if (typeof args.arxiv === "string" && args.arxiv) {
        src = "arXiv";
        const r = await fetch(`https://export.arxiv.org/api/query?id_list=${encodeURIComponent(args.arxiv)}`, { signal: AbortSignal.timeout(15_000) });
        if (r.ok) { const x = await r.text(); const m = /<entry>[\s\S]*?<title>([\s\S]*?)<\/title>/.exec(x); found = m ? m[1].replace(/\s+/g, " ").trim() : null; }
      } else throw new Error("give doi or arxiv");
    } catch (e) { if ((e as Error).message === "give doi or arxiv") throw e; return `查证失败（${src} 无法访问：${(e as Error).message}），本条记为「警告」，需人工确认`; }
    if (key) { if (LOOKUP_CACHE.size > 500) LOOKUP_CACHE.clear(); LOOKUP_CACHE.set(key, { found, src }); }
    let v = citationVerdict(claimed, found);
    // the model sometimes passes the citing sentence instead of the paper title; a real paper was then reported as
    // fabricated. A found record against a sentence-like "title" is a warning to compare, never a fail.
    if (v === "fail" && found && (claimed.length > 60 || /[，。；：、]/.test(claimed))) return `警告（${src}）：查到「${found}」，但传入的 title 像一句正文而不是论文标题；请用论文标题重新核对`;
    return `${v === "pass" ? "通过" : v === "warn" ? "警告" : "失败"}（${src}）：${found ? `查到「${found}」` : "查无此条"}`;
  },
};

/** 研究员 — 交稿前的客观检查：结论性句子要有引用（未引用 >10% 不通过），同一指标前后数值要一致。 */
export const research_claims: ToolSpec = {
  name: "research_claims",
  description: "Objective pre-submission check of a draft: sentences with numbers or conclusions must carry a citation (fails above 10% uncited), and the same metric must not take two different values. Run before handing a research draft to the user.",
  risk: "read",
  parameters: { type: "object", properties: { path: { type: "string" }, text: { type: "string" } } },
  async run(args, ctx) {
    const t = textArg(ctx, args), u = uncitedClaims(t), n = numberConflicts(t);
    const problems = [...(u.pass ? [] : [`未引用的论断占 ${Math.round(u.share * 100)}%（上限 10%）`]), ...u.uncited.slice(0, 15).map((s) => `未引用：${s}`), ...n.map((c) => `数值不一致：${c}`)];
    return report("论断与数字检查", problems);
  },
};

export const ROLE_CHECK_TOOLS: Record<string, ToolSpec> = { video_check_shots, video_align_durations, video_estimate_cost, video_qa, video_subtitle_check, design_token_lint, design_contrast, research_refs, research_lookup, research_claims };
