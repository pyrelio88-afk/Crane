import { parseUnifiedDiff } from "./diff.worker.ts";
import type { ParsedDiffFile } from "./types.ts";

export async function readDiff(raw: string, signal: AbortSignal): Promise<ParsedDiffFile[]> {
  if (!raw || typeof Worker === "undefined") return parseUnifiedDiff(raw);
  try {
    signal.throwIfAborted();
    const worker = new Worker(new URL("./diff.worker.ts", import.meta.url), { type: "module" });
    try {
      return await new Promise<ParsedDiffFile[]>((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        worker.onmessage = (event: MessageEvent<{ files: ParsedDiffFile[] }>) => resolve(event.data.files);
        worker.onerror = reject;
        worker.onmessageerror = reject;
        worker.postMessage({ id: 1, rawDiff: raw });
      });
    } finally {
      worker.terminate();
    }
  } catch {
    signal.throwIfAborted();
    return parseUnifiedDiff(raw);
  }
}
