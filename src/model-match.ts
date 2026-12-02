/**
 * Normalized model-ID matching & sticky served-model observation (L0).
 * Keeps /api/usage swap detection free of false positives on case, provider path prefixes,
 * and dated snapshot suffixes while preserving real tier mismatches (e.g. opus -> sonnet).
 */

const SUFFIX_RE = /(?:@default|@\d{8}|:latest|-latest|-\d{4}-\d{2}-\d{2}|-\d{8}|-\d{4}|-preview(?:-\d{2,4}(?:-\d{2})*)?|-exp(?:-\d{2,4}(?:-\d{2})*)?|-v\d+(?::\d+)?)$/;

function canonicalModelId(model: string): string {
  let s = model.trim().toLowerCase();
  const slash = s.lastIndexOf("/");
  if (slash >= 0) s = s.slice(slash + 1);
  while (true) {
    const next = s.replace(SUFFIX_RE, "");
    if (next === s || !next) break;
    s = next;
  }
  return s;
}

function modelsCompatible(expected: string, actual: string): boolean {
  const a = expected.trim().toLowerCase();
  const b = actual.trim().toLowerCase();
  if (!a || !b) return false;
  if (a === b) return true;
  return canonicalModelId(a) === canonicalModelId(b);
}

/**
 * True when the upstream-served model genuinely disagrees with both the requested model
 * and any configured mapped upstream model.
 */
export function isModelSwitched(requested: string, served?: string, mapped?: string): boolean {
  const actual = served?.trim();
  if (!actual) return false;
  if (modelsCompatible(requested, actual)) return false;
  if (mapped && modelsCompatible(mapped, actual)) return false;
  return true;
}

/**
 * Sticky served-model observer (new-api ObserveResponseModel semantics):
 * ignores blank values, preserves an already-observed mismatch over later matching chunks,
 * and promotes a later mismatch if an earlier chunk merely echoed the requested model.
 */
export function observeServedModel(current: string | undefined, incoming: unknown, requested?: string): string | undefined {
  if (typeof incoming !== "string") return current;
  const next = incoming.trim();
  if (!next) return current;
  if (!current) return next;
  if (requested) {
    if (!modelsCompatible(requested, current)) return current;
    if (!modelsCompatible(requested, next)) return next;
  }
  return current;
}
