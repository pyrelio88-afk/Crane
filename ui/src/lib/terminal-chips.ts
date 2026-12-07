export type TerminalChip = { id: string; running: boolean };

/**
 * R17.7 r8: once a live shell has replaced exited ones, keep at most the most recent exited
 * terminal as a chip (its scrollback is still useful); older exited chips are dropped.
 * List order is creation order (oldest first). Returns the kept list and the ids dropped so the
 * caller can discard them in Core too (otherwise they come back on reload).
 */
export function pruneExitedTerminals<T extends TerminalChip>(list: T[]): { kept: T[]; dropped: string[] } {
  const hasLive = list.some((t) => t.running);
  if (!hasLive) return { kept: list, dropped: [] };
  let latestExited = -1;
  list.forEach((t, i) => { if (!t.running) latestExited = i; });
  const dropped: string[] = [];
  const kept = list.filter((t, i) => {
    if (t.running || i === latestExited) return true;
    dropped.push(t.id);
    return false;
  });
  return { kept, dropped };
}

const NUMBERS_KEY = "crane_code_term_numbers";
type NumberBook = Record<string, { next: number; ids: Record<string, number> }>;

/**
 * R17.7 round 9: a terminal keeps the number it was first shown with (「终端 2 · 已退出」 stays 2 after
 * 终端 1 is discarded) instead of a positional index. Numbers are per thread, assigned in creation order
 * to ids not seen before, and persisted so a reload shows the same labels. `ids` are pruned to the
 * terminals that still exist; the counter never goes back, so a number is never reused for another shell.
 */
export function stableTerminalNumbers(threadKey: string, ids: string[], prune = false): Record<string, number> {
  let book: NumberBook = {};
  try { book = JSON.parse(localStorage.getItem(NUMBERS_KEY) ?? "{}") as NumberBook; } catch {}
  const entry = book[threadKey] ?? { next: 1, ids: {} };
  let changed = !book[threadKey];
  for (const id of ids) {
    if (entry.ids[id] === undefined) { entry.ids[id] = entry.next++; changed = true; }
  }
  if (prune) {
    for (const id of Object.keys(entry.ids)) if (!ids.includes(id)) { delete entry.ids[id]; changed = true; }
    // nothing left at all: start over from 1 next time
    if (!ids.length) { entry.next = 1; changed = true; }
  }
  if (changed) {
    book[threadKey] = entry;
    const keys = Object.keys(book);
    for (const k of keys.slice(0, Math.max(0, keys.length - 200))) delete book[k];
    try { localStorage.setItem(NUMBERS_KEY, JSON.stringify(book)); } catch {}
  }
  return Object.fromEntries(ids.map((id) => [id, entry.ids[id]]));
}
