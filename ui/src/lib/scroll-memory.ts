export interface SavedScrollPosition {
  scrollTop: number;
  atBottom: boolean;
}

const STORAGE_KEY = "crane_scroll_memory_v1";
const memoryCache = new Map<string, SavedScrollPosition>();
let hydrated = false;

function ensureHydrated() {
  if (hydrated) return;
  hydrated = true;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, SavedScrollPosition>;
    for (const [key, val] of Object.entries(parsed)) {
      if (val && typeof val.scrollTop === "number" && typeof val.atBottom === "boolean") {
        memoryCache.set(key, val);
      }
    }
  } catch {
    // Ignore restricted/corrupt sessionStorage
  }
}

export function getSavedScrollPosition(key: string): SavedScrollPosition | null {
  if (!key) return null;
  ensureHydrated();
  return memoryCache.get(key) ?? null;
}

export function saveScrollPosition(key: string, pos: SavedScrollPosition): void {
  if (!key) return;
  ensureHydrated();
  memoryCache.set(key, {
    scrollTop: Math.max(0, Math.round(pos.scrollTop)),
    atBottom: Boolean(pos.atBottom),
  });
  if (memoryCache.size > 120) {
    const oldest = memoryCache.keys().next().value;
    if (oldest) memoryCache.delete(oldest);
  }
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(memoryCache.entries())));
  } catch {
    // Ignore storage quota / SSR errors
  }
}
