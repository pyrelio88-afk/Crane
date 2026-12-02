import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AccountPool } from "../src/accounts.ts";
import { Crane } from "../src/engine.ts";
import { DeviceStore } from "../src/auth.ts";
import { startServer } from "../src/server.ts";
import { VideoStudio } from "../src/video.ts";
import {
  buildSubtitles,
  concatMp4Buffers,
  decodeWavPcm16,
  fastStartMp4,
  formatSrt,
  formatVtt,
  inspectMp4,
  mixWavAudio,
  probeMediaWithFfmpeg,
  synthesizeAmbientWav,
} from "../src/video-media.ts";
import { tempHome } from "./helpers.ts";

function isoBox(type: string, ...body: Buffer[]): Buffer {
  const payload = Buffer.concat(body);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(8 + payload.length, 0);
  head.write(type, 4, 4, "ascii");
  return Buffer.concat([head, payload]);
}

/** Build a synthetic MP4 with mdat BEFORE moov and a real stco offset pointing to mdat payload. */
function makeLateMoovMp4(durationMs = 4000): Buffer {
  const ftyp = isoBox("ftyp", Buffer.from("isom\x00\x00\x02\x00isommp41", "latin1"));
  const mdatPayload = Buffer.from("crane-sample-media-payload-0123456789abcdef", "utf8");
  const mdat = isoBox("mdat", mdatPayload);
  const origPayloadOffset = ftyp.length + 8;

  const mvhd = Buffer.alloc(100);
  mvhd[0] = 0;
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(durationMs, 16);
  const stco = Buffer.alloc(12);
  stco.writeUInt32BE(1, 4);
  stco.writeUInt32BE(origPayloadOffset, 8);
  const stbl = isoBox("stbl", isoBox("stco", stco));
  const trak = isoBox("trak", isoBox("mdia", isoBox("minf", stbl)));
  const moov = isoBox("moov", isoBox("mvhd", mvhd), trak);
  return Buffer.concat([ftyp, mdat, moov]);
}

test("pure-TS media engine handles WAV synthesis, ducking mix, SRT/VTT captions, and fastStartMp4 stco relocation", () => {
  const bgm = synthesizeAmbientWav({ durationSec: 1.5, mood: "warm" });
  const nar = synthesizeAmbientWav({ durationSec: 1.0, mood: "bright" });
  const decoded = decodeWavPcm16(bgm);
  assert.ok(decoded && decoded.samples.length > 20_000);
  const mixed = mixWavAudio({ narrationWav: nar, bgmWav: bgm, durationSec: 1.5 });
  const decodedMix = decodeWavPcm16(mixed);
  assert.ok(decodedMix && decodedMix.samples.some((s) => Math.abs(s) > 0.001));

  const cues = buildSubtitles([
    { id: "s1", caption: "极简台灯点亮深夜书桌，柔光护眼不刺眼。" },
    { id: "s2", narration: "One touch dims smoothly for focus and reading." },
  ], [4, 4], 12);
  assert.ok(cues.length >= 2);
  const srt = formatSrt(cues);
  const vtt = formatVtt(cues);
  assert.match(srt, /\d{2}:\d{2}:\d{2},\d{3} --> /);
  assert.match(vtt, /^WEBVTT\n\n/);

  assert.equal(fastStartMp4(Buffer.from([1, 2, 3])).length, 3);
  const late = makeLateMoovMp4(4500);
  const before = inspectMp4(late);
  assert.equal(before.validContainer, true);
  assert.equal(before.fastStart, false);
  const moved = fastStartMp4(late);
  const after = inspectMp4(moved);
  assert.equal(after.fastStart, true);
  assert.equal(after.durationSec, 4.5);

  const stitched = concatMp4Buffers([moved, makeLateMoovMp4(2500)], [4.5, 2.5]);
  assert.equal(stitched.inspection.fastStart, true);
  assert.ok((stitched.inspection.durationSec ?? 0) >= 6.9);
});

test("video_plan & video_autopilot dryRun infer Douyin/Bilibili/Xiaohongshu specs from one sentence", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crane-inko-plan-"));
  const studio = new VideoStudio();
  const pool = new AccountPool([]);
  try {
    const douyinOut = await studio.execute("plan", { prompt: "为极简桌面台灯拍一条 15 秒抖音种草短视频，暖色调治愈风" }, { roleId: "video-director", workspace, pool });
    const pid1 = /VIDEO_PROJECT ([0-9a-f-]{36})/i.exec(douyinOut)![1];
    const p1 = studio.projectFor(workspace, pid1);
    assert.equal(p1.style?.platform, "douyin");
    assert.equal(p1.style?.aspectRatio, "9:16");
    assert.ok(p1.shots.length >= 3);
    assert.ok((p1.characters?.length ?? 0) >= 1);
    assert.ok((p1.timeline?.clips.length ?? 0) >= 3);

    const biliOut = await studio.execute("plan", { prompt: "制作一个 B站 科技测评开箱短片 16:9 横屏" }, { roleId: "video-director", workspace, pool });
    const pid2 = /VIDEO_PROJECT ([0-9a-f-]{36})/i.exec(biliOut)![1];
    assert.equal(studio.projectFor(workspace, pid2).style?.aspectRatio, "16:9");

    const xhsOut = await studio.execute("autopilot", { prompt: "小红书咖啡拉花教程短片", dryRun: true }, { roleId: "video-director", workspace, pool });
    assert.match(xhsOut, /dry-run complete/);
    const pid3 = /VIDEO_PROJECT ([0-9a-f-]{36})/i.exec(xhsOut)![1];
    assert.equal(studio.projectFor(workspace, pid3).style?.aspectRatio, "3:4");
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("full fallback NLE edit, optimization, multi-artifact export, and adversarial workspace isolation", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crane-inko-edit-"));
  const prevFfmpeg = process.env.CRANE_FFMPEG_PATH;
  process.env.CRANE_FFMPEG_PATH = "none";
  const studio = new VideoStudio();
  const pool = new AccountPool([]);
  try {
    const planOut = await studio.execute("plan", { prompt: "拍一个温暖晨间咖啡短片" }, { roleId: "video-director", workspace, pool });
    const pid = /VIDEO_PROJECT ([0-9a-f-]{36})/i.exec(planOut)![1];
    let proj = studio.projectFor(workspace, pid);

    await studio.execute("project", { action: "upsert_character", projectId: pid, characterName: "Lin", appearance: "Short dark hair", wardrobe: "Apron" }, { roleId: "video-director", workspace, pool });
    await studio.execute("project", { action: "set_style", projectId: pid, platform: "youtube", aspectRatio: "16:9", fps: 24 }, { roleId: "video-director", workspace, pool });
    await studio.execute("project", { action: "reorder_shots", projectId: pid, shotIds: [...proj.shots].reverse().map((s) => s.id) }, { roleId: "video-director", workspace, pool });

    writeFileSync(join(workspace, "clip1.mp4"), makeLateMoovMp4(3000));
    await studio.execute("project", { action: "import_asset", projectId: pid, path: "clip1.mp4", shotId: proj.shots[0].id }, { roleId: "video-director", workspace, pool });
    // Adversarial path traversal guard
    await assert.rejects(
      studio.execute("project", { action: "import_asset", projectId: pid, path: "../../package.json" }, { roleId: "video-director", workspace, pool }),
      /escapes|missing/i,
    );

    const assembled = await studio.execute("edit", { projectId: pid, action: "auto_assemble" }, { roleId: "video-director", workspace, pool });
    assert.match(assembled, /Auto-assembled timeline/);

    const rendered = await studio.execute("edit", { projectId: pid, action: "render" }, { roleId: "video-director", workspace, pool });
    assert.match(rendered, /Rendered composite/);
    const renderId = /VIDEO_ASSET [0-9a-f-]+ (a_[0-9a-f]+)/i.exec(rendered)![1];

    const opt = await studio.execute("optimize", { projectId: pid, assetId: renderId }, { roleId: "video-director", workspace, pool });
    assert.match(opt, /fastStart=true/);
    const optId = /VIDEO_ASSET [0-9a-f-]+ (a_[0-9a-f]+)/i.exec(opt)![1];

    await studio.execute("review", { projectId: pid, assetId: optId }, { roleId: "video-director", workspace, pool });
    studio.approve(workspace, pid, optId, "Reviewed fallback render");

    const exported = await studio.execute("export", { projectId: pid, assetId: optId }, { roleId: "video-director", workspace, pool });
    assert.match(exported, /Exported playable MP4/);
    proj = studio.projectFor(workspace, pid);
    assert.ok(proj.export?.file && existsSync(join(workspace, proj.export.file)));
    assert.ok(proj.export?.srtFile && existsSync(join(workspace, proj.export.srtFile)));
    assert.ok(proj.export?.vttFile && existsSync(join(workspace, proj.export.vttFile)));
    assert.ok(proj.export?.edlFile && existsSync(join(workspace, proj.export.edlFile)));
    const vttText = readFileSync(join(workspace, proj.export.vttFile), "utf8");
    assert.match(vttText, /^WEBVTT/);
  } finally {
    if (prevFfmpeg === undefined) delete process.env.CRANE_FFMPEG_PATH;
    else process.env.CRANE_FFMPEG_PATH = prevFfmpeg;
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("HTTP Video Studio routes support planning, edit, optimize, RFC 9110 Range 206/416, and reject cross-site POST", async (t) => {
  const { home, rolesDir } = tempHome([{ id: "video-director", name: "Director", persona: "p", runtime: "agent", accounts: [], tools: [] }]);
  const prevFfmpeg = process.env.CRANE_FFMPEG_PATH;
  process.env.CRANE_FFMPEG_PATH = "none";
  const crane = new Crane({ home, rolesDir });
  const workspace = crane.agent("video-director").role.workspace!;
  const { server, port, devices } = await startServer(crane, { port: 0, automations: false });
  t.after(() => {
    server.close();
    if (prevFfmpeg === undefined) delete process.env.CRANE_FFMPEG_PATH;
    else process.env.CRANE_FFMPEG_PATH = prevFfmpeg;
    rmSync(home, { recursive: true, force: true });
  });

  const { token } = devices.create("Phone");
  const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const base = `http://127.0.0.1:${port}/api/roles/video-director/video/projects`;

  // Cross-site POST rejected
  const xsite = await fetch(base, {
    method: "POST",
    headers: { ...auth, "sec-fetch-site": "cross-site", origin: "https://evil.example" },
    body: JSON.stringify({ brief: "hack" }),
  });
  assert.equal(xsite.status, 403);

  const createdRes = await fetch(base, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ brief: "15s 抖音极简台灯广告" }),
  });
  assert.equal(createdRes.status, 201);
  const created = await createdRes.json() as any;
  assert.equal(created.style.aspectRatio, "9:16");

  writeFileSync(join(workspace, "raw.mp4"), makeLateMoovMp4(2500));
  const studio = new VideoStudio();
  await studio.execute("project", { action: "import_asset", projectId: created.id, path: "raw.mp4", shotId: created.shots[0].id }, { roleId: "video-director", workspace, pool: new AccountPool([]) });

  const editedRes = await fetch(`${base}/${created.id}/edit`, { method: "POST", headers: auth, body: JSON.stringify({ action: "render" }) });
  assert.equal(editedRes.status, 200);
  const edited = await editedRes.json() as any;
  assert.ok(edited.timeline.renderAssetId);

  const optRes = await fetch(`${base}/${created.id}/optimize`, { method: "POST", headers: auth, body: JSON.stringify({ action: "optimize" }) });
  assert.equal(optRes.status, 200);
  const opt = await optRes.json() as any;
  const aid = opt.timeline.optimizedAssetId;
  assert.ok(aid);

  const assetUrl = `${base}/${created.id}/assets/${aid}`;
  const r206 = await fetch(assetUrl, { headers: { authorization: `Bearer ${token}`, range: "bytes=0-15" } });
  assert.equal(r206.status, 206);
  assert.equal(r206.headers.get("accept-ranges"), "bytes");
  assert.match(r206.headers.get("content-range")!, /^bytes 0-15\//);
  assert.equal(Buffer.from(await r206.arrayBuffer()).length, 16);

  const r416 = await fetch(assetUrl, { headers: { authorization: `Bearer ${token}`, range: "bytes=9999999-10000000" } });
  assert.equal(r416.status, 416);
});

test("real FFmpeg InkoAI autopilot localMotionPreview renders playable H.264/AAC MP4 end-to-end", async (t) => {
  const ff = process.env.CRANE_TEST_FFMPEG;
  if (!ff || !existsSync(ff)) { t.skip("CRANE_TEST_FFMPEG not set"); return; }
  const prev = process.env.CRANE_FFMPEG_PATH;
  process.env.CRANE_FFMPEG_PATH = ff;
  const workspace = mkdtempSync(join(tmpdir(), "crane-inko-ffmpeg-"));
  const studio = new VideoStudio();
  const pool = new AccountPool([]);
  try {
    const out = await studio.execute("autopilot", { prompt: "做一条 10 秒温暖书房短片 16:9", shotCount: 2, localMotionPreview: true }, { roleId: "video-director", workspace, pool });
    const pid = /VIDEO_PROJECT ([0-9a-f-]{36})/i.exec(out)![1];
    const proj = studio.projectFor(workspace, pid);
    const aid = proj.timeline?.optimizedAssetId || proj.timeline?.renderAssetId;
    assert.ok(aid);
    const { path: mp4Path } = studio.assetPath(workspace, pid, aid!);
    const mp4Bytes = readFileSync(mp4Path);
    assert.equal(inspectMp4(mp4Bytes).fastStart, true);
    const probe = await probeMediaWithFfmpeg(ff, mp4Path);
    assert.equal(probe.hasVideo, true);
    assert.ok((probe.durationSec ?? 0) > 2);

    studio.approve(workspace, pid, aid!, "Verified real FFmpeg render");
    const exp = await studio.execute("export", { projectId: pid, assetId: aid }, { roleId: "video-director", workspace, pool });
    assert.match(exp, /Exported playable MP4/);
  } finally {
    if (prev === undefined) delete process.env.CRANE_FFMPEG_PATH;
    else process.env.CRANE_FFMPEG_PATH = prev;
    rmSync(workspace, { recursive: true, force: true });
  }
});
