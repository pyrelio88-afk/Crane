/**
 * UX 第 2 批 · 一键导入 Claude Code / Codex / CC Switch 已有配置：先预览（地址、模型、Key 末 4 位），勾选后导入。
 * Core 只读对方的文件；完整 Key 不经过界面，导入时由 Core 直接写进 Crane 的密钥库。
 */
import { useEffect, useRef, useState } from "react";
import { apiFetch } from "../../lib/api.ts";
import { quotaPanelUpdate } from "../../lib/quota-panel.ts";
import { useAppStore } from "../../store/app-store.ts";
import { Dialog } from "../../components/ui/Dialog.tsx";
import { Button } from "../../components/ui/Button.tsx";

interface Candidate {
  id: string;
  source: "claude-code" | "codex" | "cc-switch";
  file: string;
  name: string;
  baseUrl: string;
  protocol: string;
  model?: string;
  keyHint?: string;
  importable: boolean;
  duplicate?: boolean;
  note?: string;
}
interface Preview { candidates: Candidate[]; problems: Array<{ source: string; message: string }> }
interface Result { imported: Array<{ id: string; name: string }>; skipped: Array<{ id: string; reason: string }> }

const SOURCE_LABEL: Record<Candidate["source"], string> = { "claude-code": "Claude Code", codex: "Codex", "cc-switch": "CC Switch" };
const selectable = (c: Candidate) => c.importable && !c.duplicate;

export function LocalImportDialog({ open, onClose, onImported }: { open: boolean; onClose: () => void; onImported?: () => void }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [scan, rescan] = useState(0);
  const scanStatus = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (!open) return;
    let live = true;
    setPreview(null); setError(""); setResult(null); setChosen(new Set());
    apiFetch<Preview>("/api/import/local-configs")
      .then((p) => { if (!live) return; setPreview(p); setChosen(new Set(p.candidates.filter(selectable).map((c) => c.id))); })
      .catch((e: Error) => { if (live) setError(e.message); });
    return () => { live = false; };
  }, [open, scan]);

  const run = async () => {
    setBusy(true); setError("");
    try {
      const r = await apiFetch<Result>("/api/import/local-configs", { method: "POST", body: JSON.stringify({ ids: [...chosen] }) });
      setResult(r);
      if (r.imported.length) useAppStore.getState().pushToast({ tone: "success", message: `已导入 ${r.imported.length} 个渠道到算力舱` });
      onImported?.();
    } catch (e) {
      setError((e as Error).message);
    } finally { setBusy(false); }
  };

  const toggle = (id: string) => setChosen((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const list = preview?.candidates ?? [];
  const noCandidate = preview !== null && !list.some(selectable);
  const canStartDirectly = !result && (noCandidate || (preview === null && Boolean(error)));

  return (
    <Dialog open={open} onClose={onClose} title="导入已有配置" maxWidth="max-w-2xl" trackOverlay>
      <div className="space-y-3 text-sm">
        <p className="text-xs leading-relaxed text-[var(--fg-2)]">
          仅读取本机 Claude Code、Codex 和 CC Switch 配置。Key 仅存 Crane 密钥库，只显示末 4 位。不迁移登录状态。
        </p>
        <p ref={scanStatus} role={!preview && error ? "alert" : "status"} tabIndex={-1}
          className={`text-xs focus-visible:outline-2 ${!preview && error ? "text-[var(--err)]" : "text-[var(--fg-2)]"}`}>
          {preview ? (list.length ? `找到 ${list.length} 项配置。` : "没有找到可导入的配置。")
            : error || "正在查找…"}
        </p>
        {preview?.problems.map((p) => <p key={p.source} className="text-xs text-[var(--warn)]">{SOURCE_LABEL[p.source as Candidate["source"]] ?? p.source}：{p.message}</p>)}
        {list.length > 0 && <ul className="max-h-[50vh] space-y-2 overflow-auto">
          {list.map((c) => (
            <li key={c.id} className="rounded-[var(--radius-sm)] border border-[var(--line)] px-3 py-2">
              <label className={`flex items-start gap-3 ${selectable(c) ? "cursor-pointer" : "opacity-70"}`}>
                <input type="checkbox" className="mt-1" checked={chosen.has(c.id)} disabled={!selectable(c) || Boolean(result)} onChange={() => toggle(c.id)} aria-label={c.name} />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-baseline gap-x-2">
                    <span className="font-medium">{c.name}</span>
                    <span className="text-[11px] text-[var(--fg-3)]">{SOURCE_LABEL[c.source]} · {c.file}</span>
                  </span>
                  <span className="block truncate font-mono text-[11px] text-[var(--fg-2)]">{c.baseUrl}{c.model ? ` · ${c.model}` : ""}{c.keyHint ? ` · Key •••• ${c.keyHint}` : ""}</span>
                  {c.duplicate && <span className="block text-[11px] text-[var(--fg-3)]">已在算力舱中</span>}
                  {c.note && <span className="block text-[11px] text-[var(--warn)]">{c.note}</span>}
                </span>
              </label>
            </li>
          ))}
        </ul>}
        {result && <div role="status" className="text-xs">
          <p className="font-medium">已导入 {result.imported.length} 项</p>
          {result.skipped.map((s) => <p key={s.id} className="text-[var(--fg-2)]">跳过：{list.find((c) => c.id === s.id)?.name ?? s.id}（{s.reason}）</p>)}
        </div>}
        {preview && error && <p role="alert" className="text-xs text-[var(--err)]">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2 pt-1">
          <Button size="sm" variant="ghost" onClick={onClose}>{result ? "关闭" : "取消"}</Button>
          {canStartDirectly ? <>
            <Button size="sm" onClick={() => {
              scanStatus.current?.focus();
              rescan((n) => n + 1);
            }}>重新查找</Button>
            <Button size="sm" variant="primary" onClick={() => {
              onClose();
              useAppStore.setState(quotaPanelUpdate("vault"));
            }}>添加 API 渠道</Button>
          </> : !result && <Button size="sm" variant="primary" disabled={!chosen.size} loading={busy} onClick={() => void run()}>导入所选（{chosen.size}）</Button>}
        </div>
      </div>
    </Dialog>
  );
}
