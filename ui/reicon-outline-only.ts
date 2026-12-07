import type { Plugin } from "vite";

const ICON_MODULE = /[\\/]reicon-react[\\/]icons[\\/][^\\/]+\.js$/;
const FILLED_ENTRY = /\n?\s*F: `[^`]*`,?/;

/**
 * Crane draws every interface icon as the Reicon Outline glyph (components/Icons.tsx pins weight="Outline"), so the
 * Filled path data shipped beside it is never rendered. Dropping it from each imported icon module cuts the eager
 * vendor-icons chunk by about 40% and skips expanding a second set of paths at startup.
 */
export function stripFilledIconData(code: string): string {
  const out = code.replace(FILLED_ENTRY, "");
  // An icon with only Filled data would lose its glyph: keep the module as is.
  return /\bO: `/.test(out) ? out.replace(/(O: `[^`]*`),(\s*\})/, "$1$2") : code;
}

export function reiconOutlineOnly(): Plugin {
  return {
    name: "crane-reicon-outline-only",
    enforce: "pre",
    transform(code, id) {
      if (!ICON_MODULE.test(id)) return null;
      const out = stripFilledIconData(code);
      return out === code ? null : { code: out, map: null };
    },
  };
}
