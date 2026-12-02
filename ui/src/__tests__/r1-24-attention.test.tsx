import React from "react";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ATTENTION_LABEL, sessionAttention, toAttention, type Attention } from "../lib/attention.ts";
import { StatusDot } from "../components/ui/StatusDot.tsx";
import { Badge } from "../components/ui/Badge.tsx";
import type { DemoInspector } from "../modes/bot/inspector-model.ts";

afterEach(() => cleanup());

const src = resolve(process.cwd(), "src");
const css = (file: string) => readFileSync(join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const STATES: Attention[] = ["idle", "running", "needsYou", "doneUnread", "error"];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "__tests__" || name === "generated" ? [] : walk(path);
    return /\.(tsx?|css)$/.test(name) ? [path] : [];
  });
}

describe("R1-24 lib/attention.ts", () => {
  it("names every state with the spec vocabulary", () => {
    expect(Object.keys(ATTENTION_LABEL).sort()).toEqual([...STATES].sort());
    expect(ATTENTION_LABEL).toMatchObject({ running: "进行中", needsYou: "需要你", doneUnread: "完成未读", error: "出错" });
  });

  it("maps every legacy status string still produced in the app to one attention state", () => {
    const table: Array<[string, Attention]> = [
      // Code session list / old .crane-thread-dot, .crane-thread-pill data-state
      ["running", "running"], ["attention", "needsYou"], ["failed", "error"], ["idle", "idle"], ["done", "doneUnread"],
      // frozen CraneBotAvatar status
      ["online", "idle"], ["busy", "running"], ["offline", "idle"], ["error", "error"],
      // tool-call state (AgentThreadView)
      ["run", "running"], ["fail", "error"],
      // Bot background tasks / jobs
      ["queued", "idle"], ["paused", "idle"],
    ];
    for (const [legacy, attention] of table) expect(toAttention(legacy), legacy).toBe(attention);
  });

  it("passes attention values through and sends unknown or empty values to idle", () => {
    for (const state of STATES) expect(toAttention(state)).toBe(state);
    for (const value of [undefined, null, "", "connecting", "toString", "__proto__"]) expect(toAttention(value), String(value)).toBe("idle");
  });

  it("R1i S-1: maps the Bot inspector's task.state exactly like the hand-written ternary it replaced", () => {
    // BotWorkbench used `state === "running" ? "running" : state === "done" ? "doneUnread" : "idle"`; it now calls
    // toAttention(task.state). Same value for every state the type allows (inspector-model `tasks[].state`), so the
    // StatusDot gets the same data-attention and renders the same pixels.
    const replaced = (state: string): Attention => (state === "running" ? "running" : state === "done" ? "doneUnread" : "idle");
    const states: Array<DemoInspector["tasks"][number]["state"]> = ["running", "queued", "done"];
    for (const state of states) expect(toAttention(state), state).toBe(replaced(state));
    const workbench = readFileSync(join(src, "modes/bot/BotWorkbench.tsx"), "utf8");
    expect(workbench).toContain("<StatusDot attention={toAttention(task.state)} decorative />");
    expect(workbench).not.toMatch(/task\.state === "done" \? "doneUnread"/);
  });

  it("derives a Code session's attention: needing you beats running, an error only once stopped", () => {
    expect(sessionAttention({})).toBe("idle");
    expect(sessionAttention({ running: true })).toBe("running");
    expect(sessionAttention({ running: true, pendingApprovals: 2 })).toBe("needsYou");
    expect(sessionAttention({ corrupt: true, failed: true })).toBe("needsYou");
    expect(sessionAttention({ failed: true })).toBe("error");
    expect(sessionAttention({ failed: true, running: true })).toBe("running");
    expect(sessionAttention({ pendingApprovals: 0, running: false })).toBe("idle");
  });
});

describe("R1-24 StatusDot", () => {
  it("is an image named by its state unless told otherwise", () => {
    render(<StatusDot attention="needsYou" />);
    const dot = screen.getByRole("img", { name: "需要你" });
    expect(dot).toHaveAttribute("data-attention", "needsYou");
    expect(dot.className).toBe("crane-ui-status-dot");
  });

  it("takes a custom label, and hides itself when decorative", () => {
    const { container } = render(<>
      <StatusDot attention="running" label="3 个运行中" className="crane-bl-dot" />
      <StatusDot attention="error" decorative />
    </>);
    expect(screen.getByRole("img", { name: "3 个运行中" }).className).toBe("crane-ui-status-dot crane-bl-dot");
    const hidden = container.querySelector('[data-attention="error"]')!;
    expect(hidden).toHaveAttribute("aria-hidden", "true");
    expect(hidden).not.toHaveAttribute("role");
    expect(hidden).not.toHaveAttribute("aria-label");
  });

  it("colours every state from tokens only, pulses only running, and only with motion allowed", () => {
    const sheet = css("components/ui/status-dot.css");
    expect(sheet).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    for (const state of STATES) expect(sheet).toContain(`[data-attention="${state}"]`);
    const motion = sheet.slice(sheet.indexOf("@media (prefers-reduced-motion: no-preference)"));
    expect(motion).toMatch(/^@media \(prefers-reduced-motion: no-preference\) \{\s*\.crane-ui-status-dot\[data-attention="running"\] \{ animation/);
    expect(sheet.replace(motion, "")).not.toMatch(/animation:/);
    expect(sheet).toMatch(/@media \(forced-colors: active\)/);
  });
});

describe("R1-24 Badge", () => {
  it("shows a positive count, caps it, and renders nothing for zero or no count", () => {
    const { container, rerender } = render(<Badge count={7} />);
    expect(container.textContent).toBe("7");
    expect(container.firstElementChild!.className).toBe("crane-ui-badge crane-ui-badge--count");
    rerender(<Badge count={120} />);
    expect(container.textContent).toBe("99+");
    rerender(<Badge count={12} max={9} />);
    expect(container.textContent).toBe("9+");
    for (const count of [0, -1, Number.NaN, undefined]) {
      rerender(<Badge count={count} />);
      expect(container.innerHTML, String(count)).toBe("");
    }
  });

  it("renders a status word tinted by attention and keeps caller attributes", () => {
    render(<Badge attention="needsYou" aria-hidden className="extra">待审批</Badge>);
    const badge = screen.getByText("待审批");
    expect(badge).toHaveAttribute("data-attention", "needsYou");
    expect(badge).toHaveAttribute("aria-hidden", "true");
    expect(badge.className).toBe("crane-ui-badge crane-ui-badge--status extra");
    const sheet = css("components/ui/badge.css");
    expect(sheet).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    for (const state of ["running", "needsYou", "doneUnread", "error"]) expect(sheet).toContain(`--status[data-attention="${state}"]`);
  });
});

describe("R1-24 single source", () => {
  it("leaves no second status-dot or pill implementation in ui/src", () => {
    const legacy = /crane-thread-dot|crane-sr-idle|crane-thread-pill|crane-unread\b|crane-isec-count|crane-botpool-skel/;
    const code = (file: string) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    const offenders = walk(src).filter((file) => legacy.test(code(file)));
    expect(offenders).toEqual([]);
  });

  it("speaks only attention values on the session list (no old running/attention/failed data-state)", () => {
    const sidebar = readFileSync(join(src, "modes/agent/ProjectSidebar.tsx"), "utf8");
    expect(sidebar).not.toMatch(/data-state=\{state\}|"attention" \? <|SessionStatus/);
    expect(sidebar).toContain("sessionAttention(thread)");
  });
});
