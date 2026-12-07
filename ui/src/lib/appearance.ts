export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type FontPreference = "system" | "sans" | "open-runde" | "serif" | "mono" | "dyslexic";

export const THEME_STORAGE_KEY = "crane_ui_theme";
export const FONT_STORAGE_KEY = "crane_ui_font";
export const FONT_OVERRIDE_STORAGE_KEY = "crane_font_override";
export const FONT_SIZE_STORAGE_KEY = "crane_ui_font_size";

const FONT_STACKS: Record<FontPreference, string> = {
  system: "var(--cr-font-sans)",
  sans: "var(--cr-font-sans)",
  "open-runde": "var(--cr-font-runde)",
  serif: "var(--font-serif)",
  mono: "var(--cr-font-mono)",
  dyslexic: '"OpenDyslexic", var(--cr-font-sans)',
};

/** R1-27: the only place that asks the OS for its colour scheme; resolution and the change subscription both go through it. */
function systemDarkMedia(): MediaQueryList | null {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
}

export function resolveEffectiveTheme(pref?: string | null): ResolvedTheme {
  if (pref === "dark") return "dark";
  if (pref === "light") return "light";
  return systemDarkMedia()?.matches ? "dark" : "light";
}

/** The one subscription to OS colour-scheme changes (App feeds it into store.syncSystemTheme). Returns the unsubscribe. */
export function watchSystemTheme(onChange: () => void): () => void {
  const media = systemDarkMedia();
  if (!media) return () => {};
  media.addEventListener?.("change", onChange);
  return () => media.removeEventListener?.("change", onChange);
}

export function getExplicitSavedTheme(): ThemePreference | null {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "system" || saved === "dark" || saved === "light") return saved;
  } catch {}
  return null;
}

export function loadSavedTheme(): ThemePreference {
  return getExplicitSavedTheme() ?? "system";
}

export function applyThemeToDocument(pref: string, opts: { persist?: boolean } = {}): ResolvedTheme {
  const effective = resolveEffectiveTheme(pref);
  if (typeof document !== "undefined") {
    document.documentElement.setAttribute("data-theme", effective);
    document.documentElement.style.colorScheme = effective;
  }
  if (opts.persist !== false) {
    try {
      if (pref === "system" || pref === "light" || pref === "dark") {
        localStorage.setItem(THEME_STORAGE_KEY, pref);
      }
    } catch {}
  }
  return effective;
}

export function normalizeFontPreference(value?: string | null): FontPreference {
  if (value === "open-runde" || value === "serif" || value === "mono" || value === "dyslexic" || value === "sans") return value;
  return "system";
}

export function toCoreFontPreference(font: FontPreference): "system" | "sans" | "serif" | "mono" | "dyslexic" {
  return font === "open-runde" ? "system" : font;
}

export function resolveFontWithOverride(serverFont?: string | null): FontPreference {
  const normalized = normalizeFontPreference(serverFont);
  if (normalized === "system" || normalized === "sans") {
    try {
      if (localStorage.getItem(FONT_OVERRIDE_STORAGE_KEY) === "open-runde") {
        return "open-runde";
      }
    } catch {}
  }
  return normalized === "sans" ? "system" : normalized;
}

export function normalizeFontSize(value: unknown, fallback = 16): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number.parseInt(value, 10) : NaN;
  if (Number.isInteger(n) && n >= 12 && n <= 20) return n;
  return fallback;
}

export function applyTypographyToDocument(opts: { font?: string | null; fontSize?: unknown }) {
  if (typeof document === "undefined") return;
  if (opts.font !== undefined) {
    const font = normalizeFontPreference(opts.font);
    const effective = font === "sans" ? "system" : font;
    document.documentElement.dataset.font = effective;
    document.documentElement.style.setProperty("--font-ui", FONT_STACKS[font]);
    try {
      localStorage.setItem(FONT_STORAGE_KEY, effective);
      if (effective === "open-runde") {
        localStorage.setItem(FONT_OVERRIDE_STORAGE_KEY, "open-runde");
      } else {
        localStorage.removeItem(FONT_OVERRIDE_STORAGE_KEY);
      }
    } catch {}
  }
  if (opts.fontSize !== undefined) {
    const size = normalizeFontSize(opts.fontSize, 16);
    document.documentElement.style.setProperty("--base-font-size", `${size}px`);
    try {
      localStorage.setItem(FONT_SIZE_STORAGE_KEY, String(size));
    } catch {}
  }
}

/**
 * Loads a saved interface language into the store (App start-up and the settings page share it). English has no copy
 * table yet (BU-15), so a saved "en" reads as zh-CN and saving never writes it back (review N-4); any other value leaves
 * the store as it is.
 */
export function applySavedLanguage(value: unknown, setLanguage: (language: "zh-CN") => void): void {
  if (value === "zh-CN" || value === "en") setLanguage("zh-CN");
}

export function initSavedAppearance() {
  applyThemeToDocument(loadSavedTheme(), { persist: false });
  try {
    const savedFont = localStorage.getItem(FONT_STORAGE_KEY);
    const savedSize = localStorage.getItem(FONT_SIZE_STORAGE_KEY);
    if (savedFont || savedSize) {
      applyTypographyToDocument({
        font: savedFont ?? undefined,
        fontSize: savedSize ? Number.parseInt(savedSize, 10) : undefined,
      });
    }
  } catch {}
}

export const VSCODE_THEME_STORAGE_KEY = "crane_vscode_theme_vars";

export function applyVsCodeThemeJson(rawJson: string): Record<string, string> {
  const parsed = JSON.parse(rawJson);
  const colors = parsed?.colors && typeof parsed.colors === "object" ? parsed.colors : parsed;
  const vars: Record<string, string> = {};
  if (typeof colors["editor.background"] === "string") vars["--bg"] = colors["editor.background"];
  if (typeof colors["sideBar.background"] === "string") vars["--surface"] = colors["sideBar.background"];
  if (typeof colors["editorWidget.background"] === "string" || typeof colors["input.background"] === "string") {
    vars["--surface-2"] = colors["editorWidget.background"] || colors["input.background"];
  }
  if (typeof colors["editor.foreground"] === "string") vars["--fg"] = colors["editor.foreground"];
  if (typeof colors["button.background"] === "string" || typeof colors["focusBorder"] === "string") {
    vars["--accent"] = colors["button.background"] || colors["focusBorder"];
  }
  if (typeof document !== "undefined") {
    for (const [k, v] of Object.entries(vars)) {
      document.documentElement.style.setProperty(k, v);
    }
  }
  try {
    localStorage.setItem(VSCODE_THEME_STORAGE_KEY, JSON.stringify(vars));
  } catch {}
  return vars;
}

export function clearVsCodeThemeVars() {
  const keys = ["--bg", "--surface", "--surface-2", "--fg", "--accent"];
  if (typeof document !== "undefined") {
    for (const k of keys) document.documentElement.style.removeProperty(k);
  }
  try {
    localStorage.removeItem(VSCODE_THEME_STORAGE_KEY);
  } catch {}
}

export function restoreSavedVsCodeThemeVars() {
  try {
    const raw = JSON.parse(localStorage.getItem(VSCODE_THEME_STORAGE_KEY) || "null");
    if (raw && typeof raw === "object" && typeof document !== "undefined") {
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === "string") document.documentElement.style.setProperty(k, v);
      }
    }
  } catch {}
}
