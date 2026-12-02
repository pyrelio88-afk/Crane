import { test } from "node:test";
import assert from "node:assert/strict";
import { validateShots, alignDurations, qaReport, estimateVideoCost, subtitleIssues } from "../src/roles/video.ts";

test("video shots: a good list passes; missing fields, duplicate ids, bad durations and transitions are named", () => {
  assert.deepEqual(validateShots({ shots: [{ id: "s1", visual: "鹤立水边", duration: 3, transition: "fade" }, { id: "s2", visual: "飞起", duration: 2.5 }] }), []);
  const e = validateShots([{ id: "s1", visual: "", duration: 0 }, { id: "s1", visual: "x", duration: 3, transition: "spin" }]);
  assert.equal(e.length, 4);
  assert.match(e.join("|"), /缺少画面描述/); assert.match(e.join("|"), /id「s1」重复/); assert.match(e.join("|"), /转场「spin」/);
  assert.deepEqual(validateShots([]), ["至少要有 1 个镜头"]);
  assert.equal(validateShots("x").length, 1);
});

test("video durations follow the measured voice-over, plus a short pad; shots without voice keep theirs", () => {
  const shots = [{ id: "a", visual: "x", duration: 5 }, { id: "b", visual: "y", duration: 4 }];
  const out = alignDurations(shots, { a: 2650 });
  assert.equal(out[0].duration, 3); assert.equal(out[1].duration, 4); assert.equal(shots[0].duration, 5);
});

test("video QA: a matching render passes; drift, size, black frames and silence are reported", () => {
  const shots = [{ id: "a", visual: "x", duration: 3 }, { id: "b", visual: "y", duration: 2 }];
  assert.deepEqual(qaReport({ duration: 5.2, width: 1080, height: 1920, audioDuration: 5.25 }, shots, { width: 1080, height: 1920 }), []);
  const bad = qaReport({ duration: 6, width: 720, height: 1280, audioDuration: 5.7, blackSegments: 1, silentSegments: 2 }, shots, { width: 1080, height: 1920 });
  assert.equal(bad.length, 5);
});

test("video cost is estimated before generating and flagged over the cap", () => {
  const shots = [{ id: "a", visual: "x", duration: 3 }, { id: "b", visual: "y", duration: 2 }];
  assert.deepEqual(estimateVideoCost(shots, 0.5, 2, 10), { cost: 5, over: false });
  assert.deepEqual(estimateVideoCost(shots, 0.5, 2, 4), { cost: 5, over: true });
});

test("video subtitles: too many lines or too little time are reported", () => {
  assert.deepEqual(subtitleIssues([{ text: "鹤立水边，静待天明。", seconds: 2 }], 1080, 54), []);
  const e = subtitleIssues([{ text: "这是一条非常非常长的字幕".repeat(5), seconds: 1 }], 1080, 54);
  assert.equal(e.length, 2);
});
