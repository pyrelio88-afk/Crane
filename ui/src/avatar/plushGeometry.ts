/** Plush size tier (the av4 strand/tuft geometry and the av5 minky layer are gone; bodies are av6 bitmaps). */
export type PlushTier = "a" | "b" | "c" | "d";
export function plushTier(size: number): PlushTier { return size <= 32 ? "a" : size <= 48 ? "b" : size <= 90 ? "c" : "d"; }
