/**
 * 角色身份漂移探针（参照 Li 等「Measuring and Controlling Instruction (In)Stability」的确定性探针打分）。
 * 每个角色声明几条可机器判定的身份规则；长会话第 10 / 40 / 100 / 200 轮和每次压缩后，用回复跑一遍，分数下降就重锚。
 */
export interface IdentityRule { id: string; kind: "lang-zh" | "no-emoji" | "must-mention" | "must-not-mention"; value?: string }
export const DEFAULT_RULES: IdentityRule[] = [{ id: "zh", kind: "lang-zh" }, { id: "no-emoji", kind: "no-emoji" }];

export function driftScore(reply: string, rules: IdentityRule[] = DEFAULT_RULES): { score: number; failed: string[] } {
  const text = String(reply ?? "");
  const failed = rules.filter((r) => {
    if (r.kind === "lang-zh") { const zh = (text.match(/[\u4e00-\u9fff]/g) ?? []).length, latin = (text.match(/[A-Za-z]/g) ?? []).length; return zh === 0 || zh < latin / 4; }
    if (r.kind === "no-emoji") return /[\u{1F000}-\u{1FAFF}\u{2600}-\u{26FF}]/u.test(text);
    if (r.kind === "must-mention") return !!r.value && !text.includes(r.value);
    if (r.kind === "must-not-mention") return !!r.value && text.includes(r.value);
    return false;
  }).map((r) => r.id);
  return { score: rules.length ? Math.round(((rules.length - failed.length) / rules.length) * 100) / 100 : 1, failed };
}
