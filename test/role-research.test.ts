import { test } from "node:test";
import assert from "node:assert/strict";
import { parseReferences, titleSimilarity, citationVerdict, numberConflicts, sharesSumOk, uncitedClaims, writerGate } from "../src/roles/research.ts";

test("research: DOIs and arXiv ids are extracted, deduplicated, trailing punctuation removed", () => {
  const r = parseReferences("见 doi:10.1145/3592979.3593401。另见 https://doi.org/10.1145/3592979.3593401, arXiv:2512.24601v2 与 https://arxiv.org/abs/2402.10962。");
  assert.deepEqual(r.dois, ["10.1145/3592979.3593401"]);
  assert.deepEqual(r.arxiv, ["2512.24601", "2402.10962"]);
  assert.deepEqual(parseReferences(""), { dois: [], arxiv: [] });
});

test("research: title similarity and the pass / warn / fail verdict for a looked-up reference", () => {
  assert.equal(titleSimilarity("Recursive Language Models", "recursive language models"), 1);
  assert.equal(citationVerdict("Recursive Language Models", "Recursive Language Models."), "pass");
  assert.equal(citationVerdict("Measuring and Controlling Instruction Instability in Language Model Dialogs", "Measuring Instruction Instability in Dialogs"), "warn");
  assert.equal(citationVerdict("Attention Is All You Need", "Deep Residual Learning for Image Recognition"), "fail");
  assert.equal(citationVerdict("x", null), "fail");
});

test("research: the same metric with two values is flagged; shares must add up", () => {
  assert.deepEqual(numberConflicts("缓存命中率为 73.5%。……综上，缓存命中率为 75%。"), ["缓存命中率：73.5 / 75%"]);
  assert.deepEqual(numberConflicts("命中率为 73.5%，延迟为 120ms，命中率为 73.5%。"), []);
  assert.equal(sharesSumOk([33.3, 33.3, 33.4]), true);
  assert.equal(sharesSumOk([40, 40, 30]), false);
});

test("research: claims with numbers or conclusions need a citation; too many uncited claims fail", () => {
  const ok = uncitedClaims("递归语言模型在 1000 万 token 任务上得分 91.3 [3]。压缩式方法为 70.5 (Zhang, 2025)。");
  assert.deepEqual(ok, { uncited: [], share: 0, pass: true });
  const bad = uncitedClaims("该方法显著提高了命中率。缓存命中率达到 97% [2]。");
  assert.equal(bad.pass, false); assert.deepEqual(bad.uncited, ["该方法显著提高了命中率。"]);
});

test("research: citation identifiers (arXiv:…, doi:…) are not mistaken for conflicting metric values", () => {
  assert.deepEqual(numberConflicts("方法见 arXiv:2512.24601。另见 arXiv:1706.03762 与 doi:10.1145/1。命中率为 97% [1]。"), []);
  assert.deepEqual(numberConflicts("命中率为 60%。后续复测中，命中率为 70%。"), ["命中率：60 / 70%"]);
});

test("research: first-party results count as sourced, so no paper gets stapled onto the authors' own numbers", () => {
  assert.equal(uncitedClaims("在我们的测试中，命中率为 77%。").pass, true);
  assert.equal(uncitedClaims("本项目实测延迟降低 30%。").pass, true);
  assert.equal(uncitedClaims("该方法显著提高了效果。").pass, false);
});

test("research: writer finish gate blocks an unfixed draft and accepts a fixed one", () => {
  assert.deepEqual(writerGate([], [], true), ["检查未通过，但本轮没有修改任何稿件"]);
  assert.deepEqual(writerGate([], [], false), []);
  const bad = writerGate([{ path: "draft.md", text: "该方法显著提高了效果。命中率为 60%。命中率为 70%。\n参考：10.9199/fake.1" }], ["10.9199/fake.1"], true);
  assert.equal(bad.length, 3);
  const good = writerGate([{ path: "draft.md", text: "该方法旨在复用中间结果（arXiv:1706.03762）。在我们的测试中，命中率为 70%。\n参考：10.9199/fake.1【待核实】" }], ["10.9199/fake.1"], false);
  assert.deepEqual(good, []);
});
