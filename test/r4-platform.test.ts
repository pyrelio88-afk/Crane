import { test } from "node:test";
import assert from "node:assert/strict";
import { linuxTerminalPlan } from "../src/platform/terminal.ts";

test("linux terminal launcher uses each emulator's own argv shape", () => {
  const only = (name: string) => (n: string) => (n === name ? `/usr/bin/${name}` : undefined);
  assert.deepEqual(linuxTerminalPlan("echo hi", only("gnome-terminal")), { bin: "/usr/bin/gnome-terminal", args: ["--", "sh", "-c", "echo hi"] });
  assert.deepEqual(linuxTerminalPlan("echo hi", only("xfce4-terminal"))?.args, ["-x", "sh", "-c", "echo hi"]);
  assert.deepEqual(linuxTerminalPlan("echo hi", only("kitty"))?.args, ["sh", "-c", "echo hi"]);
  assert.deepEqual(linuxTerminalPlan("echo hi", only("xterm"))?.args, ["-e", "sh", "-c", "echo hi"]);
  assert.equal(linuxTerminalPlan("echo hi", () => undefined), undefined);
});

test("x-terminal-emulator (Debian alternatives) wins when present", () => {
  const plan = linuxTerminalPlan("x", (n) => `/usr/bin/${n}`);
  assert.equal(plan?.bin, "/usr/bin/x-terminal-emulator");
});
