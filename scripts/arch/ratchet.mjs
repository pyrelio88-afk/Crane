// 棘轮：把当前指标与 scripts/arch-baseline.json 比对（check），或把基线只往下调（update）。
// 规则：数值只降不升；集合（未用 keyframes、环、已知依赖违规、madge 无法解析项、knip 未使用文件/导出/类型名单）只减不增。
// 调高只能经 --allow-raise --reason="…"，并在基线的 raised 数组留下 { date, reason, items }。
// 基线中没有登记的文件：行数上限 newFileMaxLines（400），裸色 0，魔法圆角 0。CRLF 恒为 0。

/** 由当前指标生成一份“完整”的基线（update 时再与旧基线逐项比较，禁止调高）。 */
export function baselineFrom(cur, prev) {
  const cap = prev?.newFileMaxLines ?? 400;
  const pick = (o, keep) => Object.fromEntries(Object.entries(o).filter(([p, n]) => keep(p, n)).sort(([a], [b]) => a.localeCompare(b)));
  return {
    $comment: "R1-01 架构棘轮基线。只允许用 `node scripts/arch-metrics.mjs --update-baseline` 下调；调高需 --allow-raise --reason=\"…\"，理由与日期写入 raised 数组，合并前 Verifier 检查本文件 diff 中的任何上调。定义见 docs/architecture/METRICS.md。",
    version: 1,
    newFileMaxLines: cap,
    maxLines: pick(cur.lines, (_, n) => n > cap),
    rawHex: { css: pick(cur.rawHex.css, () => true), ts: pick(cur.rawHex.ts, () => true) },
    magicRadius: { css: pick(cur.magicRadius.css, () => true), tsx: pick(cur.magicRadius.tsx, () => true) },
    crlf: 0,
    unusedKeyframes: [...cur.unusedKeyframes],
    cycles: cur.cycles ?? prev?.cycles,
    knip: cur.knip?.withTests ? knipBaseline(cur.knip.withTests) : prev?.knip,
    dependencies: { knownViolations: cur.deps ? cur.deps.map((v) => withId(v, prev)).sort((a, b) => `${a.id ?? "~"}${depKey(a)}`.localeCompare(`${b.id ?? "~"}${depKey(b)}`)) : prev?.dependencies?.knownViolations ?? [] },
    // 每次 --allow-raise 追加一条 { date, reason, items }；下调或重写基线时原样保留，调高在 diff 里一眼可见。
    raised: [...(prev?.raised ?? [])],
  };
}

/** 允许引用旧圆角别名 var(--cr-r-*) 的文件与次数上限（不是棘轮，不进基线，--allow-raise 也不能放宽）：
 *  只有冻结资产 BrandIcons.tsx（spec §二 ❄，3 处 rounded-[var(--cr-r-1)]）。其他文件一律用 --radius-*（R1-06）。 */
const LEGACY_RADIUS_ALLOW = { "ui/src/components/BrandIcons.tsx": 3 };

const KNIP_LISTS = { files: "fileList", exports: "exportList", types: "typeList" };
const knipBaseline = (k) => ({ files: k.files, exports: k.exports, types: k.types, fileList: k.fileList, exportList: k.exportList, typeList: k.typeList });

const depKey = (v) => `${v.rule}|${v.from}|${v.to}`;
function withId(v, prev) {
  const old = prev?.dependencies?.knownViolations?.find((k) => depKey(k) === depKey(v));
  return { ...(old?.id ? { id: old.id } : {}), rule: v.rule, from: v.from, to: v.to };
}

/**
 * 逐项比较。返回 { errors, notes }：errors 为超出基线（门禁失败）的具体条目；notes 为低于基线、可下调的条目。
 * 静态部分总会比较；cycles/knip/deps 只在 cur 中测量过时比较。
 */
export function compare(base, cur) {
  const errors = [], notes = [];
  const cap = base.newFileMaxLines ?? 400;

  for (const [p, n] of Object.entries(cur.lines)) {
    const limit = base.maxLines?.[p] ?? cap;
    if (n > limit) errors.push(`max-lines ${p}: ${n} > ${limit}${base.maxLines?.[p] === undefined ? "（未登记文件上限）" : "（棘轮）"}`);
    else if (base.maxLines?.[p] !== undefined && n < base.maxLines[p]) notes.push(`max-lines ${p}: ${n} < ${base.maxLines[p]}`);
  }
  const perFile = (label, b = {}, c = {}) => {
    for (const [p, n] of Object.entries(c)) {
      const limit = b[p] ?? 0;
      if (n > limit) errors.push(`${label} ${p}: ${n} > ${limit}`);
    }
    for (const [p, n] of Object.entries(b)) if ((c[p] ?? 0) < n) notes.push(`${label} ${p}: ${c[p] ?? 0} < ${n}`);
  };
  perFile("裸色 CSS", base.rawHex?.css, cur.rawHex.css);
  perFile("裸色 TS", base.rawHex?.ts, cur.rawHex.ts);
  perFile("魔法圆角 CSS", base.magicRadius?.css, cur.magicRadius.css);
  perFile("魔法圆角 TSX", base.magicRadius?.tsx, cur.magicRadius.tsx);

  for (const [p, n] of Object.entries(cur.legacyRadius ?? {})) {
    const limit = LEGACY_RADIUS_ALLOW[p] ?? 0;
    if (n > limit) errors.push(`旧圆角别名 var(--cr-r-*) ${p}: ${n} > ${limit}（只允许冻结的 BrandIcons.tsx；请用 --radius-*）`);
  }
  for (const p of cur.crlf) errors.push(`CRLF ${p}: 含 \\r（必须为 0）`);

  const setDiff = (label, b = [], c = []) => {
    for (const x of c) if (!b.includes(x)) errors.push(`${label} 新增: ${x}`);
    for (const x of b) if (!c.includes(x)) notes.push(`${label} 已消失: ${x}`);
  };
  setDiff("未使用 keyframes", base.unusedKeyframes, cur.unusedKeyframes);
  if (cur.unusedKeyframes.length > (base.unusedKeyframes?.length ?? 0)) errors.push(`未使用 keyframes 数: ${cur.unusedKeyframes.length} > ${base.unusedKeyframes?.length ?? 0}`);

  if (cur.cycles) {
    for (const k of ["src", "ui"]) {
      const b = base.cycles?.[k] ?? [], c = cur.cycles[k];
      if (c.length > b.length) errors.push(`循环依赖 ${k}: ${c.length} > ${b.length}`);
      setDiff(`循环依赖 ${k}`, b, c);
    }
    setDiff("madge 无法解析", base.cycles?.skipped, cur.cycles.skipped);
  }
  if (cur.knip?.withTests) {
    for (const k of ["files", "exports", "types"]) {
      const label = `knip 未使用${{ files: "文件", exports: "导出", types: "类型导出" }[k]}`;
      const b = base.knip?.[k] ?? 0, c = cur.knip.withTests[k];
      if (c > b) errors.push(`${label}: ${c} > ${b}`);
      else if (c < b) notes.push(`knip ${k}: ${c} < ${b}`);
      // 名单按集合比较（与环、依赖违规同一口径）：总数不变但换了一项也算新增。基线里没有名单时（旧格式）只比总数。
      const bl = base.knip?.[KNIP_LISTS[k]], cl = cur.knip.withTests[KNIP_LISTS[k]];
      if (Array.isArray(bl) && Array.isArray(cl)) setDiff(label, bl, cl);
    }
  }
  if (cur.deps) {
    const known = base.dependencies?.knownViolations ?? [];
    for (const v of cur.deps) if (!known.some((k) => depKey(k) === depKey(v))) errors.push(`依赖方向 ${v.rule}: ${v.from} → ${v.to}${v.cycle ? `（环: ${v.cycle.join(" → ")}）` : ""}`);
    for (const k of known) if (!cur.deps.some((v) => depKey(k) === depKey(v))) notes.push(`已知依赖违规 ${k.id ?? ""} 已消失: ${k.from} → ${k.to}`);
  }
  return { errors, notes };
}

/** 生成新基线；任何一项比旧基线高（新增违规、数值上升）都列入 raises。 */
export function updateBaseline(base, cur) {
  const next = baselineFrom(cur, base);
  return { next, raises: compare(base, cur).errors };
}
