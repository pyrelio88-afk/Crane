import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The plugin worker's entry file, and the one folder it may read (Node permission model).
// Bundled Core (scripts/bundle-core.mjs → core-dist/): the bundled runner beside it, read access to that folder only.
// Source tree: src/plugins/worker-runner.ts, read access to src/.
const HERE = dirname(fileURLToPath(import.meta.url));
const BUNDLED_RUNNER = join(HERE, "worker-runner.mjs");
export const WORKER_RUNNER_PATH = existsSync(BUNDLED_RUNNER) ? BUNDLED_RUNNER : join(HERE, "worker-runner.ts");
export const WORKER_READ_ROOT = WORKER_RUNNER_PATH === BUNDLED_RUNNER ? HERE : join(HERE, "..");
