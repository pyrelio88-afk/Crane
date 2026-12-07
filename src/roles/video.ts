/**
 * 视频导演角色的工作流积木（纯函数，无网络）。参照 openmotion 的 Motion.md、Pilipili-AutoVideo「先配音量时长、再按时长生视频」、
 * adgen「每步先估费」、ai-film-director 的分镜 schema 校验。流程：脚本 → shots.json → 参考图 → 配音 → 关键帧 → 图生视频 → 合成 → 质检。
 */
export interface Shot { id: string; visual: string; narration?: string; duration: number; transition?: string; prompt?: string; refs?: string[] }
export const TRANSITIONS = ["cut", "fade", "dissolve", "wipe", "slide", "zoom"] as const;

/** 分镜校验。返回错误列表，空数组即通过。 */
export function validateShots(input: unknown): string[] {
  const errs: string[] = [];
  const shots = (input && typeof input === "object" && Array.isArray((input as { shots?: unknown }).shots)) ? (input as { shots: unknown[] }).shots : Array.isArray(input) ? input : null;
  if (!shots) return ["shots.json 需要是数组，或带 shots 数组的对象"];
  if (!shots.length) return ["至少要有 1 个镜头"];
  const seen = new Set<string>();
  shots.forEach((s, i) => {
    const at = `第 ${i + 1} 个镜头`;
    if (!s || typeof s !== "object") { errs.push(`${at}不是对象`); return; }
    const o = s as Partial<Shot>;
    if (typeof o.id !== "string" || !o.id.trim()) errs.push(`${at}缺少 id`);
    else if (seen.has(o.id)) errs.push(`${at}的 id「${o.id}」重复`); else seen.add(o.id);
    if (typeof o.visual !== "string" || !o.visual.trim()) errs.push(`${at}缺少画面描述 visual`);
    if (typeof o.duration !== "number" || !(o.duration > 0) || o.duration > 60) errs.push(`${at}的时长 duration 应在 0–60 秒之间`);
    if (o.transition !== undefined && !(TRANSITIONS as readonly string[]).includes(o.transition)) errs.push(`${at}的转场「${o.transition}」不在 ${TRANSITIONS.join(" / ")} 之内`);
  });
  return errs;
}

/**
 * 先生成配音、量出每段实际毫秒数，再把镜头时长改成「配音时长 + 留白」，
 * 图生视频按这个时长生成，音画天然对齐。没有配音的镜头保持原时长。返回新数组，不改入参。
 */
export function alignDurations(shots: Shot[], voiceMs: Record<string, number>, padMs = 300): Shot[] {
  return shots.map((s) => {
    const ms = voiceMs[s.id];
    return typeof ms === "number" && ms > 0 ? { ...s, duration: Math.round((ms + padMs) / 100) / 10 } : { ...s };
  });
}

export interface ProbeInfo { duration: number; width: number; height: number; audioDuration?: number; blackSegments?: number; silentSegments?: number }
/**
 * 成片自动质检（输入是 ffprobe / blackdetect / silencedetect 的结果）。时长与分镜合计相差 ≤ 0.5 秒、
 * 音画差 < 100ms、分辨率符合目标、没有黑帧段和静音段；返回问题清单，空即通过。
 */
export function qaReport(p: ProbeInfo, shots: Shot[], target: { width: number; height: number }): string[] {
  const issues: string[] = [];
  const planned = shots.reduce((n, s) => n + (s.duration || 0), 0);
  if (Math.abs(p.duration - planned) > 0.5) issues.push(`成片 ${p.duration.toFixed(1)} 秒，分镜合计 ${planned.toFixed(1)} 秒，相差超过 0.5 秒`);
  if (typeof p.audioDuration === "number" && Math.abs(p.audioDuration - p.duration) >= 0.1) issues.push(`音画差 ${Math.round(Math.abs(p.audioDuration - p.duration) * 1000)}ms，应小于 100ms`);
  if (p.width !== target.width || p.height !== target.height) issues.push(`分辨率 ${p.width}×${p.height}，目标 ${target.width}×${target.height}`);
  if (p.blackSegments) issues.push(`检测到 ${p.blackSegments} 段黑帧`);
  if (p.silentSegments) issues.push(`检测到 ${p.silentSegments} 段静音`);
  return issues;
}

/**
 * 图生视频按秒计费，调用前先估费；超过上限就停下来问用户，不默默花钱。
 * pricePerSecond 是该模型每秒价格，takes 是每镜生成几条候选。
 */
export function estimateVideoCost(shots: Shot[], pricePerSecond: number, takes = 1, maxCost?: number): { cost: number; over: boolean } {
  const cost = Math.round(shots.reduce((n, s) => n + Math.max(0, s.duration || 0), 0) * pricePerSecond * Math.max(1, takes) * 100) / 100;
  return { cost, over: typeof maxCost === "number" && cost > maxCost };
}

/** 字幕越界检查。按画面宽度估算每行可放字数（中文按 1 字宽、拉丁按 0.55 字宽），超过 maxLines 行或单条显示时长不足（< 每字 0.12 秒）的列出。 */
export function subtitleIssues(subs: { text: string; seconds: number }[], width: number, fontPx: number, maxLines = 2): string[] {
  const perLine = Math.max(1, Math.floor((width * 0.9) / fontPx));
  return subs.flatMap((s, i) => {
    const units = [...s.text].reduce((n, ch) => n + (/[\u0000-\u024f]/.test(ch) ? 0.55 : 1), 0);
    const lines = Math.ceil(units / perLine), out: string[] = [];
    if (lines > maxLines) out.push(`第 ${i + 1} 条字幕需 ${lines} 行，超过 ${maxLines} 行`);
    if (s.seconds < [...s.text].length * 0.12) out.push(`第 ${i + 1} 条字幕显示 ${s.seconds} 秒，读不完`);
    return out;
  });
}
