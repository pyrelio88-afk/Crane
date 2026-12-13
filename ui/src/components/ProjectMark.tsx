import { useId } from "react";
import { Archive, BarChart3, Code2, FileText, Folder } from "./Icons.tsx";

// Existing monograms survive rename and restore. Auto initials contain at most two UTF-16
// units. Use one full emoji + VS16 so an explicit pick cannot collide with those initials,
// and an older client's first scalar is still meaningful. Never classify projects by name.
const drawings = [
  { value: "", label: "文件夹", Icon: Folder },
  { value: "💻️", label: "代码", Icon: Code2 },
  { value: "📚️", label: "阅读", Icon: FileText },
  { value: "📊️", label: "分析", Icon: BarChart3 },
  { value: "🗄️", label: "归档", Icon: Archive },
] as const;
const emoji = [
  { value: "🪶️", label: "羽毛" },
  { value: "🌱️", label: "幼苗" },
  { value: "🎨️", label: "调色板" },
] as const;

// Accept one complete Unicode emoji, never a substring or an arbitrary ZWJ chain.
// RGI excludes redundant VS16 after default emoji such as ⭐️. Older WebViews
// without Unicode sets fall back to unambiguous single pictographs.
const singleEmoji = (() => {
  try {
    return new RegExp(String.raw`^(?:\p{RGI_Emoji}|[\p{Emoji_Presentation}&&\p{Extended_Pictographic}]\uFE0F)$`, "v");
  } catch {
    return /^(?=\p{Extended_Pictographic})(?:\p{Emoji_Presentation}|\p{Emoji}\uFE0F)$/u;
  }
})();

export function ProjectMark({ monogram }: { monogram?: string }) {
  const Icon = drawings.find(({ value }) => value === monogram)?.Icon;
  if (Icon) return <Icon className="shrink-0" />;
  if (typeof monogram === "string" && monogram.length <= 32 && !/^\p{Emoji_Component}\uFE0F?$/u.test(monogram) && singleEmoji.test(monogram)) {
    return <span aria-hidden="true" className="inline-grid size-[16px] shrink-0 place-items-center overflow-hidden text-xs leading-none">{monogram}</span>;
  }
  return <Folder className="shrink-0" />;
}

export function ProjectMarkPicker({ value, onChange }: { value: string; onChange: (mark: string) => void }) {
  const name = useId();
  const choice = ({ value: mark, label }: { value: string; label: string }) => {
    const checked = mark === value;
    const surface = checked ? "bg-[var(--cr-fill)]" : "hover:bg-[var(--cr-hover)]";
    return (
      <label key={mark} className="cursor-pointer">
        <input className="peer sr-only" type="radio" name={name} value={mark} checked={checked} onChange={() => onChange(mark)} />
        <span className={`relative inline-flex min-h-8 items-center gap-1 rounded-[var(--radius-sm)] px-2 text-xs peer-focus-visible:outline-2 peer-focus-visible:outline-offset-1 peer-focus-visible:outline-[var(--cr-accent)] ${surface}`}>
          <ProjectMark monogram={mark} />{label}
          {checked && (
            <span aria-hidden="true" className="pointer-events-none absolute inset-0 rounded-[var(--radius-sm)] border border-[var(--cr-ink-1)]">
              <span className="absolute end-px top-1 rounded-full border-2 border-[var(--cr-ink-1)]" />
            </span>
          )}
        </span>
      </label>
    );
  };
  return <fieldset className="min-w-0">
    <legend className="text-xs text-[var(--fg-2)]">项目图标</legend>
    <div className="mt-1 flex flex-wrap gap-1">{drawings.map(choice)}</div>
    <div className="mt-1 flex flex-wrap items-center gap-1">
      <span className="pl-2 text-xs text-[var(--fg-2)]">Emoji</span>{emoji.map(choice)}
    </div>
  </fieldset>;
}
