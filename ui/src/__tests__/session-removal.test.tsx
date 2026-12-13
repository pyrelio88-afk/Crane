import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { SessionRemoval } from "../modes/agent/SessionRemoval.tsx";

const target = { key: "c/x", roleId: "c", sessionId: "x", title: "合成会话", updated: 42, running: false };
const preview = { ...target, revision: "a".repeat(64) };
const props = { target, live: target, duplicate: false, onClose: vi.fn(), onRemoved: vi.fn() };
const button = () => screen.getByRole("button", { name: "删除" });
const draft = "crane_code_draft:c/x";
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

it.each([401, 409, 202, 200])("unconfirmed response %s cannot replay or clear the row", async status => {
  const request = vi.fn(async (_url: string, init?: RequestInit) => init?.method === "DELETE"
    ? Response.json({ ok: true }, { status, headers: { "www-authenticate": 'Bearer realm="Crane Core"' } })
    : Response.json(preview));
  vi.stubGlobal("fetch", request);
  const { rerender } = render(<SessionRemoval {...props} />);
  await waitFor(() => expect(button()).toBeEnabled());
  fireEvent.click(button());
  await screen.findByRole("alert");
  rerender(<SessionRemoval {...props} live={{ ...target }} />);
  expect(props.onRemoved).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
  expect(request).toHaveBeenCalledTimes(2);
  const [url, init] = request.mock.calls[1];
  expect(url).toBe("/api/roles/c/sessions/x/removal");
  expect(init?.method).toBe("DELETE");
  expect(init?.redirect).toBe("error");
  expect(new Headers(init?.headers).get("If-Match")).toBe('"' + preview.revision + '"');
});

it("a draft written during review stays put; it is never sent to Core", async () => {
  const request = vi.fn(async () => Response.json(preview));
  vi.stubGlobal("fetch", request);
  render(<SessionRemoval {...props} />);
  await waitFor(() => expect(button()).toBeEnabled());
  localStorage.setItem(draft, JSON.stringify("未发送"));
  fireEvent.click(button());
  expect(await screen.findByRole("alert")).toHaveTextContent("草稿");
  expect(localStorage.getItem(draft)).toBe(JSON.stringify("未发送"));
  expect(request).toHaveBeenCalledTimes(1);
});

it("an old Core missing the review endpoint cannot trigger a legacy delete", async () => {
  const request = vi.fn(async () => Response.json({}, { status: 404 }));
  vi.stubGlobal("fetch", request);
  render(<SessionRemoval {...props} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("更新 Crane");
  expect(screen.queryByRole("button", { name: "删除" })).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
});
