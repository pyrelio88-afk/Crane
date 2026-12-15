import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests never see the real user home (test/test-home-isolation.test.ts checks this).
const testUserHome = mkdtempSync(join(tmpdir(), "crane-test-user-home-"));

export default defineConfig({
  plugins: [react()],
  server: { fs: { allow: [".", "../assets/brand-icons", "../src", "../test"].map((path) => fileURLToPath(new URL(path, import.meta.url))) } },
  test: {
    environment: "jsdom",
    // Bound Windows worker contention (matching scripts/test-core.mjs) across DOM, bundle, Git, and FS tests.
    maxWorkers: process.platform === "win32" ? 2 : undefined,
    setupFiles: ["./src/test-setup.ts"],
    env: { CRANE_USER_HOME: testUserHome, CRANE_HOME: join(testUserHome, ".crane") },
    // Paths are relative to the UI working directory. Backend regressions run
    // in Node, using the same Vitest installation as the browser tests.
    include: ["src/**/*.test.{ts,tsx}", "../test/vitest/*.test.ts"],
  },
});
