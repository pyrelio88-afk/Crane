import React, { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { terminalKeyFilter } from "./terminal-keys.ts";

export interface TerminalOutputLine {
  seq: number;
  stream: "stdout" | "stderr" | "system";
  text: string;
  raw?: string;
  links?: Array<{ path: string; line: number }>;
}

// ANSI palettes tuned for each surface: every colour keeps ≥4.5:1 against its plate, so `ls --color`,
// git and test runners stay readable on paper (light) as well as graphite (dark).
const LIGHT_ANSI = {
  black: "#24292f", red: "#c62828", green: "#1a7f37", yellow: "#9a6700", blue: "#0b5cd5", magenta: "#8250df", cyan: "#0e7490", white: "#57606a",
  brightBlack: "#57606a", brightRed: "#a40e26", brightGreen: "#116329", brightYellow: "#7d4e00", brightBlue: "#0349b4", brightMagenta: "#6639ba", brightCyan: "#155e75", brightWhite: "#24292f",
};
const DARK_ANSI = {
  black: "#484f58", red: "#ff7b72", green: "#3fb950", yellow: "#d29922", blue: "#58a6ff", magenta: "#bc8cff", cyan: "#39c5cf", white: "#b1bac4",
  brightBlack: "#6e7681", brightRed: "#ffa198", brightGreen: "#56d364", brightYellow: "#e3b341", brightBlue: "#79c0ff", brightMagenta: "#d2a8ff", brightCyan: "#56d4dd", brightWhite: "#f0f6fc",
};

export function isDarkSurface(color: string): boolean {
  const m = /rgba?\(([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:[ ,/]+([\d.]+))?/.exec(color);
  if (!m) return document.documentElement.dataset.theme === "dark";
  if (m[4] !== undefined && Number(m[4]) === 0) return document.documentElement.dataset.theme === "dark";
  const [r, g, b] = [m[1], m[2], m[3]].map(Number);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
}

export function terminalTheme(foreground: string, dark: boolean) {
  return {
    ...(dark ? DARK_ANSI : LIGHT_ANSI),
    foreground,
    background: "rgba(0, 0, 0, 0)",
    cursor: foreground,
    selectionBackground: dark ? "rgba(120, 160, 255, 0.32)" : "rgba(11, 92, 213, 0.18)",
  };
}

export default function TerminalOutput({ lines, onTypeAhead }: { lines: TerminalOutputLine[]; onTypeAhead?: (text: string) => void }) {
  const surface = useRef<HTMLDivElement>(null);
  const typeAhead = useRef(onTypeAhead);
  typeAhead.current = onTypeAhead;
  const terminal = useRef<Terminal | null>(null);
  const lastSeq = useRef(0);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const element = surface.current;
    if (!element) return;
    const xterm = new Terminal({
      disableStdin: true,
      convertEol: true,
      cursorBlink: false,
      scrollback: 5000,
      fontFamily: 'Geist Mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: 12,
      lineHeight: 1.25,
      allowTransparency: true,
      screenReaderMode: true,
      linkHandler: { activate() {} },
    });
    const fit = new FitAddon();
    const applyTheme = () => {
      // The xterm host is transparent; the visible surface is the .crane-code-pre plate around it.
      // Reading the host gave xterm rgba(0,0,0,0) → a black slab with light-theme ink on it.
      const plate = element.closest(".crane-code-pre") ?? element.parentElement ?? element;
      const style = getComputedStyle(plate);
      xterm.options.theme = terminalTheme(style.color, isDarkSurface(style.backgroundColor));
    };
    try {
      applyTheme();
      xterm.loadAddon(fit);
      xterm.open(element);
    } catch {
      xterm.dispose();
      setFailed(true);
      return;
    }
    xterm.attachCustomKeyEventHandler((event) => terminalKeyFilter(event, typeAhead.current));
    terminal.current = xterm;
    let frame = 0;
    const resize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (element.clientWidth > 0 && element.clientHeight > 0) fit.fit();
      });
    };
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(resize);
    observer?.observe(element);
    const theme = new MutationObserver(applyTheme);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    resize();
    return () => {
      theme.disconnect();
      observer?.disconnect();
      cancelAnimationFrame(frame);
      terminal.current = null;
      lastSeq.current = 0;
      xterm.dispose();
    };
  }, []);

  useEffect(() => {
    const xterm = terminal.current;
    if (!xterm) return;
    // A buffer that empties or restarts at a lower seq belongs to another terminal (or a fresh
    // subscription): wipe the screen instead of appending to — or silently dropping — it.
    if (!lines.length || lines[lines.length - 1].seq < lastSeq.current) {
      if (lastSeq.current) xterm.reset();
      lastSeq.current = 0;
      if (!lines.length) return;
    }
    const pending = lines.filter((line) => line.seq > lastSeq.current);
    if (!pending.length) return;
    lastSeq.current = pending[pending.length - 1].seq;
    xterm.write(pending.map((line) => line.raw ?? `${line.text}\r\n`).join(""));
  }, [lines]);

  if (failed) {
    return <pre aria-label="终端输出" className="crane-code-pre min-h-0 flex-1 overflow-auto rounded-[var(--radius-sm)] p-3">
      {lines.map((line) => line.text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")).join("\n")}
    </pre>;
  }
  return <div className="crane-code-pre crane-terminal-plate min-h-0 flex-1 overflow-hidden rounded-[var(--radius-sm)] p-3">
    <div ref={surface} role="region" aria-label="终端输出" className="crane-terminal-output h-full min-w-0" />
  </div>;
}
