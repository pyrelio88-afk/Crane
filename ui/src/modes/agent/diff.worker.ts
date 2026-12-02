import type { ParsedDiffFile, ParsedDiffHunk, ParsedDiffLine } from "./types.ts";

const quotedPath = String.raw`"(?:[^"\\]|\\.)*"`;
const diffPaths = new RegExp(`^(${quotedPath}|a/.+?) (${quotedPath}|b/.+)$`);
const escapedChars: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };

function gitPath(value: string, stripPrefix: boolean) {
  const path = value.startsWith('"')
    ? value.slice(1, -1).replace(/(?:\\[0-7]{3})+|\\(.)/g, (sequence, escaped: string | undefined) => {
      if (escaped !== undefined) return escapedChars[escaped] ?? escaped;
      const bytes = sequence.slice(1).split("\\").map((byte: string) => parseInt(byte, 8));
      return new TextDecoder().decode(Uint8Array.from(bytes));
    })
    : value;
  return path === "/dev/null" ? "" : stripPrefix ? path.slice(2) : path;
}

export function parseUnifiedDiff(raw: string): ParsedDiffFile[] {
  if (!raw || !raw.trim()) return [];
  const lines = raw.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const files: ParsedDiffFile[] = [];
  let curFile: ParsedDiffFile | null = null;
  let curHunk: ParsedDiffHunk | null = null;
  let fileHeaderLines: string[] = [];
  let oldLine = 0;
  let newLine = 0;
  let curHunkRaw: string[] = [];

  const flushHunk = () => {
    if (curFile && curHunk) {
      curHunk.patch = [...fileHeaderLines, curHunk.header, ...curHunkRaw].join("\n") + "\n";
      curFile.hunks.push(curHunk);
    }
    curHunk = null;
    curHunkRaw = [];
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flushHunk();
      if (curFile) files.push(curFile);
      const paths = diffPaths.exec(line.slice(11));
      curFile = {
        oldPath: paths ? gitPath(paths[1], true) : "",
        path: paths ? gitPath(paths[2], true) : line.slice(11),
        added: 0,
        removed: 0,
        hunks: [],
      };
      fileHeaderLines = [line];
      continue;
    }

    if (!curFile) continue;

    if (!curHunk && /^(?:--- |\+\+\+ |index |new file |deleted file |old mode |new mode |similarity index |dissimilarity index |(?:rename|copy) (?:from|to) )/.test(line)) {
      fileHeaderLines.push(line);
      if (line.startsWith("--- ")) {
        const path = gitPath(line.slice(4).split("\t")[0], true);
        if (path) curFile.oldPath = curFile.path = path;
      } else if (line.startsWith("+++ ")) {
        const path = gitPath(line.slice(4).split("\t")[0], true);
        if (path) curFile.path = path;
      } else if (line.startsWith("rename from ") || line.startsWith("copy from ")) {
        curFile.oldPath = gitPath(line.slice(line.indexOf("from ") + 5), false);
      } else if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
        curFile.path = gitPath(line.slice(line.indexOf("to ") + 3), false);
      }
      continue;
    }

    const hunkHeaderMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunkHeaderMatch) {
      flushHunk();
      oldLine = Number(hunkHeaderMatch[1]);
      newLine = Number(hunkHeaderMatch[2]);
      curHunk = { header: line, patch: "", lines: [] };
      curHunkRaw = [];
      continue;
    }

    if (!curHunk) continue;
    curHunkRaw.push(line);
    const parsedLines: ParsedDiffLine[] = curHunk.lines;

    const text = line.slice(1).replace(/\r$/, "");
    if (line.startsWith("+")) {
      curFile.added++;
      parsedLines.push({ type: "add", oldNo: null, newNo: newLine++, text });
    } else if (line.startsWith("-")) {
      curFile.removed++;
      parsedLines.push({ type: "del", oldNo: oldLine++, newNo: null, text });
    } else if (line.startsWith(" ")) {
      parsedLines.push({ type: "ctx", oldNo: oldLine++, newNo: newLine++, text });
    }
  }

  flushHunk();
  if (curFile) files.push(curFile);
  return files;
}

if (typeof self !== "undefined" && typeof (self as unknown as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== "undefined") {
  self.onmessage = (ev: MessageEvent<{ id: number; rawDiff: string }>) => {
    const { id, rawDiff } = ev.data;
    const files = parseUnifiedDiff(rawDiff);
    (self as unknown as Worker).postMessage({ id, files });
  };
}
