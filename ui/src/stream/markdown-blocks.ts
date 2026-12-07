export interface MarkdownBlockNode {
  id: string;
  index: number;
  type: "paragraph" | "heading" | "code" | "table" | "blockquote" | "list";
  raw: string;
  hash: number;
  frozen: boolean;
  lang?: string;
  lines?: string[];
  tableHeaders?: string[];
  tableRows?: string[][];
  pendingTableRow?: string;
}

function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function splitTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const t = line.trim();
  return /^\|?\s*:?-{3,}:?(?:\s*\|\s*:?-{3,}:?)*\s*\|?$/.test(t);
}

/**
 * Incrementally split live streaming markdown into:
 *  - `frozen: true` blocks (closed paragraphs, completed fenced code blocks, closed tables)
 *    which are O(1) memo-skipped by React 19 on subsequent token updates;
 *  - At most one `frozen: false` Active Tail block at the end.
 */
export function splitMarkdownBlocks(turnId: string, markdown: string, isComplete: boolean): MarkdownBlockNode[] {
  if (!markdown) return [];
  const lines = markdown.split(/\r?\n/);
  const blocks: MarkdownBlockNode[] = [];
  let i = 0;
  let blockIdx = 0;

  const pushBlock = (
    type: MarkdownBlockNode["type"],
    rawLines: string[],
    frozen: boolean,
    extra: Partial<MarkdownBlockNode> = {},
  ) => {
    const raw = rawLines.join("\n");
    const idx = blockIdx++;
    blocks.push({
      id: `${turnId}:${idx}:${type}`,
      index: idx,
      type,
      raw,
      hash: fnv1a(raw),
      frozen: isComplete || frozen,
      ...extra,
    });
  };

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }

    // 1. Fenced code block (``` or ~~~)
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2].trim();
      const codeLines: string[] = [];
      let closed = false;
      i++;
      while (i < lines.length) {
        if (lines[i].trim().startsWith(fence[0].repeat(fence.length))) {
          closed = true;
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      pushBlock("code", codeLines, closed, { lang, lines: codeLines });
      continue;
    }

    // 2. Table (header line + |---| separator line)
    if (i + 1 < lines.length && line.includes("|") && isTableSeparator(lines[i + 1])) {
      const tableHeaders = splitTableCells(line);
      const tableRows: string[][] = [];
      const rawLines: string[] = [line, lines[i + 1]];
      let pendingTableRow: string | undefined;
      i += 2;
      let closed = false;
      while (i < lines.length) {
        const rowLine = lines[i];
        if (!rowLine.trim()) {
          closed = true;
          i++;
          break;
        }
        if (!rowLine.includes("|")) {
          closed = true;
          break;
        }
        rawLines.push(rowLine);
        const isLastLineInStream = i === lines.length - 1 && !isComplete && !markdown.endsWith("\n");
        const cells = splitTableCells(rowLine);
        if (isLastLineInStream && cells.length < tableHeaders.length) {
          pendingTableRow = rowLine;
        } else {
          while (cells.length < tableHeaders.length) cells.push("");
          tableRows.push(cells.slice(0, tableHeaders.length));
        }
        i++;
      }
      pushBlock("table", rawLines, closed, { tableHeaders, tableRows, pendingTableRow });
      continue;
    }

    // 3. Heading
    if (/^#{1,6}\s/.test(line)) {
      const closed = i < lines.length - 1 || markdown.endsWith("\n");
      pushBlock("heading", [line], closed);
      i++;
      continue;
    }

    // 4. Blockquote or List or Paragraph
    const isQuote = line.trimStart().startsWith(">");
    const isList = /^\s*(?:[-*+]|\d+[.)])\s/.test(line);
    const kind: MarkdownBlockNode["type"] = isQuote ? "blockquote" : isList ? "list" : "paragraph";
    const chunk: string[] = [line];
    i++;
    let closed = false;
    while (i < lines.length) {
      const next = lines[i];
      if (!next.trim()) {
        closed = true;
        i++;
        break;
      }
      if (/^(`{3,}|~{3,})/.test(next) || /^#{1,6}\s/.test(next)) {
        closed = true;
        break;
      }
      if (i + 1 < lines.length && next.includes("|") && isTableSeparator(lines[i + 1])) {
        closed = true;
        break;
      }
      chunk.push(next);
      i++;
    }
    pushBlock(kind, chunk, closed);
  }

  return blocks;
}
