/**
 * Build mode for the ui primitives' developer checks (nameless IconButton, asChild prop clashes): true in `vite dev`
 * and vitest, false in production builds. Vite replaces `import.meta.env.DEV` at compile time, so tests reach the
 * production path by mocking this module (R1-15b), which is the only reason it is not inlined in Button.tsx.
 */
export const isDev = () => Boolean((import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV);
