import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import { BookUser, ChevronLeft, FileUp, Pencil, Plus, X } from "./Icons.tsx";
import { apiFetch } from "../lib/api.ts";
import { Popover } from "./ui/Popover.tsx";
import { FieldError, InlineBanner } from "./InlineFeedback.tsx";
import type { ConversationRoleCard } from "../../../src/role-cards.ts";
import { Button, IconButton } from "./ui/Button.tsx";

const empty = { name: "", prompt: "", tools: "" };

export function useRoleCards(loadKey?: unknown) {
  const [cards, setCards] = useState<ConversationRoleCard[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    void apiFetch<{ cards: ConversationRoleCard[] }>("/api/role-cards")
      .then((result) => { if (current) setCards(result.cards ?? []); })
      .catch(() => { if (current && loadKey) setError("角色卡加载失败"); });
    return () => { current = false; };
  }, [loadKey]);
  return { cards, setCards, loadError: error };
}

export function RoleCardMenuBody({
  cards,
  setCards,
  value,
  onChange,
  onDone,
  onBack,
  onClose,
}: {
  cards: ConversationRoleCard[];
  setCards: React.Dispatch<React.SetStateAction<ConversationRoleCard[]>>;
  value?: string | null;
  onChange: (id: string | null) => void;
  onDone?: () => void;
  onBack?: () => void;
  onClose?: () => void;
}) {
  const nameErrorId = useId();
  const promptErrorId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState(empty);
  const [fieldErrors, setFieldErrors] = useState<{ name?: string; prompt?: string }>({});
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function save(payload: unknown, id?: string) {
    setError("");
    setBusy(true);
    try {
      const saved = await apiFetch<ConversationRoleCard>(id ? `/api/role-cards/${encodeURIComponent(id)}` : "/api/role-cards", {
        method: id ? "PATCH" : "POST", body: JSON.stringify(payload),
      });
      setCards((list) => [...list.filter((card) => card.id !== saved.id), saved]);
      onChange(saved.id);
      setEditing(null);
      onDone?.();
    } catch (problem) { setError(problem instanceof Error ? problem.message : "保存角色卡失败"); }
    finally { setBusy(false); }
  }

  return <>
    <div className="mb-2 flex items-center justify-between gap-2">
      <div className="flex items-center gap-1">
        {editing === null && onBack && (
          <IconButton aria-label="返回" onClick={onBack}>
            <ChevronLeft />
          </IconButton>
        )}
        <h3 className="text-xs font-semibold">{editing === "" ? "新建角色卡" : editing ? "编辑角色卡" : "角色卡"}</h3>
      </div>
      {onClose && (
        <IconButton aria-label="关闭角色卡" onClick={onClose}>
          <X />
        </IconButton>
      )}
    </div>
    {editing !== null ? <form noValidate className="grid gap-2" onSubmit={(event) => {
      event.preventDefault();
      const nextErrors: { name?: string; prompt?: string } = {};
      if (!draft.name.trim()) nextErrors.name = "请输入角色卡名称";
      if (!draft.prompt.trim()) nextErrors.prompt = "请输入角色卡提示词";
      if (nextErrors.name || nextErrors.prompt) {
        setFieldErrors(nextErrors);
        if (nextErrors.name) nameRef.current?.focus();
        else promptRef.current?.focus();
        return;
      }
      setFieldErrors({});
      void save({ ...draft, name: draft.name.trim(), prompt: draft.prompt.trim(), tools: draft.tools.split(/[,，\s]+/).filter(Boolean) }, editing || undefined);
    }}>
      <div>
        <input ref={nameRef} className="crane-field" aria-label="角色卡名称" aria-invalid={fieldErrors.name ? "true" : "false"}
          aria-describedby={fieldErrors.name ? nameErrorId : undefined} placeholder="名称" maxLength={120} value={draft.name}
          onChange={(event) => { setDraft({ ...draft, name: event.target.value }); if (fieldErrors.name) setFieldErrors((cur) => ({ ...cur, name: undefined })); }} />
        <FieldError id={nameErrorId} message={fieldErrors.name} />
      </div>
      <div>
        <textarea ref={promptRef} className="crane-field" rows={5} aria-label="角色卡提示词" aria-invalid={fieldErrors.prompt ? "true" : "false"}
          aria-describedby={fieldErrors.prompt ? promptErrorId : undefined} placeholder="提示词" maxLength={32000} value={draft.prompt}
          onChange={(event) => { setDraft({ ...draft, prompt: event.target.value }); if (fieldErrors.prompt) setFieldErrors((cur) => ({ ...cur, prompt: undefined })); }} />
        <FieldError id={promptErrorId} message={fieldErrors.prompt} />
      </div>
      <input className="crane-field" aria-label="角色卡工具" placeholder="工具名称，用逗号分隔" value={draft.tools} onChange={(event) => setDraft({ ...draft, tools: event.target.value })} />
      <div className="flex items-center justify-end gap-2">
        <Button onClick={() => { setEditing(null); setFieldErrors({}); }} size="sm">返回</Button>
        <Button type="submit" disabled={busy} variant="primary" size="sm">保存并使用</Button>
      </div>
    </form> : <>
      <button type="button" className="block w-full rounded-[var(--radius-sm)] px-3 py-2 text-left text-xs hover:bg-[var(--surface-2)]"
        onClick={() => { onChange(null); onDone?.(); }}>无附加角色卡</button>
      {cards.map((card) => <div key={card.id} className="flex items-center rounded-[var(--radius-sm)] hover:bg-[var(--surface-2)]">
        <button type="button" className="min-w-0 flex-1 truncate px-3 py-2 text-left text-xs" aria-pressed={value === card.id}
          onClick={() => { onChange(card.id); onDone?.(); }}>{card.name}</button>
        <IconButton aria-label={`编辑 ${card.name}`}
          onClick={() => { setDraft({ name: card.name, prompt: card.prompt, tools: card.tools.join(", ") }); setFieldErrors({}); setEditing(card.id); }}><Pencil /></IconButton>
      </div>)}
      <div className="mt-3 flex flex-wrap items-center gap-2 pt-1">
        <IconButton aria-label="新建" className="text-xs" onClick={() => { setDraft(empty); setFieldErrors({}); setEditing(""); }}><Plus />新建</IconButton>
        <IconButton asChild><label className="cursor-pointer text-xs">
          <FileUp />导入卡片
          <input type="file" accept=".json,.md,.markdown" className="sr-only" aria-label="导入卡片" disabled={busy} onChange={async (event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (!file) return;
            try {
              if (file.size > 1_000_000) throw new Error("卡片文件最多 1 MB");
              const source = await file.text();
              await save({ import: file.name.toLowerCase().endsWith(".json") ? JSON.parse(source) : source });
            } catch (problem) { setError(problem instanceof Error ? problem.message : "无法导入卡片"); }
          }} />
        </label></IconButton>
      </div>
    </>}
    <InlineBanner tone="error" message={error} onDismiss={() => setError("")} dense className="mt-2" />
  </>;
}

export function RoleCardPicker({ value, onChange, disabled }: {
  value?: string | null;
  onChange: (id: string | null) => void;
  disabled?: boolean;
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const { cards, setCards, loadError } = useRoleCards(open);
  const selected = cards.find((card) => card.id === value);
  const closePopover = useCallback(() => setOpen(false), []);

  return <div className="relative">
    <IconButton ref={triggerRef} className="crane-role-picker-trigger max-w-32 text-xs" aria-label="角色卡" aria-expanded={open} disabled={disabled}
      onClick={() => { setOpen((previous) => !previous); }}>
      <BookUser className="shrink-0" /><span className="truncate">{selected?.name ?? (value ? "角色卡已移除" : "角色卡")}</span>
    </IconButton>
    <Popover open={open} onClose={closePopover} triggerRef={triggerRef} className="crane-composer-popover max-h-[min(440px,65vh)] overflow-y-auto" aria-label="选择角色卡">
      <RoleCardMenuBody
        cards={cards}
        setCards={setCards}
        value={value}
        onChange={onChange}
        onDone={() => { setOpen(false); requestAnimationFrame(() => triggerRef.current?.focus()); }}
        onClose={() => { setOpen(false); requestAnimationFrame(() => triggerRef.current?.focus()); }}
      />
      <InlineBanner tone="error" message={loadError} dense className="mt-1" />
    </Popover>
  </div>;
}
