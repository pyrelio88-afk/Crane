# Crane Video Studio: implementation & workflow boundary

**Updated · 2026-11-18.** Crane Video Studio is a local-first, 12-tool AI video production pipeline embedded directly in Crane Core, paired with a blank-placeholder Video Director character card (`roles/video-director.json`: `"avatar": ""`, `"tags": ["video", "card-placeholder"]` while injecting workflow guidance via `src/engine.ts`). It supports DomoAI InkoAI-inspired 1-sentence planning/autopilot, character consistency anchors, automated multi-shot NLE assembly, EBU R128 loudness normalization, MP4 `+faststart` optimization, human review gating, and multi-artifact export.

## Setup & Usage

1. Configure an official Qwen DashScope API-key account (`qwen-cn` or `qwen-intl`) or bind your shared Account Pool (`hark2api`, `muse-local`, `BotHub`, `New API`). Magpie is only a one-time import source for providers and usage, never a pool or gateway. Provider keys remain encrypted in Core and are never sent to the model or phone.
2. Select **视频导演 / Video Director** in the Electron Desktop app, portable launcher, or paired Android app.
3. Open **Video Studio** (or send a 1-sentence prompt): `video_plan` / `video_autopilot` infers target platform & aspect ratio (`9:16` TikTok/Douyin/Reels, `16:9` Bilibili/YouTube, `3:4` Xiaohongshu), aesthetic preset (`short-drama`, `anime`, `cartoon`, `general-story`, `promo`), character consistency anchors, shot list, narration, BGM mood, and cost estimate before any billable generation call.
4. Generated assets, assembled rough cuts, subtitles, and exports live under `<workspace>/.crane/video/projects/<project-id>/` and `<workspace>/.crane/video/exports/`.

## Implemented Capabilities (12 `video_*` Tools + InkoAI NLE)

- **1-Sentence Intent & Autopilot (`video_plan`, `video_autopilot`)**: Generates structured briefs, storyboard shots, continuity anchors, narration scripts, and offline `dryRun` / `localMotionPreview` test renders before spending quota.
- **Asset Generation & Tracking (`video_project`, `video_generate_image`, `video_edit_image`, `video_generate_clip`, `video_generate_audio`, `video_job_status`)**: Candidate versioning, local media import (`import_asset`), shot reordering, async Wan image/video jobs, and TTS/narration audio synthesis.
- **Automated Editing & Optimization (`video_edit`, `video_optimize`)**: Multi-shot timeline assembly (`auto_assemble`), transitions, trim/speed adjustments, SRT & WebVTT subtitle tracks, BGM audio ducking (`set_audio_mix`), EBU R128 (`-16 LUFS`) loudness normalization, reframing, dead-frame trimming, and MP4 `+faststart` optimization (`src/video-media.ts`, using FFmpeg/ffprobe when available and a bounded pure-TypeScript WAV/SRT/VTT/`stco` engine fallback when FFmpeg is absent).
- **Mandatory Human Review & Multi-Artifact Export (`video_review`, `video_export`)**: Paired Electron Desktop and Android apps inspect full renders via HTTP Range (`206`/`416`) streaming and record asset-bound `approved`/`rejected` reviews before `video_export` writes `.mp4` + `.srt` + `.vtt` + `.edl.json` + `.manifest.json`. External publishing remains manual; Crane never claims to have uploaded externally.

## Remaining Environment / External Boundaries

- Live DashScope Wan billing calls remain opt-in and require a funded user API key; automated unit and HTTP tests run against local fake/mock providers and pure-TS media fallbacks unless `CRANE_TEST_FFMPEG` is enabled.
- Multi-scene lossless H.264/AAC encoding/muxing requires `ffmpeg`/`ffprobe` on PATH (graceful pure-TS fallback covers WAV/ducking/captions/`+faststart` in test environments without FFmpeg).
