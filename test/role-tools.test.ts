import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_TOOLS, toolsFor } from "../src/tools/index.ts";

const ws = mkdtempSync(join(tmpdir(), "crane-roletools-"));
const ctx = { workspace: ws } as any;
const run = (name: string, args: any) => BUILTIN_TOOLS[name].run(args, ctx);

test("video_check_shots: a registered read-only tool that validates a workspace shots.json", async () => {
  assert.equal(BUILTIN_TOOLS.video_check_shots.risk, "read");
  writeFileSync(join(ws, "shots.json"), JSON.stringify({ shots: [{ id: "a", visual: "鹤", duration: 3 }] }));
  assert.equal(await run("video_check_shots", { path: "shots.json" }), "分镜校验：通过");
  writeFileSync(join(ws, "bad.json"), JSON.stringify([{ id: "a", visual: "", duration: 0 }]));
  assert.match(await run("video_check_shots", { path: "bad.json" }), /^分镜校验：未通过（2 项）/);
  await assert.rejects(run("video_check_shots", { path: "../etc/passwd" }), /outside the workspace/);
});

test("video_align_durations: returns shots with durations from the measured voice-over", async () => {
  writeFileSync(join(ws, "s2.json"), JSON.stringify({ shots: [{ id: "a", visual: "x", duration: 5 }] }));
  const out = JSON.parse(await run("video_align_durations", { path: "s2.json", voice_ms: { a: 2650 } }));
  assert.equal(out.shots[0].duration, 3);
});

test("video_estimate_cost: under the cap reports the cost; over the cap tells the role to stop and ask", async () => {
  writeFileSync(join(ws, "s3.json"), JSON.stringify([{ id: "a", visual: "x", duration: 3 }, { id: "b", visual: "y", duration: 2 }]));
  assert.equal(await run("video_estimate_cost", { path: "s3.json", price_per_second: 0.5, takes: 2, max_cost: 10 }), "预计费用 5（上限 10 以内）");
  assert.match(await run("video_estimate_cost", { path: "s3.json", price_per_second: 0.5, takes: 2, max_cost: 4 }), /^预计费用 5，超过上限 4：先停下/);
});

test("video_qa: ffprobe JSON maps to the QA fields; a missing ffprobe or file fails with a clear message", async () => {
  const { probeInfoFrom } = await import("../src/tools/roles.ts");
  assert.deepEqual(probeInfoFrom({ format: { duration: "5.2" }, streams: [{ codec_type: "video", width: 1080, height: 1920 }, { codec_type: "audio", duration: "5.25" }] }), { duration: 5.2, width: 1080, height: 1920, audioDuration: 5.25 });
  await assert.rejects(run("video_qa", { video: "none.mp4", shots: "s3.json", width: 1080, height: 1920 }), /ffprobe failed/);
});

test("video_subtitle_check: .srt cues are parsed and checked for overflow and reading time", async () => {
  writeFileSync(join(ws, "a.srt"), "1\n00:00:00,000 --> 00:00:02,000\n鹤立水边，静待天明。\n\n2\n00:00:02,000 --> 00:00:02,500\n" + "很长的字幕".repeat(12) + "\n");
  const out = await run("video_subtitle_check", { path: "a.srt", width: 1080, font_px: 54 });
  assert.match(out, /^字幕检查：未通过（2 项）/); assert.match(out, /第 2 条字幕/);
});

test("design_token_lint: lints several stylesheets and names file:line", async () => {
  writeFileSync(join(ws, "a.css"), ".a { color: var(--ink); }\n.b { color: #fff; }");
  writeFileSync(join(ws, "b.css"), ".c { padding: 12px; }");
  const out = await run("design_token_lint", { paths: ["a.css", "b.css"] });
  assert.match(out, /^设计 token 检查：未通过（2 项）/); assert.match(out, /a\.css:2/); assert.match(out, /b\.css:1/);
});

test("design_contrast: lists only the pairs below the WCAG threshold", async () => {
  assert.equal(await run("design_contrast", { pairs: [{ fg: "#24221E", bg: "#F7F3EA" }] }), "对比度检查：通过");
  assert.match(await run("design_contrast", { pairs: [{ fg: "#B0A898", bg: "#F7F3EA" }, { fg: "#8A806C", bg: "#F7F3EA", large: true }] }), /^对比度检查：未通过（1 项）\n- #B0A898 on #F7F3EA/);
});

test("research_refs: lists DOIs and arXiv ids from a file or text", async () => {
  writeFileSync(join(ws, "draft.md"), "见 doi:10.1145/3592979.3593401 与 arXiv:2512.24601。");
  assert.equal(await run("research_refs", { path: "draft.md" }), "DOI 1 个：10.1145/3592979.3593401\narXiv 1 个：2512.24601");
  assert.equal(await run("research_refs", { text: "无引用" }), "DOI 0 个：无\narXiv 0 个：无");
});

test("research_lookup: CrossRef / arXiv answers become pass / warn / fail (network mocked)", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string) => (String(u).includes("crossref") ? { ok: true, json: async () => ({ message: { title: ["Recursive Language Models"] } }) } : { ok: true, text: async () => "<feed><entry><title>Deep Residual Learning</title></entry></feed>" })) as any;
  try {
    assert.equal(await run("research_lookup", { doi: "10.1/x", title: "Recursive Language Models" }), "通过（CrossRef）：查到「Recursive Language Models」");
    assert.match(await run("research_lookup", { arxiv: "1512.03385", title: "Attention Is All You Need" }), /^失败（arXiv）/);
  } finally { globalThis.fetch = real; }
  assert.equal(BUILTIN_TOOLS.research_lookup.risk, "net");
});

test("research_claims: uncited conclusions and conflicting numbers fail the draft", async () => {
  assert.equal(await run("research_claims", { text: "命中率为 97% [2]。" }), "论断与数字检查：通过");
  const out = await run("research_claims", { text: "该方法显著提高了命中率。命中率为 73.5% [1]。命中率为 75% [2]。" });
  assert.match(out, /未引用的论断占 33%/); assert.match(out, /未引用：该方法显著提高了命中率。/); assert.match(out, /数值不一致：命中率：73\.5 \/ 75%/);
});

test("research_lookup caches by id: a second lookup of the same DOI makes no network call", async () => {
  const real = globalThis.fetch; let calls = 0;
  globalThis.fetch = (async () => { calls++; return { ok: true, json: async () => ({ message: { title: ["Cached Paper"] } }) }; }) as any;
  try {
    await run("research_lookup", { doi: "10.9/cache", title: "Cached Paper" });
    assert.match(await run("research_lookup", { doi: "10.9/CACHE", title: "Cached Paper" }), /^通过（CrossRef，缓存）/);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = real; }
});

test("role check tools are opt-in: \"*\" leaves them out, listing one by name adds it", () => {
  const all = toolsFor(["*"]).map((t) => t.name);
  assert.ok(all.includes("read_file") && !all.includes("design_contrast") && !all.includes("video_qa"));
  const designer = toolsFor(["*", "design_contrast", "design_token_lint"]).map((t) => t.name);
  assert.ok(designer.includes("design_contrast") && designer.includes("design_token_lint") && !designer.includes("video_qa"));
  assert.deepEqual(toolsFor(["video_qa"]).map((t) => t.name), ["video_qa"]);
});

test("role check tools: read-only except the one that goes online; descriptions stay short to keep prefixes small", async () => {
  const { ROLE_CHECK_TOOLS } = await import("../src/tools/roles.ts");
  for (const [n, tool] of Object.entries(ROLE_CHECK_TOOLS) as [string, any][]) {
    assert.equal(tool.risk, n === "research_lookup" ? "net" : "read", n);
    assert.ok(tool.description.length <= 320, `${n}: ${tool.description.length}`);
    assert.equal(BUILTIN_TOOLS[n], tool);
  }
});

test("video_check_shots also checks the agreed length (±10%) and that referenced images exist", async () => {
  writeFileSync(join(ws, "ref.png"), "x");
  writeFileSync(join(ws, "s4.json"), JSON.stringify([{ id: "a", visual: "x", duration: 3, refs: ["ref.png"] }, { id: "b", visual: "y", duration: 3, refs: ["missing.png"] }]));
  const out = await run("video_check_shots", { path: "s4.json", target_seconds: 15 });
  assert.match(out, /分镜合计 6 秒，与约定的 15 秒相差超过 10%/); assert.match(out, /镜头 b 引用的参考图不存在：missing\.png/); assert.doesNotMatch(out, /ref\.png/);
});

test("design_token_lint with dir lints every stylesheet under the folder", async () => {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(join(ws, "styles/sub"), { recursive: true });
  writeFileSync(join(ws, "styles/a.css"), ".a { color: #123456; }"); writeFileSync(join(ws, "styles/sub/b.scss"), ".b { margin: 8px; }");
  const out = await run("design_token_lint", { dir: "styles" });
  assert.match(out, /未通过（2 项）/); assert.match(out, /styles\/a\.css:1/); assert.match(out, /styles\/sub\/b\.scss:1/);
});

test("video_qa deep check counts black and silent segments from ffmpeg's detector log", async () => {
  const { countDetections } = await import("../src/tools/roles.ts");
  assert.deepEqual(countDetections("[blackdetect] black_start:0 black_end:0.6\n[silencedetect] silence_start: 2.0\n[silencedetect] silence_start: 9.1"), { black: 1, silent: 2 });
  assert.deepEqual(countDetections(""), { black: 0, silent: 0 });
});

test("video_estimate_cost refuses a zero or missing price instead of estimating 0", async () => {
  await assert.rejects(run("video_estimate_cost", { path: "s3.json", price_per_second: 0 }), /positive number/);
  await assert.rejects(run("video_estimate_cost", { path: "s3.json" }), /positive number/);
});

test("research_lookup falls back to DataCite for DOIs CrossRef does not index (arXiv 10.48550)", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (u: string) => String(u).includes("crossref") ? { ok: false, json: async () => ({}) } : { ok: true, json: async () => ({ data: { attributes: { titles: [{ title: "Attention Is All You Need" }] } } }) }) as any;
  try { assert.equal(await run("research_lookup", { doi: "10.48550/arXiv.1706.03762", title: "Attention Is All You Need" }), "通过（DataCite）：查到「Attention Is All You Need」"); }
  finally { globalThis.fetch = real; }
});

test("research_lookup: a sentence passed as the title gives a warning to recheck, not a fabricated-reference fail", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => ({ ok: true, text: async () => "<feed><entry><title>Recursive Language Models</title></entry></feed>" })) as any;
  try { assert.match(await run("research_lookup", { arxiv: "2512.24601", title: "递归语言模型把超长输入放进 REPL 环境，由模型写代码切分处理" }), /^警告（arXiv）：查到「Recursive Language Models」，但传入的 title 像一句正文/); }
  finally { globalThis.fetch = real; }
});
