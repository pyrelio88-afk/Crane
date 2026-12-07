import { useCallback, useRef, type Dispatch, type SetStateAction } from "react";

/**
 * Key filter for the output-only terminal surface (xterm with disableStdin).
 * Returns false when xterm must leave the key alone:
 *  - Ctrl/⌘ combos go back to the page, so Ctrl+J / Ctrl+` / Ctrl+B / Ctrl+Shift+P and native copy work
 *    while the terminal has focus (xterm otherwise cancels them and the window never sees them);
 *  - printable characters are handed to `onTypeAhead` (the command line) instead of vanishing.
 */
export function terminalKeyFilter(event: KeyboardEvent, onTypeAhead?: (text: string) => void): boolean {
  if (event.type !== "keydown") return true;
  if (event.ctrlKey || event.metaKey) return false;
  if (!event.altKey && !event.isComposing && event.key.length === 1 && onTypeAhead) {
    event.preventDefault();
    onTypeAhead(event.key);
    return false;
  }
  return true;
}

/** Typing on the terminal surface continues on the command line (focus moves there). */
export function useTerminalTypeAhead(setCommand: Dispatch<SetStateAction<string>>) {
  const inputRef = useRef<HTMLInputElement>(null);
  const onTypeAhead = useCallback((text: string) => {
    const input = inputRef.current;
    if (!input || input.disabled) return;
    setCommand((draft) => draft + text);
    input.focus();
  }, [setCommand]);
  return { inputRef, onTypeAhead };
}
