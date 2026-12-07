import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountPool } from "../src/accounts.ts";
import { VideoStudio } from "../src/video.ts";
import { Crane } from "../src/engine.ts";
import { DeviceStore } from "../src/auth.ts";
import { startServer } from "../src/server.ts";
import { tempHome } from "./helpers.ts";
import { randomUUID, createHash } from "node:crypto";

const mp4 = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]);

test("bundled video role includes the required tool surface", () => {
  const root = new URL("..", import.meta.url);
  const role = JSON.parse(readFileSync(new URL("roles/video-director.json", root), "utf8"));
  for (const tool of ["video_project", "video_generate_image", "video_edit_image", "video_generate_clip", "video_job_status", "video_review", "video_export"])
    assert.ok(role.tools.includes(tool), `video-director has ${tool}`);
});

test("Wan image-to-video jobs persist media, enforce human approval, then export provenance", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crane-video-"));
  const requests: { url: string; method: string; body?: any; authorization?: string }[] = [];
  let taskNo = 0;
  const tasks = new Map<string, { model: string; url: string; mime: string }>();
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof URL ? input : String(input));
    const method = init?.method ?? "GET";
    requests.push({ url: url.toString(), method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}), authorization: new Headers(init?.headers).get("authorization") ?? undefined });
    if (url.hostname === "dashscope.aliyuncs.com" && method === "POST") {
      const body = JSON.parse(String(init?.body));
      const taskId = `task-${++taskNo}`;
      const video = body.model.startsWith("wan2.7-");
      tasks.set(taskId, { model: body.model, url: `https://result.aliyuncs.com/${taskId}.${video ? "mp4" : "png"}`, mime: video ? "video/mp4" : "image/png" });
      return Response.json({ output: { task_id: taskId, task_status: "PENDING" } });
    }
    if (url.hostname === "dashscope.aliyuncs.com" && url.pathname.startsWith("/api/v1/tasks/")) {
      const taskId = decodeURIComponent(url.pathname.split("/").at(-1)!);
      const task = tasks.get(taskId);
      assert.ok(task, "polls only known tasks");
      return Response.json({ output: { task_status: "SUCCEEDED", results: [{ url: task.url }] } });
    }
    if (url.hostname === "result.aliyuncs.com") {
      const isVideo = url.pathname.endsWith(".mp4");
      return new Response(isVideo ? mp4 : png, { headers: { "content-type": isVideo ? "video/mp4" : "image/png" } });
    }
    throw new Error(`unexpected fake URL: ${url}`);
  };
  const studio = new VideoStudio(fakeFetch, async (raw) => new URL(raw));
  const pool = new AccountPool([{ id: "dashscope-test", provider: "openai", model: "qwen-max", preset: "qwen-cn", apiKey: "test-secret" }]);
  const ctx = { roleId: "video-director", workspace, pool };

  try {
    const created = await studio.execute("project", { action: "create", title: "Rainy Hong Kong", brief: "A calm short film about a rainy night in Hong Kong." }, ctx);
    const projectId = created.match(/[0-9a-f]{8}-[0-9a-f-]{27}/i)?.[0];
    assert.ok(projectId, created);
    const added = await studio.execute("project", { action: "add_shot", projectId, shotTitle: "Neon tram", description: "A tram crosses a wet street.", prompt: "Cinematic rainy Hong Kong street, tram, neon reflections, 16:9" }, ctx);
    const shotId = added.match(/[0-9a-f]{8}-[0-9a-f-]{27}/i)?.[0];
    assert.ok(shotId, added);

    const imageSubmitted = await studio.execute("generate-image", { projectId, shotId, prompt: "A red tram under neon in the rain, cinematic 16:9" }, ctx);
    const imageJobId = imageSubmitted.match(/VIDEO_JOB [\w-]+ ([\w-]+)/)?.[1];
    assert.ok(imageJobId, imageSubmitted);
    assert.equal(requests.at(-1)?.body.model, "wan2.6-t2i");
    assert.equal(requests.at(-1)?.authorization, "Bearer test-secret");

    const imageDone = await studio.execute("job-status", { projectId, jobId: imageJobId }, ctx);
    const imageAssetId = imageDone.match(/VIDEO_ASSET [\w-]+ (a_[\da-f]+) image/)?.[1];
    assert.ok(imageAssetId, imageDone);
    const projectAfterImage = JSON.parse(await studio.execute("project", { action: "get", projectId }, ctx));
    assert.equal(projectAfterImage.assets.length, 1);
    assert.equal(projectAfterImage.assets[0].sourceUrl, undefined, "temporary signed provider URLs must not leave the studio");

    const clipSubmitted = await studio.execute("generate-clip", { projectId, shotId, referenceAssetId: imageAssetId, prompt: "The red tram moves slowly through the rain, cinematic, preserve the reference composition", durationSec: 5 }, ctx);
    const clipJobId = clipSubmitted.match(/VIDEO_JOB [\w-]+ ([\w-]+)/)?.[1];
    assert.ok(clipJobId, clipSubmitted);
    assert.equal(requests.at(-1)?.body.model, "wan2.7-i2v");
    assert.equal(requests.at(-1)?.body.input.media[0].type, "first_frame");

    const clipDone = await studio.execute("job-status", { projectId, jobId: clipJobId }, ctx);
    const videoAssetId = clipDone.match(/VIDEO_ASSET [\w-]+ (a_[\da-f]+) video/)?.[1];
    assert.ok(videoAssetId, clipDone);
    const { path: clipPath, asset } = studio.assetPath(workspace, projectId, videoAssetId);
    assert.equal(asset.mime, "video/mp4");
    assert.ok(existsSync(clipPath));
    assert.deepEqual(readFileSync(clipPath), mp4);

    const review = await studio.execute("review", { projectId, assetId: videoAssetId, notes: "Check audio and final frame." }, ctx);
    assert.match(review, /human review/i);
    await assert.rejects(studio.execute("export", { projectId, assetId: videoAssetId }, ctx), /must review the playable video/);
    studio.approve(workspace, projectId, videoAssetId, "Watched the full clip; approve export.");
    const exported = await studio.execute("export", { projectId, assetId: videoAssetId }, ctx);
    assert.match(exported, /Preview approved MP4/);
    assert.match(exported, /sha256 [a-f0-9]{64}/);
    const project = studio.projectFor(workspace, projectId);
    assert.equal(project.status, "exported");
    assert.equal(project.review?.status, "approved");
    assert.ok(existsSync(join(workspace, project.export!.file)));
    assert.ok(existsSync(join(workspace, `${project.export!.file}.manifest.json`)));
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
});

test("video generation obeys the role network allowlist before making requests", async () => {
  const workspace = mkdtempSync(join(tmpdir(), "crane-video-policy-"));
  let fetches = 0;
  const studio = new VideoStudio(async () => { fetches++; return Response.json({}); }, async (raw) => new URL(raw));
  const pool = new AccountPool([{ id: "dashscope-test", provider: "openai", model: "qwen-max", preset: "qwen-cn", apiKey: "test-secret" }]);
  try {
    const created = await studio.execute("project", { action: "create", title: "Policy", brief: "Policy test" }, { roleId: "video-director", workspace, pool });
    const projectId = created.match(/[0-9a-f]{8}-[0-9a-f-]{27}/i)![0];
    const added = await studio.execute("project", { action: "add_shot", projectId, shotTitle: "A shot", prompt: "A simple prompt" }, { roleId: "video-director", workspace, pool });
    const shotId = added.match(/[0-9a-f]{8}-[0-9a-f-]{27}/i)![0];
    await assert.rejects(studio.execute("generate-image", { projectId, shotId, prompt: "A simple prompt" }, {
      roleId: "video-director", workspace, pool, net: { egress: { mode: "allowlist", allow: ["api.github.com"] } },
    }), /allowlist/);
    assert.equal(fetches, 0);
  } finally { rmSync(workspace, { recursive: true, force: true }); }
});

test("authenticated phone API lists private-safe projects, streams assets, and records human approval", async () => {
  const { home, rolesDir } = tempHome([{ id: "video-director", name: "Director", persona: "director", runtime: "agent", accounts: [], tools: [] }]);
  const crane = new Crane({ home, rolesDir });
  const workspace = crane.agent("video-director").role.workspace!;
  const projectId = randomUUID(), assetId = "a_0123456789abcdef";
  const projectDir = join(workspace, ".crane", "video", "projects", projectId);
  const assetDir = join(projectDir, "assets");
  mkdirSync(assetDir, { recursive: true });
  writeFileSync(join(assetDir, `${assetId}.mp4`), mp4);
  writeFileSync(join(projectDir, "project.json"), JSON.stringify({
    version: 1, id: projectId, title: "Phone review", brief: "Test project", status: "review", createdAt: Date.now(), updatedAt: Date.now(),
    shots: [], jobs: [], review: { status: "pending", notes: "", at: Date.now() },
    assets: [{ id: assetId, kind: "video", file: `assets/${assetId}.mp4`, mime: "video/mp4", size: mp4.length, sha256: createHash("sha256").update(mp4).digest("hex"), createdAt: Date.now(), sourceUrl: "https://private-signed-url.example.invalid/file" }],
  }));
  assert.doesNotThrow(() => new VideoStudio().projectFor(workspace, projectId));
  const pairing = new DeviceStore(home).createPairing();
  const paired = new DeviceStore(home).redeem(pairing.code, "Phone")!;
  const { server, port } = await startServer(crane, { port: 0, automations: false });
  const base = `http://127.0.0.1:${port}/api/roles/video-director/video/projects`;
  const headers = { authorization: `Bearer ${paired.token}`, "content-type": "application/json" };
  try {
    assert.equal((await fetch(base)).status, 401);
    const listed = await (await fetch(base, { headers })).json() as any[];
    assert.equal(listed.length, 1, JSON.stringify({ listed, workspace, root: join(workspace, ".crane", "video", "projects") }));
    assert.equal(listed[0].assets[0].sourceUrl, undefined);
    const preview = await fetch(`${base}/${projectId}/assets/${assetId}`, { headers });
    assert.equal(preview.headers.get("content-type"), "video/mp4");
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), mp4);
    const reviewed = await fetch(`${base}/${projectId}/review`, { method: "POST", headers, body: JSON.stringify({ approved: true, assetId, notes: "Watched on phone" }) });
    assert.equal(reviewed.status, 200);
    const project = await reviewed.json() as any;
    assert.equal(project.review.status, "approved");
    assert.equal(project.review.notes, "Watched on phone");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  }
});
