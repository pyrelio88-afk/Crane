/**
 * 研究员角色的客观核验积木（纯函数）。参照 refchecker / hallucite / bibtex-verifier：先确定性地抽取和比对，
 * 只有对不上的条目才交给模型或人工；「查不到」不等于「编造」，分通过 / 警告 / 失败三档。
 */
export interface RefIds { dois: string[]; arxiv: string[] }

/** 从参考文献或正文里抽出 DOI 与 arXiv 编号（去重、去结尾标点）。 */
export function parseReferences(text: string): RefIds {
  const t = String(text ?? "");
  const dois = [...new Set((t.match(/\b10\.\d{4,9}\/[^\s"<>\u3000-\u9fff\uff00-\uffef]+/g) ?? []).map((d) => d.replace(/[.,;:)\]}>。，；）]+$/, "").toLowerCase()))];
  const arxiv = [...new Set([...(t.matchAll(/arxiv(?:\.org\/(?:abs|pdf)\/|:\s*|\s+)(\d{4}\.\d{4,5})(v\d+)?/gi))].map((m) => m[1]))];
  return { dois, arxiv };
}

/** 标题相似度（规范化后按词 / 汉字的 Jaccard）与三档判定：≥0.8 通过、0.5–0.8 警告、其余失败（bibtex-verifier 的阈值思路）。 */
export function titleSimilarity(a: string, b: string): number {
  const toks = (s: string) => new Set((String(s ?? "").toLowerCase().normalize("NFKC").match(/[a-z0-9]+|[\u4e00-\u9fff]/g) ?? []));
  const A = toks(a), B = toks(b);
  if (!A.size || !B.size) return 0;
  let inter = 0; for (const x of A) if (B.has(x)) inter++;
  return Math.round((inter / (A.size + B.size - inter)) * 1000) / 1000;
}
export function citationVerdict(claimedTitle: string, foundTitle: string | null): "pass" | "warn" | "fail" {
  if (!foundTitle) return "fail";
  const s = titleSimilarity(claimedTitle, foundTitle);
  return s >= 0.8 ? "pass" : s >= 0.5 ? "warn" : "fail";
}

/**
 * 数字一致性。同一个指标（「指标名 + 数字 + 单位」）在全文出现不同取值即报出；一组百分比被声明为构成整体
 * （传入 shares）时，加总应在 100 ± tolerance 之内。
 */
export function numberConflicts(text: string): string[] {
  const seen = new Map<string, Set<string>>();
  for (const m of String(text ?? "").matchAll(/([\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z\s-]{1,20}?)(?:为|是|达到|约|=|:|：)\s*(\d+(?:\.\d+)?)\s*(%|％|ms|秒|万|亿|倍|token)?/g)) {
    const name = m[1].trim().toLowerCase();
    // identifiers are not metrics — "arXiv:2512.24601" and "doi:10.…" made every draft with two citations "conflict"
    if (/(^|\s)(arxiv|doi|isbn|issn|pmid|id|编号|版本|v)$/.test(name)) continue;
    const key = name + "|" + (m[3] ?? "").replace("％", "%");
    const v = seen.get(key) ?? new Set<string>(); v.add(m[2]); seen.set(key, v);
  }
  return [...seen].filter(([, v]) => v.size > 1).map(([k, v]) => `${k.split("|")[0]}：${[...v].join(" / ")}${k.split("|")[1]}`);
}
export function sharesSumOk(shares: number[], tolerance = 1): boolean {
  return Math.abs(shares.reduce((a, b) => a + b, 0) - 100) <= tolerance;
}

/**
 * 论断覆盖率。把正文按句切开，含数字 / 结论性用语（表明、证明、提高、降低、显著 …）的句子必须带引用标记
 * （[1]、[12, 13]、(Author, 2024)、DOI / arXiv）；没带的列出，比例超过 10% 判失败（调研流水线的规则）。
 */
export function uncitedClaims(text: string, maxShare = 0.1): { uncited: string[]; share: number; pass: boolean } {
  const sents = String(text ?? "").split(/(?<=[。！？!?])|(?<=\.)\s+/).map((x) => x.trim()).filter((x) => x.length > 6);
  const claimy = sents.filter((x) => /\d|表明|证明|显示|提高|降低|显著|优于|导致|shows?|proves?|improv|reduc|outperform|significant/i.test(x));
  // first-party results ("在我们的测试中…", "本项目实测", "our experiments") are sourced by the authors themselves; demanding a
  // citation pushed the model to staple an unrelated paper onto its own numbers. They count as sourced, not as uncited claims.
  const ownData = /我们的(测试|实验|实测|复测)|本(项目|文|研究)的?(测试|实验|实测|数据)|本项目实测|自测|\bour (experiments?|tests?|measurements?)\b|\bwe (measured|observed)\b/i;
  const cited = (x: string) => ownData.test(x) || /\[\d+(?:\s*[,，-]\s*\d+)*\]|\([A-Z][A-Za-z-]+(?: et al\.)?,? \d{4}\)|10\.\d{4,9}\/|arxiv/i.test(x);
  const uncited = claimy.filter((x) => !cited(x));
  const share = claimy.length ? Math.round((uncited.length / claimy.length) * 1000) / 1000 : 0;
  return { uncited, share, pass: share <= maxShare };
}

/**
 * 学者收工门禁。本轮改过的稿子必须满足：未引用论断 ≤10%、同一指标不出现两个取值、
 * 本轮查无此条的 DOI / arXiv 在同一行标【待核实】。lookup 失败、检查未通过却一处没改，也不许收工。
 */
export function writerGate(docs: { path: string; text: string }[], failedIds: string[], claimsFailed: boolean): string[] {
  const problems: string[] = [];
  if (!docs.length) { if (claimsFailed || failedIds.length) problems.push("检查未通过，但本轮没有修改任何稿件"); return problems; }
  for (const d of docs) {
    const u = uncitedClaims(d.text);
    if (!u.pass) problems.push(`${d.path}：未引用的论断占 ${Math.round(u.share * 100)}%（上限 10%）`);
    for (const c of numberConflicts(d.text)) problems.push(`${d.path}：数值不一致 ${c}`);
    for (const id of failedIds) {
      const lines = d.text.split("\n").filter((l) => l.includes(id));
      if (lines.some((l) => !/待核实/.test(l))) problems.push(`${d.path}：查无此条的 ${id} 未标【待核实】`);
    }
  }
  return problems;
}
