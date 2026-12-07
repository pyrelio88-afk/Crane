import { randomBytes, randomUUID, createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep, isAbsolute } from "node:path";
import type { AccountPool } from "./accounts.ts";
import type { NetPolicy } from "./security/net.ts";
import { assertEgress, assertPublicUrl } from "./security/net.ts";
import { writeJsonAtomic } from "./fs/atomic.ts";
import {
  buildSubtitles,
  concatMp4Buffers,
  dashscopeImageSize,
  fastStartMp4,
  findFfmpeg,
  formatSrt,
  formatVtt,
  generateKenBurnsClipWithFfmpeg,
  inspectMp4,
  mixWavAudio,
  optimizeMp4WithFfmpeg,
  platformDimensions,
  probeMediaWithFfmpeg,
  renderTimelineWithFfmpeg,
  synthesizeAmbientWav,
  writeBinaryAsset,
  writeTextAsset,
  type RenderShotInput,
} from "./video-media.ts";

const ROOT = ".crane/video";
const MAX_PROMPT = 4_000;
const MAX_PROJECTS = 100;
const MAX_JOBS = 500;
const MAX_ASSET_BYTES = 250 * 1024 * 1024;
const TERMINAL = new Set(["SUCCEEDED", "FAILED", "CANCELED", "CANCELLED"]);
const IMAGE_MODELS = new Set(["wan2.6-t2i", "wan2.6-image"]);
const VIDEO_MODELS = new Set(["wan2.7-t2v", "wan2.7-i2v"]);

export type StylePreset = "short-drama" | "anime" | "cartoon" | "general-story" | "promo";
export type PlatformPreset = "douyin" | "tiktok" | "reels" | "shorts" | "bilibili" | "youtube" | "xiaohongshu" | "instagram" | "general";

export interface VideoCharacter {
  id: string;
  name: string;
  appearance: string;
  wardrobe: string;
  voiceTone?: string;
  referenceAssetId?: string;
}

export interface VideoStyleGuide {
  preset: StylePreset;
  platform: PlatformPreset;
  aspectRatio: "9:16" | "16:9" | "3:4" | "1:1" | "4:3";
  resolution: "720P" | "1080P";
  fps: number;
  language: string;
  mood: "warm" | "tense" | "bright" | "calm";
  audience?: string;
}

export interface VideoTimelineClip {
  id: string;
  shotId: string;
  assetId?: string;
  startSec: number;
  durationSec: number;
  trimStartSec?: number;
  trimEndSec?: number;
  speed?: number;
  transition?: "cut" | "fade" | "crossfade" | "wipeleft";
  brightness?: number;
  contrast?: number;
  saturation?: number;
  sharpen?: boolean;
}

export interface VideoTimeline {
  clips: VideoTimelineClip[];
  narrationAssetId?: string;
  bgmAssetId?: string;
  mixedAudioAssetId?: string;
  subtitleSrtAssetId?: string;
  subtitleVttAssetId?: string;
  renderAssetId?: string;
  optimizedAssetId?: string;
  narrationGain: number;
  bgmGain: number;
  duckGain: number;
  renderedAt?: number;
  optimizedAt?: number;
}

export interface VideoAsset {
  id: string;
  kind: "image" | "video" | "audio" | "subtitle";
  file: string;
  mime: string;
  size: number;
  sha256: string;
  createdAt: number;
  shotId?: string;
  prompt?: string;
  role?: "keyframe" | "clip" | "narration" | "bgm" | "mix" | "srt" | "vtt" | "composite" | "optimized" | "import";
  provenance?: string;
  /** Provider URL is retained only for an immediate downstream i2i/i2v request; excluded from exports. */
  sourceUrl?: string;
}

export interface VideoShot {
  id: string;
  order: number;
  title: string;
  description: string;
  prompt: string;
  narration?: string;
  caption?: string;
  camera?: string;
  durationSec?: number;
  characterIds?: string[];
  imageAssetId?: string;
  videoAssetId?: string;
}

export interface VideoJob {
  id: string;
  kind: "text-to-image" | "image-to-image" | "text-to-video" | "image-to-video" | "audio-synthesis";
  model: string;
  prompt: string;
  status: string;
  taskId?: string;
  shotId?: string;
  assetId?: string;
  error?: string;
  createdAt: number;
  updatedAt: number;
}

export interface VideoDiagnostics {
  analyzedAt: number;
  assetId: string;
  ffmpegAvailable: boolean;
  container: ReturnType<typeof inspectMp4>;
  probe: Awaited<ReturnType<typeof probeMediaWithFfmpeg>> | null;
  recommendations: string[];
}

export interface VideoProject {
  version: 1;
  id: string;
  title: string;
  brief: string;
  status: "draft" | "generating" | "editing" | "review" | "approved" | "exported";
  createdAt: number;
  updatedAt: number;
  style?: VideoStyleGuide;
  characters?: VideoCharacter[];
  timeline?: VideoTimeline;
  diagnostics?: VideoDiagnostics;
  shots: VideoShot[];
  assets: VideoAsset[];
  jobs: VideoJob[];
  review?: { status: "pending" | "approved" | "changes-requested"; notes: string; at: number; assetId?: string };
  export?: { file: string; sha256: string; bytes: number; at: number; srtFile?: string; vttFile?: string; edlFile?: string };
}

interface Credentials { key: string; region: "cn" | "intl" }
export interface VideoContext {
  roleId: string;
  workspace: string;
  pool: AccountPool;
  signal?: AbortSignal;
  net?: NetPolicy;
}

function id() { return randomUUID(); }
function safeId(value: unknown, label: string) {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value))
    throw new Error(`${label} must be a valid project/shot id`);
  return value;
}
function text(value: unknown, label: string, max: number, required = true): string {
  if (typeof value !== "string" || value.length > max || (required && !value.trim()) || value.includes("\0"))
    throw new Error(`${label} must be ${required ? "a non-empty " : "a "}string of at most ${max} characters`);
  return value.trim();
}
function slug(value: string) {
  return value.normalize("NFKD").replace(/[^a-zA-Z0-9\u4e00-\u9fff]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "crane-video";
}
function clamp(n: unknown, min: number, max: number, fallback: number) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.max(min, Math.min(max, v)) : fallback;
}

/** All project and generated media paths remain below the role workspace; reject symlink traversal. */
function inside(workspace: string, path: string) {
  const root = resolve(workspace), abs = resolve(root, path), rel = relative(root, abs);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("video path escapes the role workspace");
  let at = root;
  for (const segment of rel.split(sep)) {
    at = join(at, segment);
    const st = lstatSync(at, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw new Error("video path traverses a symbolic link");
  }
  return abs;
}
function projectDir(workspace: string, projectId: string) { return inside(workspace, `${ROOT}/projects/${safeId(projectId, "projectId")}`); }
function projectFile(workspace: string, projectId: string) { return join(projectDir(workspace, projectId), "project.json"); }
function assetFullPath(workspace: string, project: VideoProject, asset: VideoAsset) {
  return inside(workspace, `${ROOT}/projects/${project.id}/${asset.file}`);
}
function saveProject(workspace: string, project: VideoProject) {
  project.updatedAt = Date.now();
  writeJsonAtomic(projectFile(workspace, project.id), project);
}
function loadProject(workspace: string, projectId: string): VideoProject {
  const path = projectFile(workspace, projectId);
  let project: any;
  try { project = JSON.parse(readFileSync(path, "utf8")); } catch { throw Object.assign(new Error("video project not found"), { status: 404 }); }
  if (project?.version !== 1 || project.id !== projectId || !Array.isArray(project.shots) || !Array.isArray(project.assets) || !Array.isArray(project.jobs))
    throw new Error("video project file is invalid");
  return project as VideoProject;
}

function defaultTimeline(project: VideoProject): VideoTimeline {
  const clips: VideoTimelineClip[] = project.timeline?.clips?.length
    ? project.timeline.clips
    : project.shots.map((s, idx) => ({
        id: `tl_${idx + 1}`,
        shotId: s.id,
        assetId: s.videoAssetId || s.imageAssetId,
        startSec: 0,
        durationSec: clamp(s.durationSec, 1, 30, 5),
        speed: 1,
        transition: idx === 0 ? "fade" : "crossfade",
      }));
  let cursor = 0;
  for (const c of clips) {
    c.startSec = Math.round(cursor * 100) / 100;
    cursor += clamp(c.durationSec, 0.5, 60, 5) / clamp(c.speed, 0.5, 2.5, 1);
  }
  return {
    narrationGain: 1.0,
    bgmGain: 0.35,
    duckGain: 0.14,
    ...project.timeline,
    clips,
  };
}

/** Infer platform, aspect ratio, style, and shot rhythm from a 1-sentence brief (InkoAI style). */
function parseOneSentenceIntent(prompt: string, args: Record<string, unknown>) {
  const lower = prompt.toLowerCase();
  let platform: PlatformPreset = (args.platform as PlatformPreset) || "general";
  if (platform === "general") {
    if (/抖音|douyin|快手/i.test(prompt)) platform = "douyin";
    else if (/tiktok/i.test(lower)) platform = "tiktok";
    else if (/reels|instagram/i.test(lower)) platform = "reels";
    else if (/shorts/i.test(lower)) platform = "shorts";
    else if (/小红书|xiaohongshu/i.test(prompt)) platform = "xiaohongshu";
    else if (/b站|bilibili/i.test(prompt)) platform = "bilibili";
    else if (/youtube/i.test(lower)) platform = "youtube";
  }
  let aspectRatio: VideoStyleGuide["aspectRatio"] = (args.aspectRatio as VideoStyleGuide["aspectRatio"]) ||
    (/9:16|竖屏|vertical|抖音|douyin|tiktok|reels|shorts/i.test(prompt) ? "9:16"
      : /3:4|小红书/i.test(prompt) ? "3:4"
      : /1:1|方形|square/i.test(prompt) ? "1:1"
      : "16:9");

  let preset: StylePreset = (args.stylePreset as StylePreset) ||
    (/短剧|悬疑|逆袭|反转|drama|thriller/i.test(prompt) ? "short-drama"
      : /动漫|二次元|国漫|日漫|anime|cyberpunk|赛博/i.test(prompt) ? "anime"
      : /卡通|绘本|儿童|3d|pixar|cartoon/i.test(prompt) ? "cartoon"
      : /宣传|带货|种草|测评|广告|promo|product|launch/i.test(prompt) ? "promo"
      : "general-story");

  const mood: VideoStyleGuide["mood"] = /悬疑|紧张|赛博|黑夜|战斗|tense|thriller|dark/i.test(prompt) ? "tense"
    : /欢快|活力|种草|美食|阳光|bright|happy|promo/i.test(prompt) ? "bright"
    : /治愈|微风|安静|日常|calm|serene/i.test(prompt) ? "calm"
    : "warm";

  const secM = /(\d+)\s*(秒|s|sec|seconds)/i.exec(prompt);
  const targetSec = clamp(args.targetDurationSec ?? (secM ? Number(secM[1]) : 20), 8, 60, 20);
  const shotCount = clamp(args.shotCount ?? (targetSec >= 25 ? 5 : 4), 2, 8, 4);
  const isZh = /[\u4e00-\u9fff]/.test(prompt);
  const resolution: "720P" | "1080P" = args.resolution === "1080P" ? "1080P" : "720P";
  return { platform, aspectRatio, preset, mood, targetSec, shotCount, isZh, resolution };
}

function buildStoryboardFromSentence(idea: string, intent: ReturnType<typeof parseOneSentenceIntent>) {
  const styleVisual: Record<StylePreset, string> = {
    "short-drama": "cinematic live-action film still, dramatic key lighting, shallow depth of field, 35mm lens",
    anime: "high-craft Japanese cel anime art, expressive lighting, crisp lineart, Makoto Shinkai atmosphere",
    cartoon: "stylized 3D animated cinema look, tactile materials, vibrant warm palette, global illumination",
    "general-story": "editorial documentary-grade cinematography, natural light, authentic texture, balanced composition",
    promo: "clean commercial studio visual, crisp rim light, hero product framing, high-contrast color grading",
  };
  const anchorCharacter: VideoCharacter = {
    id: "char_lead",
    name: intent.isZh ? "主角（一致性锚点）" : "Lead Character (Consistency Anchor)",
    appearance: intent.isZh
      ? "固定面部特征、发型轮廓与年龄感；与同一主体设定保持跨镜头一致"
      : "Consistent facial structure, hairstyle, and proportions across all shots",
    wardrobe: intent.isZh
      ? "与主题契合的标志性服装与色彩点缀，全片统一"
      : "Signature wardrobe matching the theme, consistent across shots",
    voiceTone: intent.isZh ? "清晰自然、节奏富有情绪张力" : "Clear, expressive, natural cadence",
  };

  const perShot = Math.max(3, Math.round(intent.targetSec / intent.shotCount));
  const arNote = `${intent.aspectRatio} framing`;
  const beatsZh = [
    ["黄金开场 · 强视觉钩子", "推镜头近景开场，瞬间点题", "Slow push-in establishing shot, immediate visual hook"],
    ["核心冲突 / 主体展开", "跟拍中景，呈现关键动作或细节", "Dynamic tracking medium shot revealing main subject & action"],
    ["高潮转折 · 氛围拉满", "环绕或低角度仰拍，光影强化戏剧张力", "Hero low-angle / orbit shot with heightened lighting contrast"],
    ["情绪收束 · 品牌/金句落版", "缓慢拉远定格收尾，留出字幕落版空间", "Gentle pull-back closing frame with clean negative space for title"],
    ["彩蛋/行动引导", "特写细节回扣开场", "Tight close-up callback shot with crisp call-to-action beat"],
  ];
  const beatsEn = [
    ["Opening Hook", "Establish setting and immediate hook in first 2 seconds", "Slow push-in establishing shot, strong hook"],
    ["Story / Subject Beat", "Showcase core character action or subject value", "Tracking medium shot highlighting detail and motion"],
    ["Climax / Visual Peak", "Heightened lighting and dynamic camera motion", "Dramatic orbit / low-angle hero shot"],
    ["Closing Payoff", "Clean visual resolution with caption-safe framing", "Smooth pull-back closing shot with subtitle headroom"],
    ["Final Callback", "Memorable final beat / CTA framing", "Crisp close-up callback shot"],
  ];

  const baseTitle = idea.replace(/[。！!？?,.，]+$/g, "").slice(0, 36) || (intent.isZh ? "AI 视频企划" : "AI Video Plan");
  const cleanTopic = idea.slice(0, 220);
  const shots: Omit<VideoShot, "id" | "order">[] = [];
  for (let i = 0; i < intent.shotCount; i++) {
    const template = (intent.isZh ? beatsZh : beatsEn)[i] ?? (intent.isZh ? beatsZh[2] : beatsEn[2]);
    shots.push({
      title: `${template[0]} (${i + 1})`,
      description: template[1],
      camera: template[2],
      durationSec: perShot,
      characterIds: [anchorCharacter.id],
      narration: i === 0
        ? (intent.isZh ? `开篇聚焦：${cleanTopic}` : `Opening: ${cleanTopic}`)
        : i === intent.shotCount - 1
          ? (intent.isZh ? "故事落幕，精彩未完待续。" : "Complete the arc with a memorable takeaway.")
          : (intent.isZh ? `镜头 ${i + 1} 推进：${template[0]}。` : `Beat ${i + 1}: ${template[0]}.`),
      caption: i === 0 ? cleanTopic.slice(0, 28) : template[0],
      prompt: `${cleanTopic}. Scene ${i + 1} (${template[0]}): ${template[2]}, ${styleVisual[intent.preset]}, ${arNote}, preserve Lead Character consistency (${anchorCharacter.wardrobe}), no distorted hands or garbled text`,
    });
  }

  return {
    title: baseTitle,
    style: {
      preset: intent.preset,
      platform: intent.platform,
      aspectRatio: intent.aspectRatio,
      resolution: intent.resolution,
      fps: 30,
      language: intent.isZh ? "zh-CN" : "en",
      mood: intent.mood,
    } satisfies VideoStyleGuide,
    characters: [anchorCharacter],
    shots,
  };
}

export class VideoStudio {
  private fetchImpl: typeof fetch;
  private validateUrl: (raw: string | URL, policy?: NetPolicy) => Promise<URL>;
  constructor(
    fetchImpl: typeof fetch = fetch,
    validateUrl: (raw: string | URL, policy?: NetPolicy) => Promise<URL> = assertPublicUrl,
  ) {
    this.fetchImpl = fetchImpl;
    this.validateUrl = validateUrl;
  }

  private credentialsOrNull(pool: AccountPool): Credentials | null {
    for (const { cfg } of pool.slots) {
      if (cfg.provider !== "openai" || (cfg.preset !== "qwen-cn" && cfg.preset !== "qwen-intl")) continue;
      try { return { key: pool.resolveKey(cfg), region: cfg.preset === "qwen-intl" ? "intl" : "cn" }; } catch {}
    }
    return null;
  }

  private credentials(pool: AccountPool): Credentials {
    const c = this.credentialsOrNull(pool);
    if (c) return c;
    throw Object.assign(new Error("Add a working official Qwen DashScope API-key preset (qwen-cn or qwen-intl) to this role's account pool to enable Crane Video Studio cloud generation."), { status: 400 });
  }

  private base(region: Credentials["region"]) {
    return region === "intl" ? "https://dashscope-intl.aliyuncs.com/api/v1" : "https://dashscope.aliyuncs.com/api/v1";
  }

  private async api(ctx: VideoContext, method: "GET" | "POST", path: string, body?: unknown) {
    const credentials = this.credentials(ctx.pool);
    const url = `${this.base(credentials.region)}${path}`;
    assertEgress(ctx.net?.egress, url);
    const response = await this.fetchImpl(url, {
      method,
      redirect: "error",
      signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(120_000)]) : AbortSignal.timeout(120_000),
      headers: {
        authorization: `Bearer ${credentials.key}`,
        accept: "application/json",
        ...(body ? { "content-type": "application/json", "x-dashscope-async": "enable" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const raw = await response.text();
    if (raw.length > 1_000_000) throw new Error("DashScope response exceeded 1 MB");
    let data: any;
    try { data = JSON.parse(raw); } catch { data = null; }
    if (!response.ok || !data || data.code) {
      const detail = typeof data?.message === "string" ? data.message : `HTTP ${response.status}`;
      throw Object.assign(new Error(`DashScope request failed: ${detail.replaceAll(credentials.key, "[redacted]").slice(0, 400)}`), { status: response.status || 502 });
    }
    return data;
  }

  async execute(
    tool: "project" | "plan" | "autopilot" | "generate-image" | "edit-image" | "generate-clip" | "generate-audio" | "job-status" | "edit" | "optimize" | "review" | "export",
    args: Record<string, unknown>,
    ctx: VideoContext,
  ): Promise<string> {
    if (ctx.signal?.aborted) throw new Error("video action cancelled");
    switch (tool) {
      case "project": return this.project(args, ctx);
      case "plan": return this.plan(args, ctx);
      case "autopilot": return this.autopilot(args, ctx);
      case "generate-image":
      case "edit-image":
      case "generate-clip":
        return this.generate(tool, args, ctx);
      case "generate-audio": return this.generateAudio(args, ctx);
      case "job-status": return this.jobStatus(args, ctx);
      case "edit": return this.edit(args, ctx);
      case "optimize": return this.optimize(args, ctx);
      case "review": return this.review(args, ctx);
      case "export": return this.export(args, ctx);
      default: throw new Error(`unknown video tool: ${String(tool)}`);
    }
  }

  private createProjectRecord(workspace: string, title: string, brief: string, style?: VideoStyleGuide, characters?: VideoCharacter[]): VideoProject {
    const root = inside(workspace, `${ROOT}/projects`);
    mkdirSync(root, { recursive: true });
    if (readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).length >= MAX_PROJECTS)
      throw new Error("video project limit reached");
    const now = Date.now();
    const project: VideoProject = {
      version: 1,
      id: id(),
      title,
      brief,
      status: "draft",
      createdAt: now,
      updatedAt: now,
      ...(style ? { style } : {}),
      ...(characters ? { characters } : {}),
      shots: [],
      assets: [],
      jobs: [],
    };
    mkdirSync(projectDir(workspace, project.id), { recursive: true });
    saveProject(workspace, project);
    return project;
  }

  private registerLocalAsset(
    workspace: string,
    project: VideoProject,
    opts: {
      kind: VideoAsset["kind"];
      ext: string;
      mime: string;
      bytes: Buffer;
      shotId?: string;
      prompt?: string;
      role?: VideoAsset["role"];
      provenance?: string;
    },
  ): VideoAsset {
    const aid = `a_${randomBytes(8).toString("hex")}`;
    const file = `assets/${aid}${opts.ext}`;
    const target = inside(workspace, `${ROOT}/projects/${project.id}/${file}`);
    writeBinaryAsset(target, opts.bytes);
    const asset: VideoAsset = {
      id: aid,
      kind: opts.kind,
      file,
      mime: opts.mime,
      size: opts.bytes.length,
      sha256: createHash("sha256").update(opts.bytes).digest("hex"),
      createdAt: Date.now(),
      ...(opts.shotId ? { shotId: opts.shotId } : {}),
      ...(opts.prompt ? { prompt: opts.prompt } : {}),
      ...(opts.role ? { role: opts.role } : {}),
      ...(opts.provenance ? { provenance: opts.provenance } : {}),
    };
    project.assets.push(asset);
    return asset;
  }

  private project(args: Record<string, unknown>, ctx: VideoContext) {
    const action = text(args.action, "action", 32);
    if (action === "list") {
      const root = inside(ctx.workspace, `${ROOT}/projects`);
      if (!existsSync(root)) return "No video projects yet.";
      return readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()).slice(0, MAX_PROJECTS)
        .map((e) => {
          try {
            const p = loadProject(ctx.workspace, e.name);
            return `${p.id}\t${p.status}\t${p.title}\t${p.shots.length} shot(s), ${p.assets.length} asset(s)`;
          } catch { return undefined; }
        }).filter(Boolean).join("\n") || "No video projects yet.";
    }
    if (action === "create") {
      const title = text(args.title, "title", 160), brief = text(args.brief, "brief", MAX_PROMPT);
      const project = this.createProjectRecord(ctx.workspace, title, brief);
      return `VIDEO_PROJECT ${project.id}\nCreated video project ${project.id}: ${title}. Brief saved. Before paid generation, confirm the user-approved concept and use the project's evidence/tools. Add shots with action=add_shot.`;
    }
    const project = loadProject(ctx.workspace, safeId(args.projectId, "projectId"));
    if (action === "get") return JSON.stringify(this.publicProject(project), null, 2);

    if (action === "add_shot") {
      if (project.shots.length >= 100) throw new Error("project shot limit reached (100)");
      const shot: VideoShot = {
        id: id(),
        order: project.shots.length + 1,
        title: text(args.shotTitle, "shotTitle", 160),
        description: args.description === undefined ? "" : text(args.description, "description", MAX_PROMPT, false),
        prompt: text(args.prompt, "prompt", MAX_PROMPT),
        ...(args.narration === undefined ? {} : { narration: text(args.narration, "narration", 1_000, false) }),
        ...(args.caption === undefined ? {} : { caption: text(args.caption, "caption", 400, false) }),
        ...(args.camera === undefined ? {} : { camera: text(args.camera, "camera", 200, false) }),
        ...(args.durationSec === undefined ? {} : { durationSec: clamp(args.durationSec, 1, 30, 5) }),
      };
      project.shots.push(shot);
      saveProject(ctx.workspace, project);
      return `Added shot ${shot.id} (#${shot.order}).`;
    }

    if (action === "update_shot") {
      const shot = project.shots.find((s) => s.id === safeId(args.shotId, "shotId"));
      if (!shot) throw Object.assign(new Error("shot not found in project"), { status: 404 });
      if (args.shotTitle !== undefined) shot.title = text(args.shotTitle, "shotTitle", 160);
      if (args.description !== undefined) shot.description = text(args.description, "description", MAX_PROMPT, false);
      if (args.prompt !== undefined) shot.prompt = text(args.prompt, "prompt", MAX_PROMPT);
      if (args.narration !== undefined) shot.narration = text(args.narration, "narration", 1_000, false);
      if (args.caption !== undefined) shot.caption = text(args.caption, "caption", 400, false);
      if (args.camera !== undefined) shot.camera = text(args.camera, "camera", 200, false);
      if (args.durationSec !== undefined) shot.durationSec = clamp(args.durationSec, 1, 30, shot.durationSec ?? 5);
      saveProject(ctx.workspace, project);
      return `Updated shot ${shot.id} (#${shot.order}).`;
    }

    if (action === "remove_shot") {
      const sid = safeId(args.shotId, "shotId");
      const before = project.shots.length;
      project.shots = project.shots.filter((s) => s.id !== sid);
      if (project.shots.length === before) throw Object.assign(new Error("shot not found in project"), { status: 404 });
      project.shots.forEach((s, i) => { s.order = i + 1; });
      if (project.timeline) project.timeline.clips = project.timeline.clips.filter((c) => c.shotId !== sid);
      saveProject(ctx.workspace, project);
      return `Removed shot ${sid}; ${project.shots.length} shot(s) remain.`;
    }

    if (action === "reorder_shots") {
      if (!Array.isArray(args.shotIds)) throw new Error("shotIds array is required");
      const map = new Map(project.shots.map((s) => [s.id, s]));
      const next: VideoShot[] = [];
      for (const rawId of args.shotIds) {
        const sid = safeId(rawId, "shotId");
        const s = map.get(sid);
        if (s && !next.includes(s)) next.push(s);
      }
      for (const s of project.shots) if (!next.includes(s)) next.push(s);
      next.forEach((s, i) => { s.order = i + 1; });
      project.shots = next;
      saveProject(ctx.workspace, project);
      return `Reordered ${project.shots.length} shot(s).`;
    }

    if (action === "set_brief") {
      project.brief = text(args.brief, "brief", MAX_PROMPT);
      if (args.title !== undefined) project.title = text(args.title, "title", 160);
      saveProject(ctx.workspace, project);
      return "Updated project brief.";
    }

    if (action === "set_style") {
      const cur: VideoStyleGuide = project.style ?? { preset: "general-story", platform: "general", aspectRatio: "16:9", resolution: "720P", fps: 30, language: "zh-CN", mood: "warm" };
      if (args.stylePreset) cur.preset = args.stylePreset as StylePreset;
      if (args.platform) cur.platform = args.platform as PlatformPreset;
      if (args.aspectRatio) cur.aspectRatio = args.aspectRatio as VideoStyleGuide["aspectRatio"];
      if (args.resolution) cur.resolution = args.resolution as VideoStyleGuide["resolution"];
      if (args.mood) cur.mood = args.mood as VideoStyleGuide["mood"];
      if (args.language) cur.language = text(args.language, "language", 24);
      if (args.fps !== undefined) cur.fps = clamp(args.fps, 15, 60, 30);
      project.style = cur;
      saveProject(ctx.workspace, project);
      return `Updated style guide (${cur.preset}, ${cur.aspectRatio}, ${cur.resolution}).`;
    }

    if (action === "upsert_character") {
      project.characters ??= [];
      const cid = typeof args.characterId === "string" && args.characterId.trim() ? args.characterId.trim().slice(0, 64) : `char_${randomBytes(4).toString("hex")}`;
      const existing = project.characters.find((c) => c.id === cid);
      const next: VideoCharacter = {
        id: cid,
        name: text(args.characterName ?? existing?.name, "characterName", 80),
        appearance: text(args.appearance ?? existing?.appearance ?? "Consistent appearance", "appearance", 500),
        wardrobe: text(args.wardrobe ?? existing?.wardrobe ?? "Consistent outfit", "wardrobe", 500),
        ...(args.voiceTone !== undefined ? { voiceTone: text(args.voiceTone, "voiceTone", 120, false) } : existing?.voiceTone ? { voiceTone: existing.voiceTone } : {}),
        ...(args.referenceAssetId ? { referenceAssetId: text(args.referenceAssetId, "referenceAssetId", 100) } : existing?.referenceAssetId ? { referenceAssetId: existing.referenceAssetId } : {}),
      };
      if (existing) Object.assign(existing, next); else project.characters.push(next);
      saveProject(ctx.workspace, project);
      return `Saved character anchor ${next.id} (${next.name}).`;
    }

    if (action === "remove_character") {
      const cid = text(args.characterId, "characterId", 64);
      project.characters = (project.characters ?? []).filter((c) => c.id !== cid);
      saveProject(ctx.workspace, project);
      return `Removed character ${cid}.`;
    }

    if (action === "select_asset") {
      const shot = project.shots.find((s) => s.id === safeId(args.shotId, "shotId"));
      const aid = text(args.assetId, "assetId", 100);
      const asset = project.assets.find((a) => a.id === aid);
      if (!shot || !asset) throw Object.assign(new Error("shot or asset not found in project"), { status: 404 });
      if (asset.kind === "image") shot.imageAssetId = asset.id;
      else if (asset.kind === "video") shot.videoAssetId = asset.id;
      asset.shotId = shot.id;
      saveProject(ctx.workspace, project);
      return `Selected asset ${asset.id} (${asset.kind}) for shot ${shot.id}.`;
    }

    if (action === "import_asset") {
      const rel = text(args.path, "path", 500);
      const src = inside(ctx.workspace, rel);
      if (!existsSync(src) || statSync(src).size > MAX_ASSET_BYTES) throw new Error("source file missing or exceeds 250 MB limit");
      const ext = extname(src).toLowerCase();
      const map: Record<string, { kind: VideoAsset["kind"]; mime: string }> = {
        ".mp4": { kind: "video", mime: "video/mp4" },
        ".png": { kind: "image", mime: "image/png" },
        ".jpg": { kind: "image", mime: "image/jpeg" },
        ".jpeg": { kind: "image", mime: "image/jpeg" },
        ".webp": { kind: "image", mime: "image/webp" },
        ".wav": { kind: "audio", mime: "audio/wav" },
        ".srt": { kind: "subtitle", mime: "application/x-subrip" },
        ".vtt": { kind: "subtitle", mime: "text/vtt; charset=utf-8" },
      };
      const meta = map[ext];
      if (!meta) throw new Error(`unsupported local media extension: ${ext || "(none)"}`);
      const bytes = readFileSync(src);
      const shotId = args.shotId ? safeId(args.shotId, "shotId") : undefined;
      const asset = this.registerLocalAsset(ctx.workspace, project, { kind: meta.kind, ext, mime: meta.mime, bytes, shotId, role: "import", provenance: `local-import:${basenameSafe(rel)}` });
      if (shotId) {
        const shot = project.shots.find((s) => s.id === shotId);
        if (shot) {
          if (meta.kind === "image") shot.imageAssetId = asset.id;
          else if (meta.kind === "video") shot.videoAssetId = asset.id;
        }
      }
      saveProject(ctx.workspace, project);
      return `VIDEO_ASSET ${project.id} ${asset.id} ${asset.kind} ${asset.file}\nImported ${rel} (${bytes.length} bytes).`;
    }

    throw new Error("unknown video_project action");
  }

  /** DomoAI InkoAI-inspired 1-sentence planner: creates/populates full project, style, characters & storyboard. */
  private plan(args: Record<string, unknown>, ctx: VideoContext): string {
    const prompt = text(args.prompt ?? args.brief, "prompt", MAX_PROMPT);
    const intent = parseOneSentenceIntent(prompt, args);
    const built = buildStoryboardFromSentence(prompt, intent);
    let project: VideoProject;
    if (args.projectId) {
      project = loadProject(ctx.workspace, safeId(args.projectId, "projectId"));
      project.title = args.title ? text(args.title, "title", 160) : built.title;
      project.brief = prompt;
      project.style = built.style;
      project.characters = built.characters;
    } else {
      project = this.createProjectRecord(ctx.workspace, args.title ? text(args.title, "title", 160) : built.title, prompt, built.style, built.characters);
    }

    project.shots = built.shots.map((s, idx) => ({ id: id(), order: idx + 1, ...s }));
    project.timeline = defaultTimeline(project);
    saveProject(ctx.workspace, project);

    const hasCloudCreds = !!this.credentialsOrNull(ctx.pool);
    const summary = {
      projectId: project.id,
      title: project.title,
      style: project.style,
      characters: project.characters,
      shotCount: project.shots.length,
      totalTargetDurationSec: project.shots.reduce((a, s) => a + (s.durationSec ?? 5), 0),
      estimatedCloudUnits: {
        keyframes: `${project.shots.length}x wan2.6-t2i (${dashscopeImageSize(built.style.aspectRatio)})`,
        videoClips: `${project.shots.length}x wan2.7-i2v (~${project.shots[0]?.durationSec ?? 5}s each)`,
        voiceover: "CosyVoice/Sambert TTS or local cadence audio",
      },
      cloudProviderReady: hasCloudCreds,
      ffmpegAvailable: !!findFfmpeg(),
      shots: project.shots.map((s) => ({ id: s.id, order: s.order, title: s.title, durationSec: s.durationSec, narration: s.narration })),
    };
    return `VIDEO_PROJECT ${project.id}\nInkoAI Storyboard Plan ready:\n${JSON.stringify(summary, null, 2)}`;
  }

  /** InkoAI 1-sentence end-to-end execution: plan -> assets -> edit -> optimize -> review (still requires human approval before export). */
  private async autopilot(args: Record<string, unknown>, ctx: VideoContext): Promise<string> {
    const dryRun = args.dryRun === true;
    const localPreview = args.localMotionPreview === true;
    let project: VideoProject;
    if (args.projectId) {
      project = loadProject(ctx.workspace, safeId(args.projectId, "projectId"));
      if (!project.shots.length && (args.prompt || args.brief)) {
        const planOut = this.plan(args, ctx);
        const pid = /VIDEO_PROJECT ([0-9a-f-]{36})/i.exec(planOut)?.[1] ?? project.id;
        project = loadProject(ctx.workspace, pid);
      }
    } else {
      const planOut = this.plan(args, ctx);
      const pid = /VIDEO_PROJECT ([0-9a-f-]{36})/i.exec(planOut)?.[1];
      if (!pid) throw new Error("failed to create storyboard plan");
      project = loadProject(ctx.workspace, pid);
    }

    if (dryRun) {
      return `VIDEO_PROJECT ${project.id}\nAutopilot dry-run complete (no paid API calls made). Storyboard (${project.shots.length} shots), characters (${project.characters?.length ?? 0}), style (${project.style?.aspectRatio} · ${project.style?.preset}) saved. Confirm to execute cloud Wan generation, or call video_autopilot with localMotionPreview=true for an offline animatic preview.`;
    }

    const creds = this.credentialsOrNull(ctx.pool);
    const ffmpeg = findFfmpeg();

    if (creds && !localPreview) {
      // Cloud Wan 2.6/2.7 pipeline: keyframes -> i2v clips -> waitAll
      const submittedJobs: string[] = [];
      for (const shot of project.shots) {
        if (!shot.imageAssetId) {
          const out = await this.generate("generate-image", { projectId: project.id, shotId: shot.id, prompt: shot.prompt }, ctx);
          const jid = /VIDEO_JOB [\w-]+ ([\w-]+)/.exec(out)?.[1];
          if (jid) submittedJobs.push(jid);
        }
      }
      if (submittedJobs.length) await this.jobStatus({ projectId: project.id, waitAll: true }, ctx);
      project = loadProject(ctx.workspace, project.id);

      const clipJobs: string[] = [];
      for (const shot of project.shots) {
        if (!shot.videoAssetId) {
          const out = await this.generate("generate-clip", {
            projectId: project.id,
            shotId: shot.id,
            ...(shot.imageAssetId ? { referenceAssetId: shot.imageAssetId } : {}),
            prompt: shot.prompt,
            durationSec: clamp(shot.durationSec, 2, 15, 5),
          }, ctx);
          const jid = /VIDEO_JOB [\w-]+ ([\w-]+)/.exec(out)?.[1];
          if (jid) clipJobs.push(jid);
        }
      }
      if (clipJobs.length) await this.jobStatus({ projectId: project.id, waitAll: true }, ctx);
    } else if (localPreview || !creds) {
      if (!localPreview) {
        throw Object.assign(new Error("No Qwen DashScope key (qwen-cn / qwen-intl) is configured for cloud generation. Either add one in the Account Pool or pass localMotionPreview=true / dryRun=true."), { status: 400 });
      }
      // Local honest storyboard animatic synthesis when explicitly requested
      const dims = platformDimensions(project.style?.aspectRatio ?? "16:9", project.style?.resolution ?? "720P");
      const dir = join(projectDir(ctx.workspace, project.id), "work");
      mkdirSync(dir, { recursive: true });
      for (const shot of project.shots) {
        if (shot.videoAssetId) continue;
        const dur = clamp(shot.durationSec, 2, 12, 4);
        if (ffmpeg) {
          const imgAsset = shot.imageAssetId ? project.assets.find((a) => a.id === shot.imageAssetId) : undefined;
          const imgPath = imgAsset ? assetFullPath(ctx.workspace, project, imgAsset) : undefined;
          const tmpClip = join(dir, `animatic_${shot.id.slice(0, 8)}.mp4`);
          await generateKenBurnsClipWithFfmpeg(ffmpeg, { imagePath: imgPath, outputPath: tmpClip, durationSec: dur, width: dims.width, height: dims.height, fps: project.style?.fps ?? 30, titleText: shot.title }, ctx.signal);
          const bytes = readFileSync(tmpClip);
          const asset = this.registerLocalAsset(ctx.workspace, project, { kind: "video", ext: ".mp4", mime: "video/mp4", bytes, shotId: shot.id, prompt: shot.prompt, role: "clip", provenance: "local-animatic-preview" });
          shot.videoAssetId = asset.id;
        }
      }
      saveProject(ctx.workspace, project);
    }

    // Audio (BGM), auto-assemble timeline + subtitles + mix + render + optimize + review
    await this.generateAudio({ projectId: project.id, track: "bgm" }, ctx);
    await this.edit({ projectId: project.id, action: "auto_assemble" }, ctx);
    await this.edit({ projectId: project.id, action: "render" }, ctx);
    await this.optimize({ projectId: project.id, action: "optimize" }, ctx);
    project = loadProject(ctx.workspace, project.id);
    const targetAssetId = project.timeline?.optimizedAssetId || project.timeline?.renderAssetId || project.assets.findLast((a) => a.kind === "video")?.id;
    let reviewMsg = "";
    if (targetAssetId) {
      reviewMsg = await this.review({ projectId: project.id, assetId: targetAssetId, notes: "InkoAI pipeline render ready for human review." }, ctx);
    }
    return `VIDEO_PROJECT ${project.id}\nInkoAI Autopilot completed edit & optimization (${ffmpeg ? "FFmpeg NLE" : "Pure-TS ISO-BMFF fallback"}).\n${reviewMsg}`;
  }

  private async generate(tool: "generate-image" | "edit-image" | "generate-clip", args: Record<string, unknown>, ctx: VideoContext) {
    const project = loadProject(ctx.workspace, safeId(args.projectId, "projectId"));
    const shot = project.shots.find((s) => s.id === safeId(args.shotId, "shotId"));
    if (!shot) throw Object.assign(new Error("shot not found in project"), { status: 404 });
    const prompt = text(args.prompt ?? shot.prompt, "prompt", MAX_PROMPT);
    if (project.jobs.length >= MAX_JOBS) throw new Error(`video project job limit reached (${MAX_JOBS})`);
    const imgSize = dashscopeImageSize(project.style?.aspectRatio ?? "16:9");
    let kind: VideoJob["kind"], model: string, path: string, body: any;
    if (tool === "generate-image" || tool === "edit-image") {
      model = tool === "generate-image" ? "wan2.6-t2i" : "wan2.6-image";
      if (!IMAGE_MODELS.has(model)) throw new Error("unsupported image model");
      const content: any[] = [{ text: prompt }];
      if (tool === "edit-image") {
        const assetId = text(args.referenceAssetId, "referenceAssetId", 100);
        const asset = project.assets.find((a) => a.id === assetId && a.kind === "image");
        if (!asset?.sourceUrl) throw new Error("reference image is missing a valid provider URL; generate an image in this project first");
        const u = await this.validateUrl(asset.sourceUrl, ctx.net);
        content.push({ image: u.toString() });
      }
      kind = tool === "generate-image" ? "text-to-image" : "image-to-image";
      path = "/services/aigc/image-generation/generation";
      body = { model, input: { messages: [{ role: "user", content }] }, parameters: { n: 1, size: imgSize } };
    } else {
      model = args.referenceAssetId === undefined ? "wan2.7-t2v" : "wan2.7-i2v";
      if (!VIDEO_MODELS.has(model)) throw new Error("unsupported video model");
      kind = model === "wan2.7-t2v" ? "text-to-video" : "image-to-video";
      const input: Record<string, unknown> = { prompt };
      if (kind === "image-to-video") {
        const assetId = text(args.referenceAssetId, "referenceAssetId", 100);
        const asset = project.assets.find((a) => a.id === assetId && a.kind === "image");
        if (!asset?.sourceUrl) throw new Error("reference image is missing a valid provider URL; generate an image in this project first");
        input.media = [{ type: "first_frame", url: (await this.validateUrl(asset.sourceUrl, ctx.net)).toString() }];
      }
      path = "/services/aigc/video-generation/video-synthesis";
      body = {
        model,
        input,
        parameters: {
          audio: true,
          watermark: true,
          ...(Number.isFinite(Number(args.durationSec)) ? { duration: Math.max(1, Math.min(30, Number(args.durationSec))) } : {}),
        },
      };
    }
    const result = await this.api(ctx, "POST", path, body);
    const taskId = result?.output?.task_id;
    if (typeof taskId !== "string" || !/^[\w-]{1,256}$/.test(taskId))
      throw new Error("DashScope did not return a valid asynchronous task id; no job was saved");
    const now = Date.now();
    const job: VideoJob = { id: id(), kind, model, prompt, status: "PENDING", taskId, shotId: shot.id, createdAt: now, updatedAt: now };
    project.jobs.push(job);
    project.status = "generating";
    saveProject(ctx.workspace, project);
    return `VIDEO_JOB ${project.id} ${job.id}\nSubmitted ${kind} job (${model}) for shot ${shot.id}; status ${job.status}. Poll with video_job_status before continuing. This may incur provider charges.`;
  }

  private async generateAudio(args: Record<string, unknown>, ctx: VideoContext): Promise<string> {
    const project = loadProject(ctx.workspace, safeId(args.projectId, "projectId"));
    const track = args.track === "narration" ? "narration" : "bgm";
    const totalDur = clamp(
      args.durationSec ?? project.shots.reduce((a, s) => a + (s.durationSec ?? 5), 0),
      2, 180, 16,
    );
    project.timeline = defaultTimeline(project);

    if (track === "bgm") {
      const mood = (args.mood as VideoStyleGuide["mood"]) ?? project.style?.mood ?? "warm";
      const wav = synthesizeAmbientWav({ durationSec: totalDur, mood });
      const asset = this.registerLocalAsset(ctx.workspace, project, { kind: "audio", ext: ".wav", mime: "audio/wav", bytes: wav, role: "bgm", provenance: `local-synth:${mood}` });
      project.timeline.bgmAssetId = asset.id;
      saveProject(ctx.workspace, project);
      return `VIDEO_ASSET ${project.id} ${asset.id} audio ${asset.file}\nSynthesized ambient ${mood} BGM (${totalDur}s, WAV).`;
    }

    // Narration track: try DashScope Qwen TTS if credentials exist and network allowed, else save clean timed narration script + soft cadence WAV
    const scriptText = text(
      args.text ?? project.shots.map((s) => s.narration || s.caption || "").filter(Boolean).join(" "),
      "text", 2_000, false,
    );
    const creds = this.credentialsOrNull(ctx.pool);
    if (creds && scriptText) {
      const url = `${this.base(creds.region)}/services/aigc/multimodal-generation/generation`;
      try {
        assertEgress(ctx.net?.egress, url);
        const resp = await this.fetchImpl(url, {
          method: "POST",
          redirect: "error",
          signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(45_000)]) : AbortSignal.timeout(45_000),
          headers: { authorization: `Bearer ${creds.key}`, "content-type": "application/json" },
          body: JSON.stringify({ model: "qwen-tts", input: { text: scriptText, voice: String(args.voice ?? "Cherry") } }),
        });
        if (resp.ok) {
          const data: any = await resp.json().catch(() => null);
          const audioUrl = data?.output?.audio?.url;
          if (typeof audioUrl === "string" && audioUrl.startsWith("https://")) {
            const safeAudioUrl = await this.validateUrl(audioUrl, ctx.net);
            if (isMediaHost(safeAudioUrl.hostname)) {
              const dl = await this.fetchImpl(safeAudioUrl, { redirect: "error", signal: AbortSignal.timeout(45_000) });
              if (dl.ok) {
                const buf = Buffer.from(await dl.arrayBuffer());
                const asset = this.registerLocalAsset(ctx.workspace, project, { kind: "audio", ext: ".wav", mime: dl.headers.get("content-type")?.split(";")[0] || "audio/wav", bytes: buf, role: "narration", provenance: "dashscope:qwen-tts" });
                project.timeline.narrationAssetId = asset.id;
                saveProject(ctx.workspace, project);
                return `VIDEO_ASSET ${project.id} ${asset.id} audio ${asset.file}\nGenerated DashScope TTS narration track.`;
              }
            }
          }
        }
      } catch {}
    }

    const fallbackWav = synthesizeAmbientWav({ durationSec: totalDur, mood: "calm" });
    const asset = this.registerLocalAsset(ctx.workspace, project, { kind: "audio", ext: ".wav", mime: "audio/wav", bytes: fallbackWav, prompt: scriptText, role: "narration", provenance: "local-cadence-guide" });
    project.timeline.narrationAssetId = asset.id;
    saveProject(ctx.workspace, project);
    return `VIDEO_ASSET ${project.id} ${asset.id} audio ${asset.file}\nSaved narration cue track (${scriptText.length} chars) + timing WAV.`;
  }

  private async pollOneJob(project: VideoProject, job: VideoJob, ctx: VideoContext) {
    if (TERMINAL.has(job.status)) return job;
    if (!job.taskId) throw new Error("video job has no provider task id");
    const result = await this.api(ctx, "GET", `/tasks/${encodeURIComponent(job.taskId)}`);
    const output = result?.output ?? {};
    job.status = String(output.task_status ?? job.status).toUpperCase();
    job.updatedAt = Date.now();
    if (job.status === "FAILED" || job.status === "CANCELED" || job.status === "CANCELLED")
      job.error = String(output.message ?? result.message ?? "provider task failed").slice(0, 400);
    if (job.status === "SUCCEEDED") {
      const url = findMediaUrl(output, job.kind.includes("video") ? "video" : "image");
      if (!url) {
        job.status = "FAILED";
        job.error = "Task succeeded but returned no usable media URL";
      } else {
        try {
          const asset = await this.downloadAsset(ctx.workspace, project, job, url, ctx.signal, ctx.net);
          job.assetId = asset.id;
          const shot = project.shots.find((s) => s.id === job.shotId);
          if (shot) {
            if (asset.kind === "image") shot.imageAssetId = asset.id;
            else shot.videoAssetId = asset.id;
          }
        } catch (e: any) {
          job.status = "FAILED";
          job.error = String(e?.message ?? e).slice(0, 400);
        }
      }
    }
    return job;
  }

  private async jobStatus(args: Record<string, unknown>, ctx: VideoContext) {
    let project = loadProject(ctx.workspace, safeId(args.projectId, "projectId"));
    if (args.waitAll === true) {
      const deadline = Date.now() + clamp(args.timeoutMs, 1000, 300_000, 120_000);
      while (Date.now() < deadline) {
        const pending = project.jobs.filter((j) => !TERMINAL.has(j.status));
        if (!pending.length) break;
        for (const job of pending) await this.pollOneJob(project, job, ctx);
        if (project.jobs.every((j) => TERMINAL.has(j.status))) break;
        saveProject(ctx.workspace, project);
        await new Promise((r) => setTimeout(r, 1500));
      }
      if (project.jobs.every((j) => TERMINAL.has(j.status)))
        project.status = project.jobs.some((j) => j.status === "SUCCEEDED") ? "review" : "draft";
      saveProject(ctx.workspace, project);
      return JSON.stringify({ projectId: project.id, jobs: project.jobs }, null, 2);
    }

    const job = project.jobs.find((j) => j.id === safeId(args.jobId, "jobId"));
    if (!job) throw Object.assign(new Error("video job not found"), { status: 404 });
    if (TERMINAL.has(job.status)) return JSON.stringify(job);
    await this.pollOneJob(project, job, ctx);
    if (project.jobs.every((j) => TERMINAL.has(j.status)))
      project.status = project.jobs.some((j) => j.status === "SUCCEEDED") ? "review" : "draft";
    saveProject(ctx.workspace, project);
    const asset = job.assetId ? project.assets.find((a) => a.id === job.assetId) : undefined;
    const mediaPath = asset ? `/api/roles/${encodeURIComponent(ctx.roleId)}/video/projects/${project.id}/assets/${asset.id}` : "";
    const preview = asset ? asset.kind === "video" ? `[Preview generated MP4](${mediaPath})` : `![Generated keyframe](${mediaPath})` : "";
    return `${JSON.stringify(job, null, 2)}${asset ? `\n\nVIDEO_ASSET ${project.id} ${asset.id} ${asset.kind} ${asset.file}\n${preview}` : ""}`;
  }

  private async downloadAsset(workspace: string, project: VideoProject, job: VideoJob, rawUrl: string, signal?: AbortSignal, net?: NetPolicy): Promise<VideoAsset> {
    let url = await this.validateUrl(rawUrl, net);
    if (!isMediaHost(url.hostname)) throw new Error("provider returned a media URL outside the approved DashScope/Aliyun host domains");
    let response: Response | undefined;
    for (let redirects = 0; redirects <= 3; redirects++) {
      response = await this.fetchImpl(url, { redirect: "manual", signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000) });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get("location");
      if (!location) throw new Error("media server returned an invalid redirect");
      url = await this.validateUrl(new URL(location, url), net);
      if (!isMediaHost(url.hostname)) throw new Error("media redirect left the approved Aliyun host domains");
    }
    if (!response || !response.ok) throw new Error(`Could not download generated media (HTTP ${response?.status ?? 0})`);
    const kind = job.kind.includes("video") ? "video" : "image";
    const mime = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const allowed = kind === "video" ? ["video/mp4"] : ["image/png", "image/jpeg", "image/webp"];
    if (!allowed.includes(mime)) throw new Error(`Provider returned unexpected media type ${mime || "unknown"}`);
    const declared = Number(response.headers.get("content-length") ?? 0);
    if (declared > MAX_ASSET_BYTES) throw new Error("generated media exceeds the 250 MB local asset limit");
    if (!response.body) throw new Error("provider returned an empty media response");
    const reader = response.body.getReader(), chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        if (signal?.aborted) throw new Error("video download cancelled");
        const { done, value } = await reader.read(); if (done) break;
        size += value.byteLength;
        if (size > MAX_ASSET_BYTES) { await reader.cancel(); throw new Error("generated media exceeds the 250 MB local asset limit"); }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const bytes = Buffer.concat(chunks.map((c) => Buffer.from(c)));
    if (!bytes.length) throw new Error("provider returned an empty media file");
    if (kind === "video" && bytes.subarray(4, 8).toString("ascii") !== "ftyp") throw new Error("generated file is not a valid MP4 container");
    const extension = mime === "image/jpeg" ? ".jpg" : mime === "image/webp" ? ".webp" : kind === "video" ? ".mp4" : ".png";
    const aid = `a_${randomBytes(8).toString("hex")}`, file = `assets/${aid}${extension}`;
    const dir = projectDir(workspace, project.id), path = inside(workspace, `${relative(resolve(workspace), dir)}${sep}${file}`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, { mode: 0o600 });
    const asset: VideoAsset = { id: aid, kind, file, mime, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), createdAt: Date.now(), shotId: job.shotId, prompt: job.prompt, sourceUrl: rawUrl, role: kind === "video" ? "clip" : "keyframe", provenance: `dashscope:${job.model}` };
    project.assets.push(asset);
    return asset;
  }

  private async edit(args: Record<string, unknown>, ctx: VideoContext): Promise<string> {
    const project = loadProject(ctx.workspace, safeId(args.projectId, "projectId"));
    const action = text(args.action ?? "auto_assemble", "action", 32);
    project.timeline = defaultTimeline(project);

    if (action === "auto_assemble") {
      // Rebuild clips in shot order, generate SRT/VTT captions, and mix audio if tracks exist.
      let cursor = 0;
      project.timeline.clips = project.shots.map((s, idx) => {
        const dur = clamp(s.durationSec, 0.5, 60, 5);
        const clip: VideoTimelineClip = {
          id: `tl_${idx + 1}`,
          shotId: s.id,
          assetId: s.videoAssetId || s.imageAssetId || project.assets.find((a) => a.shotId === s.id && a.kind === "video")?.id,
          startSec: Math.round(cursor * 100) / 100,
          durationSec: dur,
          speed: 1,
          transition: idx === 0 ? "fade" : "crossfade",
        };
        cursor += dur;
        return clip;
      });
      await this.buildAndStoreSubtitles(project, ctx);
      await this.mixAndStoreAudio(project, ctx);
      project.status = "editing";
      saveProject(ctx.workspace, project);
      return `VIDEO_PROJECT ${project.id}\nAuto-assembled timeline: ${project.timeline.clips.length} clip(s), subtitles (${project.timeline.subtitleVttAssetId ?? "none"}), mixed audio (${project.timeline.mixedAudioAssetId ?? "none"}).`;
    }

    if (action === "update_clip") {
      const clipId = text(args.clipId ?? args.shotId, "clipId", 100);
      const clip = project.timeline.clips.find((c) => c.id === clipId || c.shotId === clipId);
      if (!clip) throw Object.assign(new Error("timeline clip not found"), { status: 404 });
      if (args.durationSec !== undefined) clip.durationSec = clamp(args.durationSec, 0.5, 60, clip.durationSec);
      if (args.trimStartSec !== undefined) clip.trimStartSec = clamp(args.trimStartSec, 0, 59, 0);
      if (args.trimEndSec !== undefined) clip.trimEndSec = clamp(args.trimEndSec, 0.5, 60, clip.durationSec);
      if (args.speed !== undefined) clip.speed = clamp(args.speed, 0.5, 2.5, 1);
      if (args.transition !== undefined && ["cut", "fade", "crossfade", "wipeleft"].includes(String(args.transition)))
        clip.transition = args.transition as VideoTimelineClip["transition"];
      if (args.brightness !== undefined) clip.brightness = clamp(args.brightness, -0.5, 0.5, 0);
      if (args.contrast !== undefined) clip.contrast = clamp(args.contrast, 0.5, 2, 1);
      if (args.saturation !== undefined) clip.saturation = clamp(args.saturation, 0, 2.5, 1);
      if (args.sharpen !== undefined) clip.sharpen = args.sharpen === true;
      if (args.assetId !== undefined) clip.assetId = text(args.assetId, "assetId", 100);
      project.timeline = defaultTimeline(project);
      project.status = "editing";
      saveProject(ctx.workspace, project);
      return `Updated clip ${clip.id}.`;
    }

    if (action === "set_subtitles") {
      await this.buildAndStoreSubtitles(project, ctx, Array.isArray(args.cues) ? args.cues : undefined);
      project.status = "editing";
      saveProject(ctx.workspace, project);
      return `Updated SRT (${project.timeline.subtitleSrtAssetId}) & WebVTT (${project.timeline.subtitleVttAssetId}) subtitle tracks.`;
    }

    if (action === "set_audio_mix") {
      if (args.narrationGain !== undefined) project.timeline.narrationGain = clamp(args.narrationGain, 0, 2, 1);
      if (args.bgmGain !== undefined) project.timeline.bgmGain = clamp(args.bgmGain, 0, 1.5, 0.35);
      if (args.duckGain !== undefined) project.timeline.duckGain = clamp(args.duckGain, 0, 1, 0.14);
      await this.mixAndStoreAudio(project, ctx);
      project.status = "editing";
      saveProject(ctx.workspace, project);
      return `Updated audio mix (${project.timeline.mixedAudioAssetId}).`;
    }

    if (action === "render") {
      if (!project.timeline.subtitleVttAssetId && project.shots.length) await this.buildAndStoreSubtitles(project, ctx);
      if (!project.timeline.mixedAudioAssetId && (project.timeline.bgmAssetId || project.timeline.narrationAssetId))
        await this.mixAndStoreAudio(project, ctx);

      const clips = project.timeline.clips;
      if (!clips.length && !project.assets.some((a) => a.kind === "video"))
        throw Object.assign(new Error("project has no shots or video assets to render"), { status: 400 });

      const dims = platformDimensions(project.style?.aspectRatio ?? "16:9", project.style?.resolution ?? "720P");
      const fps = project.style?.fps ?? 30;
      const ffmpeg = findFfmpeg();
      let finalMp4: Buffer;
      let provenance = "pure-ts-composite";

      const renderInputs: RenderShotInput[] = [];
      for (const c of clips) {
        const asset = c.assetId ? project.assets.find((a) => a.id === c.assetId) : undefined;
        const shot = project.shots.find((s) => s.id === c.shotId);
        if (asset && (asset.kind === "video" || asset.kind === "image")) {
          renderInputs.push({
            shotId: c.shotId,
            title: shot?.title ?? c.shotId,
            filePath: assetFullPath(ctx.workspace, project, asset),
            kind: asset.kind === "video" ? "video" : "image",
            durationSec: c.durationSec,
            trimStartSec: c.trimStartSec,
            trimEndSec: c.trimEndSec,
            speed: c.speed,
            transition: c.transition,
            brightness: c.brightness,
            contrast: c.contrast,
            saturation: c.saturation,
            sharpen: c.sharpen,
          });
        } else if (ffmpeg) {
          renderInputs.push({ shotId: c.shotId, title: shot?.title ?? c.shotId, filePath: "", kind: "card", durationSec: c.durationSec, transition: c.transition });
        }
      }

      if (ffmpeg && renderInputs.length) {
        const workDir = join(projectDir(ctx.workspace, project.id), "work");
        mkdirSync(workDir, { recursive: true });
        const outPath = join(workDir, `render-${Date.now()}.mp4`);
        const audioAsset = project.timeline.mixedAudioAssetId
          ? project.assets.find((a) => a.id === project.timeline!.mixedAudioAssetId)
          : undefined;
        await renderTimelineWithFfmpeg(ffmpeg, {
          shots: renderInputs,
          outputPath: outPath,
          width: dims.width,
          height: dims.height,
          fps,
          audioPath: audioAsset ? assetFullPath(ctx.workspace, project, audioAsset) : null,
          subtitlePath: null, // SRT/VTT delivered alongside MP4 and loaded in UI <track> for universal player support
        }, ctx.signal);
        finalMp4 = readFileSync(outPath);
        provenance = "ffmpeg-nle-render";
      } else {
        const mp4Buffers = clips
          .map((c) => c.assetId ? project.assets.find((a) => a.id === c.assetId && a.kind === "video") : undefined)
          .filter((a): a is VideoAsset => !!a)
          .map((a) => readFileSync(assetFullPath(ctx.workspace, project, a)));
        const fallbackClips = mp4Buffers.length
          ? mp4Buffers
          : project.assets.filter((a) => a.kind === "video").map((a) => readFileSync(assetFullPath(ctx.workspace, project, a)));
        if (!fallbackClips.length) throw Object.assign(new Error("no video clips available to stitch (install ffmpeg or generate video clips first)"), { status: 400 });
        finalMp4 = concatMp4Buffers(fallbackClips, clips.map((c) => c.durationSec)).bytes;
        finalMp4 = fastStartMp4(finalMp4);
      }

      const rendered = this.registerLocalAsset(ctx.workspace, project, {
        kind: "video",
        ext: ".mp4",
        mime: "video/mp4",
        bytes: finalMp4,
        role: "composite",
        provenance,
        prompt: `Timeline composite (${clips.length} clips)`,
      });
      project.timeline.renderAssetId = rendered.id;
      project.timeline.renderedAt = Date.now();
      project.status = "review";
      project.review = { status: "pending", notes: "Timeline composite rendered; ready for human review.", at: Date.now(), assetId: rendered.id };
      saveProject(ctx.workspace, project);
      const mediaPath = `/api/roles/${encodeURIComponent(ctx.roleId)}/video/projects/${project.id}/assets/${rendered.id}`;
      return `VIDEO_ASSET ${project.id} ${rendered.id} video ${rendered.file}\nRendered composite (${provenance}, ${finalMp4.length} bytes).\n[Preview rendered MP4](${mediaPath})`;
    }

    throw new Error("video_edit action must be auto_assemble, update_clip, set_subtitles, set_audio_mix, or render");
  }

  private async buildAndStoreSubtitles(project: VideoProject, ctx: VideoContext, customCues?: any[]) {
    project.timeline = defaultTimeline(project);
    const cues = customCues?.length
      ? customCues.map((c, idx) => ({
          index: idx + 1,
          startSec: Number(c.startSec) || 0,
          endSec: Math.max((Number(c.startSec) || 0) + 0.5, Number(c.endSec) || 3),
          text: String(c.text ?? "").trim(),
        })).filter((c) => c.text)
      : buildSubtitles(
          project.shots,
          project.timeline.clips.map((c) => c.durationSec),
          project.style?.language?.startsWith("en") ? 36 : 16,
        );
    if (!cues.length) return;
    const srtBuf = Buffer.from(formatSrt(cues), "utf8");
    const vttBuf = Buffer.from(formatVtt(cues), "utf8");
    const srt = this.registerLocalAsset(ctx.workspace, project, { kind: "subtitle", ext: ".srt", mime: "application/x-subrip", bytes: srtBuf, role: "srt", provenance: "subtitles-auto" });
    const vtt = this.registerLocalAsset(ctx.workspace, project, { kind: "subtitle", ext: ".vtt", mime: "text/vtt; charset=utf-8", bytes: vttBuf, role: "vtt", provenance: "subtitles-auto" });
    project.timeline.subtitleSrtAssetId = srt.id;
    project.timeline.subtitleVttAssetId = vtt.id;
  }

  private async mixAndStoreAudio(project: VideoProject, ctx: VideoContext) {
    project.timeline = defaultTimeline(project);
    const totalDur = Math.max(1, project.timeline.clips.reduce((a, c) => a + c.durationSec, 0));
    const narAsset = project.timeline.narrationAssetId ? project.assets.find((a) => a.id === project.timeline!.narrationAssetId) : undefined;
    const bgmAsset = project.timeline.bgmAssetId ? project.assets.find((a) => a.id === project.timeline!.bgmAssetId) : undefined;
    const narWav = narAsset && narAsset.mime.includes("wav") ? readFileSync(assetFullPath(ctx.workspace, project, narAsset)) : null;
    const bgmWav = bgmAsset && bgmAsset.mime.includes("wav") ? readFileSync(assetFullPath(ctx.workspace, project, bgmAsset)) : null;
    if (!narWav && !bgmWav) return;
    const mixed = mixWavAudio({
      narrationWav: narWav,
      bgmWav: bgmWav,
      durationSec: totalDur,
      narrationGain: project.timeline.narrationGain,
      bgmGain: project.timeline.bgmGain,
      duckGain: project.timeline.duckGain,
    });
    const asset = this.registerLocalAsset(ctx.workspace, project, { kind: "audio", ext: ".wav", mime: "audio/wav", bytes: mixed, role: "mix", provenance: "ducked-audio-mix" });
    project.timeline.mixedAudioAssetId = asset.id;
  }

  private async optimize(args: Record<string, unknown>, ctx: VideoContext): Promise<string> {
    const project = loadProject(ctx.workspace, safeId(args.projectId, "projectId"));
    const action = args.action === "analyze" ? "analyze" : "optimize";
    const candidateId = args.assetId
      ? text(args.assetId, "assetId", 100)
      : (project.timeline?.optimizedAssetId || project.timeline?.renderAssetId || project.assets.findLast((a) => a.kind === "video")?.id);
    if (!candidateId) throw Object.assign(new Error("no video asset in project to optimize"), { status: 400 });
    const asset = project.assets.find((a) => a.id === candidateId && a.kind === "video");
    if (!asset) throw Object.assign(new Error("video asset not found"), { status: 404 });

    const srcPath = assetFullPath(ctx.workspace, project, asset);
    const bytes = readFileSync(srcPath);
    const container = inspectMp4(bytes);
    const ffmpeg = findFfmpeg();
    const probe = ffmpeg ? await probeMediaWithFfmpeg(ffmpeg, srcPath, ctx.signal).catch(() => null) : null;

    const recommendations: string[] = [];
    if (!container.fastStart) recommendations.push("Relocate MP4 moov atom before mdat (+faststart) for instant mobile/web playback.");
    if (probe?.blackIntervals.some((b) => b.startSec < 0.05 && b.durationSec > 0.2)) recommendations.push("Trim leading black frames.");
    if (probe?.hasAudio && probe.meanVolumeDb !== null && (probe.meanVolumeDb < -22 || probe.meanVolumeDb > -11))
      recommendations.push(`Normalize audio loudness toward -16 LUFS (measured mean ${probe.meanVolumeDb} dB).`);
    if (probe && project.style) {
      const target = platformDimensions(project.style.aspectRatio, project.style.resolution);
      if (probe.width !== target.width || probe.height !== target.height)
        recommendations.push(`Conform frame geometry from ${probe.width}x${probe.height} to ${target.width}x${target.height} (${project.style.aspectRatio}).`);
    }

    const diag: VideoDiagnostics = { analyzedAt: Date.now(), assetId: asset.id, ffmpegAvailable: !!ffmpeg, container, probe, recommendations };
    project.diagnostics = diag;
    if (action === "analyze") {
      saveProject(ctx.workspace, project);
      return JSON.stringify(diag, null, 2);
    }

    let optimizedBytes: Buffer;
    let provenance = "pure-ts-faststart";
    if (ffmpeg && container.validContainer) {
      const target = platformDimensions(project.style?.aspectRatio ?? "16:9", project.style?.resolution ?? "720P");
      const workDir = join(projectDir(ctx.workspace, project.id), "work");
      mkdirSync(workDir, { recursive: true });
      const outPath = join(workDir, `opt-${Date.now()}.mp4`);
      const leadBlack = probe?.blackIntervals.find((b) => b.startSec < 0.05 && b.durationSec > 0.25 && b.durationSec < (probe.durationSec ?? 10) * 0.4);
      try {
        await optimizeMp4WithFfmpeg(ffmpeg, srcPath, outPath, {
          width: target.width,
          height: target.height,
          fps: project.style?.fps ?? 30,
          trimStartSec: leadBlack ? Math.max(0, leadBlack.endSec - 0.05) : undefined,
          normalizeAudio: args.normalizeAudio !== false,
          hasAudio: !!probe?.hasAudio,
          sharpen: args.sharpen === true,
        }, ctx.signal);
        optimizedBytes = readFileSync(outPath);
        provenance = "ffmpeg-optimized";
      } catch {
        optimizedBytes = fastStartMp4(bytes);
      }
    } else {
      optimizedBytes = fastStartMp4(bytes);
    }

    const optAsset = this.registerLocalAsset(ctx.workspace, project, {
      kind: "video",
      ext: ".mp4",
      mime: "video/mp4",
      bytes: optimizedBytes,
      role: "optimized",
      provenance,
      prompt: `Optimized ${asset.id}`,
    });
    project.timeline = defaultTimeline(project);
    project.timeline.optimizedAssetId = optAsset.id;
    project.timeline.optimizedAt = Date.now();
    project.diagnostics = { ...diag, assetId: optAsset.id, container: inspectMp4(optimizedBytes) };
    project.status = "review";
    project.review = { status: "pending", notes: "Optimized render ready for human review.", at: Date.now(), assetId: optAsset.id };
    saveProject(ctx.workspace, project);

    const mediaPath = `/api/roles/${encodeURIComponent(ctx.roleId)}/video/projects/${project.id}/assets/${optAsset.id}`;
    return `VIDEO_ASSET ${project.id} ${optAsset.id} video ${optAsset.file}\nOptimization complete (${provenance}, fastStart=${project.diagnostics.container.fastStart}).\nDiagnostics: ${JSON.stringify(project.diagnostics)}\n[Preview optimized MP4](${mediaPath})`;
  }

  private async review(args: Record<string, unknown>, ctx: VideoContext) {
    const project = loadProject(ctx.workspace, safeId(args.projectId, "projectId"));
    const assetId = text(args.assetId, "assetId", 100), asset = project.assets.find((a) => a.id === assetId && a.kind === "video");
    if (!asset) throw Object.assign(new Error("video asset not found"), { status: 404 });
    const path = assetFullPath(ctx.workspace, project, asset);
    if (!existsSync(path)) throw new Error("video file missing");
    const bytes = readFileSync(path);
    const inspection = inspectMp4(bytes);
    const ffmpeg = findFfmpeg();
    const probe = ffmpeg ? await probeMediaWithFfmpeg(ffmpeg, path, ctx.signal).catch(() => null) : null;
    const checks = {
      fileExists: true,
      sizeWithinLimit: bytes.length > 12 && bytes.length <= MAX_ASSET_BYTES,
      mp4Container: bytes.subarray(4, 8).toString("ascii") === "ftyp",
      fastStart: inspection.fastStart,
      checksumMatches: createHash("sha256").update(bytes).digest("hex") === asset.sha256,
      playableProbe: probe ?? (ffmpeg ? "probe unavailable for this container" : "not available (install ffmpeg for codec/duration checks)"),
      humanReviewRequired: [
        "Watch the complete video and check sound, captions, cuts, artifacts, factual claims, privacy, and rights.",
        "Confirm current publishing-platform duration, aspect ratio, codec, audio and disclosure rules.",
      ],
    };
    project.review = { status: "pending", notes: text(args.notes ?? "", "notes", 2_000, false), at: Date.now(), assetId };
    project.status = "review";
    saveProject(ctx.workspace, project);
    return `VIDEO_ASSET ${project.id} ${asset.id} video ${asset.file}\nDeterministic review: ${JSON.stringify(checks)}\nProject marked pending human review. Open the asset in Crane, watch it, then use the project review control to approve or request changes; this tool cannot approve publication.`;
  }

  private export(args: Record<string, unknown>, ctx: VideoContext) {
    const project = loadProject(ctx.workspace, safeId(args.projectId, "projectId"));
    if (project.review?.status !== "approved") throw new Error("A person must review the playable video and approve this project in Crane before export.");
    const assetId = text(args.assetId, "assetId", 100), asset = project.assets.find((a) => a.id === assetId && a.kind === "video");
    if (!asset) throw new Error("final video asset not found");
    if (project.review.assetId !== assetId) throw new Error("the exact video asset selected for human review must match the export asset");
    const source = assetFullPath(ctx.workspace, project, asset);
    if (!existsSync(source)) throw new Error("final video file is missing");
    const exportsDir = inside(ctx.workspace, `${ROOT}/exports`);
    mkdirSync(exportsDir, { recursive: true });
    const baseName = `${slug(project.title)}-${project.id.slice(0, 8)}`;
    const target = inside(ctx.workspace, `${ROOT}/exports/${baseName}.mp4`);
    const bytes = readFileSync(source);
    if (bytes.length < 12 || bytes.subarray(4, 8).toString("ascii") !== "ftyp") throw new Error("export is not a valid MP4 container");
    writeFileSync(target, bytes, { mode: 0o600 });
    const hash = createHash("sha256").update(bytes).digest("hex");

    let srtRel: string | undefined, vttRel: string | undefined, edlRel: string | undefined;
    const srtAsset = project.timeline?.subtitleSrtAssetId ? project.assets.find((a) => a.id === project.timeline!.subtitleSrtAssetId) : undefined;
    if (srtAsset) {
      const srtTarget = inside(ctx.workspace, `${ROOT}/exports/${baseName}.srt`);
      copyFileSync(assetFullPath(ctx.workspace, project, srtAsset), srtTarget);
      srtRel = relative(ctx.workspace, srtTarget).split(sep).join("/");
    }
    const vttAsset = project.timeline?.subtitleVttAssetId ? project.assets.find((a) => a.id === project.timeline!.subtitleVttAssetId) : undefined;
    if (vttAsset) {
      const vttTarget = inside(ctx.workspace, `${ROOT}/exports/${baseName}.vtt`);
      copyFileSync(assetFullPath(ctx.workspace, project, vttAsset), vttTarget);
      vttRel = relative(ctx.workspace, vttTarget).split(sep).join("/");
    }
    if (project.timeline) {
      const edlTarget = inside(ctx.workspace, `${ROOT}/exports/${baseName}.edl.json`);
      writeJsonAtomic(edlTarget, { schema: 1, projectId: project.id, style: project.style ?? null, characters: project.characters ?? [], timeline: project.timeline });
      edlRel = relative(ctx.workspace, edlTarget).split(sep).join("/");
    }

    const manifest = {
      schema: 1,
      projectId: project.id,
      title: project.title,
      prompt: project.brief,
      style: project.style ?? null,
      assetId: asset.id,
      provenance: asset.provenance ?? null,
      model: project.jobs.find((j) => j.assetId === asset.id)?.model ?? null,
      bytes: bytes.length,
      sha256: hash,
      exportedAt: Date.now(),
      review: project.review,
      deliverables: { mp4: `${baseName}.mp4`, ...(srtRel ? { srt: `${baseName}.srt` } : {}), ...(vttRel ? { vtt: `${baseName}.vtt` } : {}), ...(edlRel ? { edl: `${baseName}.edl.json` } : {}) },
      notice: "Generated media; verify platform specs, rights, factual claims, and audio before publishing.",
    };
    writeJsonAtomic(`${target}.manifest.json`, manifest);
    project.export = {
      file: relative(ctx.workspace, target).split(sep).join("/"),
      sha256: hash,
      bytes: bytes.length,
      at: Date.now(),
      ...(srtRel ? { srtFile: srtRel } : {}),
      ...(vttRel ? { vttFile: vttRel } : {}),
      ...(edlRel ? { edlFile: edlRel } : {}),
    };
    project.status = "exported";
    saveProject(ctx.workspace, project);
    const mediaPath = `/api/roles/${encodeURIComponent(ctx.roleId)}/video/projects/${project.id}/assets/${asset.id}`;
    return `Exported playable MP4: ${project.export.file}\n[Preview approved MP4](${mediaPath})\nVIDEO_ASSET ${project.id} ${asset.id} video ${asset.file}\nsha256 ${hash}\nAlso wrote ${relative(ctx.workspace, `${target}.manifest.json`)}${srtRel ? `, ${srtRel}` : ""}${vttRel ? `, ${vttRel}` : ""}${edlRel ? `, ${edlRel}` : ""}. The manifest documents model, prompt, review, size, hash, and publication checks still required.`;
  }

  listProjects(workspace: string) {
    const root = inside(workspace, `${ROOT}/projects`);
    if (!existsSync(root)) return [];
    return readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()).slice(0, MAX_PROJECTS).flatMap((e) => {
      try { return [this.publicProject(loadProject(workspace, e.name))]; } catch { return []; }
    }).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  projectFor(workspace: string, projectId: string) { return this.publicProject(loadProject(workspace, projectId)); }
  private publicProject(project: VideoProject) {
    return { ...project, assets: project.assets.map(({ sourceUrl: _private, ...asset }) => asset) };
  }
  assetPath(workspace: string, projectId: string, assetId: string) {
    const project = loadProject(workspace, projectId), asset = project.assets.find((a) => a.id === assetId);
    if (!asset) throw Object.assign(new Error("video asset not found"), { status: 404 });
    const path = assetFullPath(workspace, project, asset);
    if (!existsSync(path)) throw Object.assign(new Error("video asset file missing"), { status: 404 });
    return { path, asset, project };
  }
  approve(workspace: string, projectId: string, assetId: string, notes: string) {
    const project = loadProject(workspace, projectId), asset = project.assets.find((a) => a.id === assetId && a.kind === "video");
    if (!asset || !existsSync(assetFullPath(workspace, project, asset))) throw new Error("select an existing generated video before approving");
    project.review = { status: "approved", notes: text(notes, "notes", 2_000, false), at: Date.now(), assetId };
    project.status = "approved";
    saveProject(workspace, project);
    return project;
  }
  reject(workspace: string, projectId: string, assetId: string, notes: string) {
    const project = loadProject(workspace, projectId), asset = project.assets.find((a) => a.id === assetId && a.kind === "video");
    if (!asset) throw new Error("select an existing generated video before requesting changes");
    project.review = { status: "changes-requested", notes: text(notes, "notes", 2_000, false), at: Date.now(), assetId };
    project.status = "review";
    saveProject(ctxWorkspaceOrDirect(workspace), project);
    return project;
  }
}

function ctxWorkspaceOrDirect(w: string) { return w; }
function basenameSafe(p: string) { return p.split(/[\\/]/).pop() || "asset"; }

function isMediaHost(host: string) {
  return host === "aliyuncs.com" || host.endsWith(".aliyuncs.com") || host === "alicdn.com" || host.endsWith(".alicdn.com");
}

function findMediaUrl(output: any, kind: "image" | "video"): string | undefined {
  const candidates: string[] = [];
  const visit = (v: any, depth: number) => {
    if (depth > 8 || v == null) return;
    if (typeof v === "string") {
      if (/^https:\/\//i.test(v) && (kind === "video" ? /\.(mp4|mov)(?:[?#]|$)|video|oss-/i.test(v) : /\.(png|jpe?g|webp)(?:[?#]|$)|image|oss-/i.test(v)))
        candidates.push(v);
      return;
    }
    if (Array.isArray(v)) { for (const x of v) visit(x, depth + 1); return; }
    if (typeof v === "object") {
      for (const [k, x] of Object.entries(v)) {
        if (typeof x === "string" && (kind === "video" ? /video_url|url/i.test(k) : /image|url/i.test(k)) && /^https:\/\//i.test(x))
          candidates.push(x);
        else visit(x, depth + 1);
      }
    }
  };
  visit(output, 0);
  return candidates.find((url) => isMediaHost(new URL(url).hostname));
}
