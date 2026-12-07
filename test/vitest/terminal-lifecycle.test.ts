// @vitest-environment node
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";
import { PersistentPtyHost as CoreHost } from "../../src/pty-host.ts";
import { PersistentPtyHost as DesktopHost } from "../../desktop/electron/pty-host.mjs";

describe.each([CoreHost, DesktopHost])("persistent shell host %#", (Host) => {
  it("retains UTF-8 bytes across stream chunks and publishes the exit status", async () => {
    const host = new Host();
    try {
      const command = [
        "const text = Buffer.from('鹤');",
        "process.stdout.write(text.subarray(0, 1));",
        "setTimeout(() => { process.stdout.write(text.subarray(1)); process.stdout.write('\\n\\n'); process.exitCode = 9; }, 50);",
      ].join(" ");
      host.ensure("unicode", { cwd: tmpdir(), command: process.execPath, args: ["-e", command] });
      const exited = Promise.withResolvers<{ running: boolean; exitCode: number | null }>();
      const unsubscribe = host.subscribe("unicode", (event) => {
        if (!event.running) exited.resolve(event);
      });
      try {
        await expect(exited.promise).resolves.toMatchObject({ running: false, exitCode: 9 });
        const output = host.read("unicode")?.lines.filter((line) => line.stream === "stdout").map((line) => line.raw).join("");
        expect(output).toBe("鹤\n\n");
      } finally { unsubscribe(); }
    } finally { host.closeAll(); }
  });

  it("ends a one-shot shell command and retains its output", async () => {
    const host = new Host();
    try {
      const command = process.platform === "win32" ? "Write-Output 'done'; exit 7" : "printf 'done\\n'; exit 7";
      const started = host.runOneShot("test", command, tmpdir());
      await expect.poll(() => host.read(started.id)?.running, { timeout: 4_500 }).toBe(false);
      const ended = host.read(started.id);
      expect(ended?.exitCode).toBe(7);
      expect(ended?.lines.some((line) => line.stream === "stdout" && line.text === "done")).toBe(true);
      expect(host.write(started.id, "echo again\n")).toBe(false);
    } finally { host.closeAll(); }
  }, 6000);
});
