import React from "react";
import { Sparkles } from "./Icons.tsx";

export interface PromptTemplateItem {
  id: string;
  trigger: string;
  title: string;
  body: string;
}

const DEFAULT_TEMPLATES: PromptTemplateItem[] = [
  {
    id: "review",
    trigger: "/review",
    title: "深度代码审查",
    body: "请审查 {{目标文件或Diff}} 的正确性、并发安全与性能瓶颈，按高/中/低优先级给出修复补丁。",
  },
  {
    id: "research",
    trigger: "/research",
    title: "派发闲置子智能体调研",
    body: "请调研 {{调研主题}}，对比 {{备选方案}} 的优缺点，并附可验证依据。",
  },
  {
    id: "handoff",
    trigger: "/handoff",
    title: "生成阶段交接摘要",
    body: "请汇总当前 {{任务目标}} 的进展、已修改文件与剩余阻塞项，便于下一模型接手。",
  },
];

export function findNextSlotRange(text: string, fromIndex = 0): [number, number] | null {
  const re = /\{\{[^}]+\}\}/g;
  re.lastIndex = Math.max(0, fromIndex);
  const match = re.exec(text) ?? (() => { re.lastIndex = 0; return re.exec(text); })();
  return match ? [match.index, match.index + match[0].length] : null;
}

/** Templates matching what follows the leading "/" (trigger or title, case-insensitive). */
export function filterTemplates(filter: string, templates: PromptTemplateItem[] = DEFAULT_TEMPLATES): PromptTemplateItem[] {
  const q = filter.trim().replace(/^\//, "").normalize("NFKC").toLowerCase();
  return templates.filter((t) => !q || t.trigger.slice(1).toLowerCase().includes(q) || t.title.toLowerCase().includes(q));
}

/** Whether a composer draft should show the "/" menu: a leading slash and no space yet. */
export function slashQuery(text: string): string | null {
  return text.startsWith("/") && !/\s/.test(text) ? text : null;
}

export function SlashTemplateMenu({
  filter,
  onSelect,
  activeIndex = 0,
  id,
  onHover,
}: {
  filter: string;
  onSelect: (tpl: PromptTemplateItem) => void;
  /** Highlighted row (driven by ↑↓ in the composer). */
  activeIndex?: number;
  /** Listbox id, for the textarea's aria-controls / aria-activedescendant. */
  id?: string;
  onHover?: (index: number) => void;
}) {
  const list = filterTemplates(filter);
  const listId = id ?? "crane-slash-templates";
  if (!list.length) return <div className="mb-2 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)] p-2.5" role="status">
    <div className="px-2.5 py-1.5 text-[11px] text-[var(--fg-3)]">没有匹配「{filter}」的模板</div>
  </div>;
  const active = Math.min(Math.max(activeIndex, 0), list.length - 1);

  return (
    <div className="mb-2 rounded-[var(--radius-lg)] border border-[var(--line)] bg-[var(--surface)] p-2.5">
      <div role="listbox" id={listId} aria-label="快捷模板">
      {list.map((tpl, index) => (
        <div
          key={tpl.id}
          id={`${listId}-${tpl.id}`}
          role="option"
          aria-selected={index === active}
          data-active={index === active || undefined}
          onMouseDown={(event) => event.preventDefault()}
          onMouseEnter={() => onHover?.(index)}
          onClick={() => onSelect(tpl)}
          className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[var(--radius-sm)] px-3.5 py-2.5 text-left text-xs hover:bg-[var(--surface-2)] ${index === active ? "bg-[var(--surface-2)]" : ""}`}
        >
          <span className="flex items-center gap-2">
            <Sparkles className="text-[var(--accent)]" aria-hidden />
            <span className="font-mono font-semibold text-[var(--fg)]">{tpl.trigger}</span>
            <span className="text-[var(--fg-2)]">{tpl.title}</span>
          </span>
        </div>
      ))}
      </div>
    </div>
  );
}
