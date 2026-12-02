import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  applyDesktopGpuSwitches,
  glassFromGpuStatus,
  gpuCommandLineSwitches,
  hasLinuxRenderNode,
  resolveGpuMode,
} from "../desktop/electron/gpu-policy.mjs";

test("Linux without a DRM node uses SwiftShader so compositing can be enabled", () => {
  assert.equal(resolveGpuMode({ platform: "linux", hasRenderNode: false }), "swiftshader");
  const sw = gpuCommandLineSwitches("swiftshader", "linux");
  assert.deepEqual(sw.find((s) => s[0] === "use-gl"), ["use-gl", "angle"]);
  assert.deepEqual(sw.find((s) => s[0] === "use-angle"), ["use-angle", "swiftshader"]);
});

test("Linux with a render node prefers hardware EGL; CRANE_DESKTOP_GPU can pin or disable", () => {
  assert.equal(resolveGpuMode({ platform: "linux", hasRenderNode: true }), "hw");
  assert.deepEqual(gpuCommandLineSwitches("hw", "linux").find((s) => s[0] === "use-angle"), ["use-angle", "egl"]);
  assert.equal(resolveGpuMode({ platform: "linux", hasRenderNode: true, env: { CRANE_DESKTOP_GPU: "swiftshader" } }), "swiftshader");
  assert.equal(resolveGpuMode({ platform: "linux", hasRenderNode: true, env: { CRANE_DESKTOP_GPU: "off" } }), "off");
  assert.equal(gpuCommandLineSwitches("off", "linux").length, 0);
  assert.equal(resolveGpuMode({ platform: "darwin", hasRenderNode: false }), "hw");
});

test("hasLinuxRenderNode only accepts card/render nodes", () => {
  const dir = join(tmpdir(), `crane-dri-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  try {
    assert.equal(hasLinuxRenderNode("/tmp/crane-dri-does-not-exist"), false);
    writeFileSync(join(dir, "renderD128"), "");
    assert.equal(hasLinuxRenderNode(dir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("glass follows enabled compositing, not the word software in disabled_software", () => {
  assert.equal(glassFromGpuStatus({ gpu_compositing: "enabled" }), true);
  assert.equal(glassFromGpuStatus({ gpu_compositing: "enabled_force" }), true);
  assert.equal(glassFromGpuStatus({ gpu_compositing: "disabled_software" }), false);
  assert.equal(glassFromGpuStatus({ gpu_compositing: "disabled" }), false);
  assert.equal(glassFromGpuStatus({ gpu_compositing: "unavailable" }), false);
  assert.equal(glassFromGpuStatus({}), true);
});

test("applyDesktopGpuSwitches writes the resolved switches before ready", () => {
  const added: string[][] = [];
  const app = { commandLine: { appendSwitch: (name: string, value?: string) => { added.push(value === undefined ? [name] : [name, value]); } } };
  const mode = applyDesktopGpuSwitches({ app, platform: "linux", env: {}, hasRenderNode: false });
  assert.equal(mode, "swiftshader");
  assert.ok(added.some((s) => s[0] === "use-angle" && s[1] === "swiftshader"));
  assert.ok(added.some((s) => s[0] === "ignore-gpu-blocklist"));
});
