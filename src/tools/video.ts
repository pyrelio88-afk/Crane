import type { ToolSpec } from "../types.ts";

const run = (tool: string) => async (args: Record<string, unknown>, ctx: import("../types.ts").ToolContext) => {
  if (!ctx.videoStudio) throw new Error("video studio is unavailable in this runtime");
  return ctx.videoStudio.execute(tool, args, ctx.signal, ctx.net);
};

export const video_project: ToolSpec = {
  name: "video_project",
  description: "Full CRUD & asset control over Crane video projects: list/create/get projects, manage storyboard shots (add/update/remove/reorder), style guide, character consistency anchors, select candidate assets, or import workspace media.",
  risk: "write",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "create", "get", "add_shot", "update_shot", "remove_shot", "reorder_shots", "set_brief", "set_style", "upsert_character", "remove_character", "select_asset", "import_asset"] },
      projectId: { type: "string" }, title: { type: "string" }, brief: { type: "string" },
      shotId: { type: "string" }, shotIds: { type: "array", items: { type: "string" } },
      shotTitle: { type: "string" }, description: { type: "string" }, prompt: { type: "string" },
      narration: { type: "string" }, caption: { type: "string" }, camera: { type: "string" }, durationSec: { type: "integer" },
      stylePreset: { type: "string", enum: ["short-drama", "anime", "cartoon", "general-story", "promo"] },
      platform: { type: "string", enum: ["douyin", "tiktok", "reels", "shorts", "bilibili", "youtube", "xiaohongshu", "instagram", "general"] },
      aspectRatio: { type: "string", enum: ["9:16", "16:9", "3:4", "1:1", "4:3"] },
      resolution: { type: "string", enum: ["720P", "1080P"] },
      mood: { type: "string", enum: ["warm", "tense", "bright", "calm"] },
      language: { type: "string" },
      characterId: { type: "string" }, characterName: { type: "string" }, appearance: { type: "string" }, wardrobe: { type: "string" }, voiceTone: { type: "string" },
      referenceAssetId: { type: "string" }, assetId: { type: "string" }, path: { type: "string" },
    },
    required: ["action"],
  },
  run: run("project"),
};

export const video_plan: ToolSpec = {
  name: "video_plan",
  description: "DomoAI InkoAI-style one-sentence video planner: parses a 1-sentence brief into platform specs, style preset, character consistency anchors, multi-shot storyboard, narration script, and transparent cost estimate.",
  risk: "write",
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string" },
      projectId: { type: "string" },
      title: { type: "string" },
      platform: { type: "string", enum: ["douyin", "tiktok", "reels", "shorts", "bilibili", "youtube", "xiaohongshu", "instagram", "general"] },
      aspectRatio: { type: "string", enum: ["9:16", "16:9", "3:4", "1:1", "4:3"] },
      stylePreset: { type: "string", enum: ["short-drama", "anime", "cartoon", "general-story", "promo"] },
      resolution: { type: "string", enum: ["720P", "1080P"] },
      targetDurationSec: { type: "integer" },
      shotCount: { type: "integer" },
    },
    required: ["prompt"],
  },
  run: run("plan"),
};

export const video_autopilot: ToolSpec = {
  name: "video_autopilot",
  description: "InkoAI one-sentence end-to-end director: plans storyboard, generates/synthesizes shots & audio (cloud Wan with explicit approval, dryRun plan, or localMotionPreview animatic), assembles NLE timeline, renders & optimizes publish-ready MP4 pending human review.",
  risk: "net",
  parameters: {
    type: "object",
    properties: {
      prompt: { type: "string" },
      projectId: { type: "string" },
      title: { type: "string" },
      platform: { type: "string", enum: ["douyin", "tiktok", "reels", "shorts", "bilibili", "youtube", "xiaohongshu", "instagram", "general"] },
      aspectRatio: { type: "string", enum: ["9:16", "16:9", "3:4", "1:1", "4:3"] },
      stylePreset: { type: "string", enum: ["short-drama", "anime", "cartoon", "general-story", "promo"] },
      dryRun: { type: "boolean" },
      localMotionPreview: { type: "boolean" },
    },
    required: ["prompt"],
  },
  run: run("autopilot"),
};

export const video_generate_image: ToolSpec = {
  name: "video_generate_image",
  description: "Generate a storyboard/keyframe image from text using the official DashScope Wan image API. This can spend the user's provider credits; only call after describing the plan and getting the user's go-ahead.",
  risk: "net",
  parameters: { type: "object", properties: { projectId: { type: "string" }, shotId: { type: "string" }, prompt: { type: "string" } }, required: ["projectId", "shotId", "prompt"] },
  run: run("generate-image"),
};

export const video_edit_image: ToolSpec = {
  name: "video_edit_image",
  description: "Use a selected generated reference image and a new text instruction for image-to-image editing (character consistency & shot continuity). Paid provider operation; ask the user before calling.",
  risk: "net",
  parameters: { type: "object", properties: { projectId: { type: "string" }, shotId: { type: "string" }, referenceAssetId: { type: "string" }, prompt: { type: "string" } }, required: ["projectId", "shotId", "referenceAssetId", "prompt"] },
  run: run("edit-image"),
};

export const video_generate_clip: ToolSpec = {
  name: "video_generate_clip",
  description: "Create a Wan 2.7 text-to-video clip from a shot prompt, or image-to-video from a selected project image. Creates a billable async task and saves it for later polling; get explicit user approval before use.",
  risk: "net",
  parameters: { type: "object", properties: { projectId: { type: "string" }, shotId: { type: "string" }, prompt: { type: "string" }, referenceAssetId: { type: "string" }, durationSec: { type: "integer" } }, required: ["projectId", "shotId", "prompt"] },
  run: run("generate-clip"),
};

export const video_generate_audio: ToolSpec = {
  name: "video_generate_audio",
  description: "Synthesize ambient BGM (local harmonic WAV, free) or generate voiceover narration (DashScope TTS or timed speech guide WAV) for the project timeline.",
  risk: "write",
  parameters: {
    type: "object",
    properties: {
      projectId: { type: "string" },
      track: { type: "string", enum: ["bgm", "narration"] },
      text: { type: "string" },
      voice: { type: "string" },
      mood: { type: "string", enum: ["warm", "tense", "bright", "calm"] },
      durationSec: { type: "integer" },
    },
    required: ["projectId"],
  },
  run: run("generate-audio"),
};

export const video_job_status: ToolSpec = {
  name: "video_job_status",
  description: "Poll one saved image/video job (`jobId`) or wait on all pending jobs (`waitAll: true`); downloads and SHA-256 hashes generated media into the project workspace.",
  risk: "net",
  parameters: {
    type: "object",
    properties: { projectId: { type: "string" }, jobId: { type: "string" }, waitAll: { type: "boolean" }, timeoutMs: { type: "integer" } },
    required: ["projectId"],
  },
  run: run("job-status"),
};

export const video_edit: ToolSpec = {
  name: "video_edit",
  description: "Automated non-linear video editor: auto-assemble multi-shot timeline, trim/speed/transition/color-grade clips, generate SRT+WebVTT subtitles, mix narration + ducked BGM audio, and render a composite MP4.",
  risk: "write",
  parameters: {
    type: "object",
    properties: {
      projectId: { type: "string" },
      action: { type: "string", enum: ["auto_assemble", "update_clip", "set_subtitles", "set_audio_mix", "render"] },
      clipId: { type: "string" }, shotId: { type: "string" }, assetId: { type: "string" },
      durationSec: { type: "number" }, trimStartSec: { type: "number" }, trimEndSec: { type: "number" }, speed: { type: "number" },
      transition: { type: "string", enum: ["cut", "fade", "crossfade", "wipeleft"] },
      brightness: { type: "number" }, contrast: { type: "number" }, saturation: { type: "number" }, sharpen: { type: "boolean" },
      narrationGain: { type: "number" }, bgmGain: { type: "number" }, duckGain: { type: "number" },
      cues: { type: "array", items: { type: "object" } },
    },
    required: ["projectId", "action"],
  },
  run: run("edit"),
};

export const video_optimize: ToolSpec = {
  name: "video_optimize",
  description: "Automated video optimization: probe codecs, loudness, black frames & silence (`analyze`), then normalize loudness (-16 LUFS), trim dead frames, conform platform resolution, and apply MP4 +faststart (`optimize`).",
  risk: "write",
  parameters: {
    type: "object",
    properties: {
      projectId: { type: "string" },
      action: { type: "string", enum: ["analyze", "optimize"] },
      assetId: { type: "string" },
      normalizeAudio: { type: "boolean" },
      sharpen: { type: "boolean" },
    },
    required: ["projectId"],
  },
  run: run("optimize"),
};

export const video_review: ToolSpec = {
  name: "video_review",
  description: "Run deterministic + FFprobe checks on the candidate MP4 and mark it pending human review; a person must watch and approve in Crane before export.",
  risk: "write",
  parameters: { type: "object", properties: { projectId: { type: "string" }, assetId: { type: "string" }, notes: { type: "string" } }, required: ["projectId", "assetId"] },
  run: run("review"),
};

export const video_export: ToolSpec = {
  name: "video_export",
  description: "Export the human-approved MP4 alongside `.srt`, `.vtt`, `.edl.json`, and `.manifest.json` provenance bundle. Blocked until approved in Crane.",
  risk: "write",
  parameters: { type: "object", properties: { projectId: { type: "string" }, assetId: { type: "string" } }, required: ["projectId", "assetId"] },
  run: run("export"),
};
