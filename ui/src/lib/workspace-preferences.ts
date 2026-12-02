import { useCallback, useRef, useState, type SetStateAction } from "react";

export function readWorkspacePreference<T>(key: string, fallback: T): T {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function writeWorkspacePreference(key: string, value: unknown) {
  try {
    if (value === null || value === "") localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

/** Mount the composer with its conversation key so its initial draft belongs to that conversation. */
export function useWorkspaceDraft(key: string) {
  const readDraft = () => {
    const saved = readWorkspacePreference(key, "");
    return typeof saved === "string" ? saved : "";
  };
  const [value, setValue] = useState(readDraft);
  const current = useRef(value);
  const setDraft = useCallback((action: SetStateAction<string>) => {
    const next = typeof action === "function" ? action(current.current) : action;
    current.current = next;
    setValue(next);
    writeWorkspacePreference(key, next);
  }, [key]);
  return [value, setDraft] as const;
}
