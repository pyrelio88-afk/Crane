/**
 * Prompt-cache friendly tool lists, moved out of accounts.ts unchanged (accounts.ts re-exports them): tools in one fixed
 * order, schema keys sorted at every depth, descriptions with stable line ends. Pure (L0).
 */
/**
 * tools in one fixed order (by name) so the request prefix is byte-identical from step to step and between turns.
 * Provider prompt caches match on the exact prefix; tools assembled from MCP servers or skills can arrive in a different
 * order each time and silently miss the cache. Duplicate names keep their first definition.
 */
export function stableTools<T extends { name: string }>(tools: T[] | undefined): T[] {
  const seen = new Set<string>();
  return [...(tools ?? [])].filter((t) => t && typeof t.name === "string" && !seen.has(t.name) && (seen.add(t.name), true))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ("parameters" in t ? { ...t, parameters: sortKeys((t as { parameters?: unknown }).parameters) } : t))
    // descriptions with Windows line ends or trailing spaces (MCP servers, skill files) normalise to the same bytes
    .map((t) => (typeof (t as { description?: unknown }).description === "string" ? { ...t, description: tidyText((t as unknown as { description: string }).description) } : t));
}

/** object keys in a fixed order at every depth (arrays keep their order), so a schema built in a different key
 *  order (MCP servers, skills) still serialises to the same bytes and the cached prefix holds. */
export function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!v || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])]));
}

/** Line ends to \n, trailing spaces off every line, no leading or trailing blank lines. Meaning unchanged, bytes stable. */
export function tidyText(s: string): string {
  return s.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/^\n+|\n+$/g, "");
}
