#!/usr/bin/env node
// Thin launcher: re-exec Node with TypeScript type-stripping enabled.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, "..", "src", "cli.ts");
const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, ...process.argv.slice(2)], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));
