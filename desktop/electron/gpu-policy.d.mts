export type GpuMode = "hw" | "swiftshader" | "off";

export function hasLinuxRenderNode(dir?: string): boolean;

export function resolveGpuMode(input?: {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  hasRenderNode?: boolean;
}): GpuMode;

export function gpuCommandLineSwitches(
  mode: GpuMode,
  platform?: string,
): Array<[string] | [string, string]>;

export function applyDesktopGpuSwitches(input?: {
  app: { commandLine: { appendSwitch: (name: string, value?: string) => void } };
  platform?: string;
  env?: NodeJS.ProcessEnv;
  hasRenderNode?: boolean;
}): GpuMode;

export function glassFromGpuStatus(status?: { gpu_compositing?: string } | null): boolean;
