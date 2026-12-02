import React from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ReasoningAccordion } from "../stream/StreamingMessage.tsx";

afterEach(cleanup);

describe("QA1 UI NT", () => {
  it("NT-UI-01: a historical reasoning block (no measured duration) never claims 已思考 0.0s", () => {
    render(<ReasoningAccordion reasoning="先列目录" elapsedMs={0} streaming={false} />);
    expect(screen.queryByText(/0\.0s/)).toBeNull();
    expect(screen.getByRole("button", { name: "查看推理过程" })).toBeTruthy();
  });
  it("NT-UI-01: a measured duration is still shown", () => {
    render(<ReasoningAccordion reasoning="先列目录" elapsedMs={1234} streaming={false} />);
    expect(screen.getByRole("button", { name: /已思考 1\.2s/ })).toBeTruthy();
  });
  it("NT-UI-05: Code 算力舱 shows each import action once", () => {
    const src = readFileSync(resolve(__dirname, "../components/QuotaConsoleModal.tsx"), "utf8");
    expect(src.match(/<span>导入本机 T3 Antigravity<\/span>/g)?.length).toBe(1);
    expect(src.match(/<span>迁移 Magpie 账号至 Crane 原生算力舱<\/span>/g)?.length).toBe(1);
  });
});

describe("QA1 UI NT-UI-04", () => {
  it("安全审计 no longer dumps raw status keys (supported/ok) as labels", () => {
    const src = readFileSync(resolve(__dirname, "../components/FlowDownKit.tsx"), "utf8");
    const block = src.slice(src.indexOf('tab === "security"'), src.indexOf('tab === "security"') + 3000);
    expect(block).not.toMatch(/Object\.entries\(security\)/);
    expect(block).toMatch(/凭据文件/);
  });
});
