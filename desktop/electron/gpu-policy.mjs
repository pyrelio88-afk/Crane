import { existsSync, readdirSync } from "node:fs";

/** True when the kernel exposes a DRM render/card node (a usable GPU device). */
export function hasLinuxRenderNode(root = "/dev/dri") {
  try {
    if (!existsSync(root)) return false;
    return readdirSync(root).some((name) => name.startsWith("renderD") || name.startsWith("card"));
  } catch {
    return false;
  }
}

/**
 * off: do not request compositing (solid material fallback).
 * hw: prefer platform GL/EGL (when a render node exists).
 * swiftshader: ANGLE software GL so Chromium can still *enable* GPU compositing
 * without a DRM device. This is not a hardware GPU, but it is enough for CSS
 * backdrop-filter. Override with CRANE_DESKTOP_GPU=off|hw|swiftshader.
 */
export function resolveGpuMode({ platform, env = {}, hasRenderNode = false }) {
  const raw = String(env.CRANE_DESKTOP_GPU ?? "auto").trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "disabled") return "off";
  if (raw === "swiftshader" || raw === "sw" || raw === "angle") return "swiftshader";
  if (raw === "hw" || raw === "egl" || raw === "gl") return "hw";
  if (platform !== "linux") return "hw";
  return hasRenderNode ? "hw" : "swiftshader";
}

export function gpuCommandLineSwitches(mode, platform = "linux") {
  if (mode === "off") return [];
  const switches = [
    ["ignore-gpu-blocklist"],
    ["enable-gpu-rasterization"],
  ];
  if (platform === "linux") {
    switches.push(["ozone-platform-hint", "auto"]);
    if (mode === "swiftshader") {
      switches.push(["use-gl", "angle"], ["use-angle", "swiftshader"]);
    } else {
      switches.push(["use-gl", "angle"], ["use-angle", "egl"]);
    }
  }
  return switches;
}

export function applyDesktopGpuSwitches({ app, platform = process.platform, env = process.env, hasRenderNode }) {
  const mode = resolveGpuMode({ platform, env, hasRenderNode: hasRenderNode ?? (platform === "linux" && hasLinuxRenderNode()) });
  for (const [name, value] of gpuCommandLineSwitches(mode, platform)) {
    if (value === undefined) app.commandLine.appendSwitch(name);
    else app.commandLine.appendSwitch(name, value);
  }
  return mode;
}

/** Enable CSS materials only when Chromium reports compositing as enabled. */
export function glassFromGpuStatus(status) {
  const compositing = String(status?.gpu_compositing ?? "").toLowerCase();
  if (!compositing) return true;
  return compositing.startsWith("enabled");
}
