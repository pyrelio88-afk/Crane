import React from "react";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { Skeleton } from "../components/ui/Skeleton.tsx";
import { EmptyState } from "../components/ui/EmptyState.tsx";

afterEach(() => cleanup());

const src = resolve(process.cwd(), "src");
const css = (file: string) => readFileSync(join(src, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

describe("R1-26 Skeleton", () => {
  it("is a hidden bar whose height comes from the caller", () => {
    const { container } = render(<div role="status" aria-label="正在读取账号"><Skeleton height={52} /><Skeleton height="2rem" className="w-1/2" /></div>);
    const bars = container.querySelectorAll(".crane-ui-skeleton");
    expect(bars).toHaveLength(2);
    expect(bars[0]).toHaveAttribute("aria-hidden", "true");
    expect((bars[0] as HTMLElement).style.height).toBe("52px");
    expect(bars[1]!.className).toBe("crane-ui-skeleton w-1/2");
    expect(screen.getByRole("status", { name: "正在读取账号" })).toBeInTheDocument();
  });

  it("animates only with motion allowed, without gradients or raw colours", () => {
    const sheet = css("components/ui/skeleton.css");
    expect(sheet).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{\s*\.crane-ui-skeleton \{ animation/);
    expect(sheet.replace(/@media \(prefers-reduced-motion: no-preference\) \{[^}]*\}\s*\}/, "")).not.toMatch(/animation:/);
    expect(sheet).not.toMatch(/gradient\(|#[0-9a-f]{3,8}\b/i);
  });
});

describe("R1-26 EmptyState", () => {
  it("is a section named by its title, with decorative art, details and actions in that order", () => {
    const { container } = render(<EmptyState title="还没有平台登录账号" media={<svg data-testid="art" />} actions={<button type="button">登录平台账号</button>}>
      <p>细节</p>
    </EmptyState>);
    const section = screen.getByRole("region", { name: "还没有平台登录账号" });
    expect(section.className).toBe("crane-empty-state");
    expect(screen.getByTestId("art").parentElement).toHaveAttribute("aria-hidden", "true");
    expect([...section.children].map((el) => el.tagName)).toEqual(["DIV", "H2", "P", "DIV"]);
    expect(section.lastElementChild!.className).toBe("crane-empty-actions");
    expect(container.querySelector("h2")!.className).toBe("crane-empty-title");
  });

  it("keeps a caller's heading id and class, and renders no empty wrappers", () => {
    render(<EmptyState title="账号列表没有读出来" titleId="crane-botpool-error-title" className="crane-botpool-empty-state" />);
    const section = screen.getByRole("region", { name: "账号列表没有读出来" });
    expect(section).toHaveAttribute("aria-labelledby", "crane-botpool-error-title");
    expect(section.className).toBe("crane-empty-state crane-botpool-empty-state");
    expect(section.children).toHaveLength(1);
  });

  it("gives two empty states distinct heading ids by default", () => {
    render(<><EmptyState title="甲" /><EmptyState title="乙" /></>);
    const [a, b] = screen.getAllByRole("region");
    expect(a!.getAttribute("aria-labelledby")).not.toBe(b!.getAttribute("aria-labelledby"));
    expect(screen.getByRole("region", { name: "乙" })).toBeInTheDocument();
  });

  it("is the only home of the base empty-state rules", () => {
    expect(css("components/ui/empty-state.css")).toMatch(/\.crane-empty-state \{/);
    expect(css("styles/r178.css")).not.toMatch(/\.crane-empty-state \{|\.crane-empty-actions \{/);
  });
});

describe("R1-26 ScrollArea", () => {
  it("is not built: native scrollbars are styled once in tokens.css (ADR-0006 deletion test)", () => {
    expect(existsSync(join(src, "components/ui/ScrollArea.tsx"))).toBe(false);
    expect(css("styles/tokens.css")).toMatch(/scrollbar-color: var\(--scrollbar-thumb\) var\(--scrollbar-track\)/);
  });
});
