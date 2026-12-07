import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [react()],
  server: { fs: { allow: [".", "../assets/brand-icons", "../src", "../test"].map((path) => fileURLToPath(new URL(path, import.meta.url))) } },
  test: {
    environment: "jsdom",
    // Bound Windows worker contention when the UI suite loads many DOM bundles at once.
    maxWorkers: process.platform === "win32" ? 4 : undefined,
    setupFiles: ["./src/test-setup.ts"],
    // Paths are relative to the UI working directory. Backend regressions run
    // in Node, using the same Vitest installation as the browser tests.
    include: ["src/**/*.test.{ts,tsx}", "../test/vitest/*.test.ts"],
  },
});
