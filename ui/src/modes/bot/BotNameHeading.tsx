/*
 * The Bot's name at the top of its inspector, renamable in place: click the name (or focus it and press Enter or F2),
 * type, Enter saves, Escape cancels. The server is the one rule for names (not empty, ≤120 字, no two Bots alike,
 * src/bot-fields.ts); an empty name is caught here first, and a refused name keeps the field open with the reason.
 */
import { useId, useRef, useState } from "react";
import { apiFetch } from "../../lib/api.ts";
import { FieldError } from "../../components/InlineFeedback.tsx";
import { useAppStore } from "../../store/app-store.ts";

export function BotNameHeading({ bot, onRenamed }: { bot: { id: string; name: string }; onRenamed?: () => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const errorId = useId();
  const nameButton = useRef<HTMLButtonElement>(null);
  const editing = useRef(false); // false once saved or cancelled, so the blur of the closing field saves nothing
  const open = () => { editing.current = true; setDraft(bot.name); setError(""); };

  const close = () => { editing.current = false; setDraft(null); setError(""); requestAnimationFrame(() => nameButton.current?.focus()); };
  const save = async () => {
    if (draft === null || saving || !editing.current) return;
    const next = draft.trim();
    if (!next) { setError("请输入新的 Bot 名称"); return; }
    if (next === bot.name) { close(); return; }
    setSaving(true);
    try {
      await apiFetch(`/api/bots/${encodeURIComponent(bot.id)}`, { method: "PATCH", body: JSON.stringify({ name: next }) });
      close();
      onRenamed?.();
      useAppStore.getState().refreshWorkspace();
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : "重命名失败");
    } finally {
      setSaving(false);
    }
  };

  if (draft === null) {
    return <h2 className="crane-bot-identity-name crane-bi-name">
      <button ref={nameButton} type="button" className="crane-bi-name-btn" title="重命名（F2）" aria-keyshortcuts="F2"
        onClick={open} onKeyDown={(event) => { if (event.key === "F2") { event.preventDefault(); open(); } }}>{bot.name}</button>
    </h2>;
  }
  return <div className="min-w-0">
    <input autoFocus aria-label="Bot 名称" maxLength={120} value={draft} disabled={saving} className="crane-field h-8 w-full"
      aria-invalid={error ? "true" : "false"} aria-describedby={error ? errorId : undefined}
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => { setDraft(event.target.value); if (error) setError(""); }}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void save(); }
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
      }}
      onBlur={() => { if (!error) void save(); }} />
    <FieldError id={errorId} message={error} />
  </div>;
}
