import { describe, expect, it, vi } from "vitest";
import { terminalKeyFilter } from "../modes/agent/terminal-keys.ts";

const key = (init: KeyboardEventInit, type = "keydown") => new KeyboardEvent(type, { cancelable: true, ...init });

describe("terminal surface key filter (Linux Electron round)", () => {
  it("hands Ctrl/⌘ shortcuts back to the page so Ctrl+J, Ctrl+` and Ctrl+B work with the terminal focused", () => {
    for (const init of [{ key: "j", ctrlKey: true }, { key: "`", ctrlKey: true }, { key: "b", ctrlKey: true }, { key: "P", ctrlKey: true, shiftKey: true }, { key: "j", metaKey: true }]) {
      const event = key(init);
      expect(terminalKeyFilter(event, vi.fn())).toBe(false);
      expect(event.defaultPrevented).toBe(false);
    }
  });
  it("moves printable typing to the command line instead of losing it", () => {
    const onTypeAhead = vi.fn();
    const event = key({ key: "l" });
    expect(terminalKeyFilter(event, onTypeAhead)).toBe(false);
    expect(onTypeAhead).toHaveBeenCalledWith("l");
    expect(event.defaultPrevented).toBe(true);
  });
  it("leaves navigation keys, Alt combos, IME composition and keyup to xterm", () => {
    const onTypeAhead = vi.fn();
    expect(terminalKeyFilter(key({ key: "PageUp" }), onTypeAhead)).toBe(true);
    expect(terminalKeyFilter(key({ key: "x", altKey: true }), onTypeAhead)).toBe(true);
    expect(terminalKeyFilter(key({ key: "a", isComposing: true }), onTypeAhead)).toBe(true);
    expect(terminalKeyFilter(key({ key: "a" }, "keyup"), onTypeAhead)).toBe(true);
    expect(terminalKeyFilter(key({ key: "a" }))).toBe(true);
    expect(onTypeAhead).not.toHaveBeenCalled();
  });
});
