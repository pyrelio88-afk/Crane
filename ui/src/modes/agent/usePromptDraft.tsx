import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject, type SetStateAction } from "react";
import { FileText } from "../../components/Icons.tsx";
import { Button } from "../../components/ui/Button.tsx";
import { readWorkspacePreference, useWorkspaceDraft } from "../../lib/workspace-preferences.ts";

type Editor = RefObject<HTMLTextAreaElement | null>;
type Range = { start: number; end: number; direction: HTMLTextAreaElement["selectionDirection"]; scroll: number };
type Change = { key: string; before: string; after: string; selection: Range; result: Range };
type Options = { editor: Editor; disabled: boolean; close: () => void; open: () => void };

const action = "flex w-full items-center gap-2 rounded-[var(--radius-sm)] p-2.5 text-xs hover:bg-[var(--surface-2)]";
const label = /^(?:目标|任务|背景|要求|限制|约束|输出|格式|步骤|示例|注意事项)：/u;

// Deliberately narrow: no markdown, routes, mentions, snippets, links or ambiguous quoted prose.
// Insert a line break *after* existing punctuation. Never remove, reorder or invent any content.
function suggest(text: string, selection: Range) {
  const selected = selection.start !== selection.end;
  const start = selected ? selection.start : 0;
  const end = selected ? selection.end : text.length;
  const source = text.slice(start, end);
  if (text.length > 8000 || !/^[\p{Script=Han}0-9：，、。；！？ \n]+$/u.test(text)
    || (start > 0 && text[start - 1] !== "\n") || (end < text.length && text[end] !== "\n")
    || !label.test(source) || source.includes("\n")) return null;
  let cursor = selection.start;
  const replacement = source.replace(/[。；！？](?=[^。；！？])/gu, (mark: string, offset: number) => {
    if (!label.test(source.slice(offset + 1, offset + 8))) return mark;
    if (!selected && offset < selection.start) cursor++;
    return mark + "\n";
  });
  const after = text.slice(0, start) + replacement + text.slice(end);
  const result = { ...selection, start: cursor, end: selected ? start + replacement.length : cursor };
  return { source, replacement, after, result };
}

function restore(input: HTMLTextAreaElement, selection: Range) {
  input.focus({ preventScroll: true });
  input.setSelectionRange(selection.start, selection.end, selection.direction);
  input.scrollTop = selection.scroll;
}

export function usePromptDraft(thread: string) {
  const key = "crane_code_draft:" + thread;
  const [text, write, isDraftCurrent] = useWorkspaceDraft(key);
  const [composing, setComposing] = useState(false);
  const [undo, setUndo] = useState<Change | null>(null);
  const [preview, setPreview] = useState<{ selection: Range; key: string; before: string } | null>(null);
  const pending = useRef<{ input: HTMLTextAreaElement; selection: Range; expected: string } | null>(null);

  const invalidate = useCallback(() => {
    setPreview(null);
    setUndo(null);
    pending.current = null;
  }, []);
  const setText = useCallback((next: SetStateAction<string>) => {
    invalidate();
    write(next);
  }, [invalidate, write]);

  useEffect(() => {
    const onStorage = (e: StorageEvent) => { if (!e.key || e.key === key) invalidate(); };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [invalidate, key]);
  useLayoutEffect(() => {
    const target = pending.current;
    pending.current = null;
    if (target && target.input.isConnected && target.expected === text && !target.input.closest("[inert]")) {
      restore(target.input, target.selection);
    }
  }, [text]);

  const composition = {
    onCompositionStart: () => { invalidate(); setComposing(true); },
    onCompositionEnd: () => setComposing(false),
  };

  function controls({ editor, disabled, close, open }: Options) {
    const blocked = disabled || composing;
    const current = (input: HTMLTextAreaElement) => !blocked && input.isConnected && !input.closest("[inert]")
      && input.value === text && readWorkspacePreference<string | null>(key, null) === text;
    function begin() {
      const input = editor.current;
      if (!input || blocked) return;
      const selection = { start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection, scroll: input.scrollTop };
      setPreview(current(input) ? { key, before: text, selection } : null);
      open();
    }
    function apply(change: Change, revert: boolean) {
      const input = editor.current;
      if (!input || !current(input) || change.key !== key || (revert ? change.after : change.before) !== text) {
        invalidate();
        open();
        return;
      }
      const expected = revert ? change.before : change.after;
      pending.current = { input, expected, selection: revert ? change.selection : change.result };
      setPreview(null);
      setUndo(revert ? null : change);
      write(expected);
      close();
    }
    function cancel() {
      setPreview(null);
      close();
      const input = editor.current;
      if (input && preview?.key === key && preview.before === text && current(input)) restore(input, preview.selection);
    }
    function page() {
      const valid = preview && preview.key === key && preview.before === text && !blocked;
      const proposal = valid ? suggest(text, preview.selection) : null;
      const change = valid && proposal && proposal.after !== text
        ? { ...preview, after: proposal.after, result: proposal.result } : null;
      return <div className="flex min-w-0 flex-col gap-3 text-xs">
        <h3 className="font-semibold">整理提示词（本机）</h3>
        {proposal && change
          ? <div tabIndex={0} className="max-h-[36vh] space-y-1 overflow-y-auto whitespace-pre-wrap [overflow-wrap:anywhere] leading-relaxed">
              <h4 className="font-medium text-[var(--fg-2)]">原文</h4>
              <p>{proposal.source}</p>
              <h4 className="pt-1 font-medium text-[var(--fg-2)]">建议</h4>
              <p>{proposal.replacement}</p>
            </div>
          : <p role="status">{!valid ? "草稿已变，请重新检查。" : proposal
            ? "段落已清晰，无需调整。" : "暂不调整。仅按中文段落中已有的「目标：」「限制：」「输出：」等分行。"}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button data-autofocus="" onClick={cancel}>取消</Button>
          {change && <Button variant="primary" onClick={() => apply(change, false)}>
            {change.selection.start === change.selection.end ? "应用到草稿" : "替换选区"}
          </Button>}
        </div>
      </div>;
    }
    const items = <>
      <button type="button" className={action} onClick={begin} disabled={blocked}>
        <FileText aria-hidden />整理提示词（本机）
      </button>
      {undo && undo.key === key && undo.after === text && <button type="button" className={action}
        onClick={() => apply(undo, true)} disabled={blocked}>撤销整理</button>}
    </>;
    return { items, page };
  }
  return { text, setText, composition, controls, isDraftCurrent };
}
