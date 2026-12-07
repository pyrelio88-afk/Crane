import React, { useEffect, useId, useRef, useState } from "react";
import {
  Check,
  CircleUserRound,
  Columns3,
  Copy,
  CornerDownLeft,
  Gauge,
  TextSearch,
  PanelRight,
  Puzzle,
  Settings,
  Download,
  KeyRound,
  Keyboard,
  Play,
  Plus,
  Search,
  LockKeyhole,
  Trash2,
  Upload,
} from "./Icons.tsx";
import { ApiError, apiFetch, streamPostSSE } from "../lib/api.ts";
import { tactileAudio } from "../lib/audio.ts";
import { applySavedLanguage, applyTypographyToDocument, applyVsCodeThemeJson, clearVsCodeThemeVars, getExplicitSavedTheme, normalizeFontPreference, normalizeFontSize, resolveFontWithOverride, toCoreFontPreference, VSCODE_THEME_STORAGE_KEY, type FontPreference } from "../lib/appearance.ts";
import { useAppStore, type ThemePreference } from "../store/app-store.ts";
import { Dialog } from "./ui/Dialog.tsx";
import { PersonaAvatar, VendorBrandIcon } from "./BrandIcons.tsx";
import { ConfirmActionButton, FieldError, InlineBanner } from "./InlineFeedback.tsx";
import { Button } from "./ui/Button.tsx";
import { ReviewerSettings } from "./ReviewerSettings.tsx";

// ---------------------------------------------------------------------------
// 2. Model Exchange (.fdmodel / Crane secret-free JSON preset export/import)
// ---------------------------------------------------------------------------

export function ModelExchangeModal({
  open,
  onClose,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  onImported?: () => void;
}) {
  const [jsonText, setJsonText] = useState("");
  const [status, setStatus] = useState<{ tone: "success" | "error"; message: string } | null>(null);

  const exportPresets = async () => {
    setStatus(null);
    try {
      const res = await apiFetch<{ providers: any[] }>("/api/pool");
      const sanitized = (res?.providers ?? []).map((p) => ({
        name: p.name,
        preset: p.preset,
        protocol: p.protocol,
        baseUrl: p.baseUrl,
        defaultModel: p.defaultModel,
        models: p.models,
        mode: p.mode,
      }));
      setJsonText(JSON.stringify({ format: "crane-fdmodel-v1", exportedAt: new Date().toISOString(), providers: sanitized }, null, 2));
      setStatus({ tone: "success", message: `已导出 ${sanitized.length} 个无密钥模型预设` });
    } catch (err: any) {
      setStatus({ tone: "error", message: err?.message || "导出模型预设失败" });
    }
  };

  const importPresets = async () => {
    setStatus(null);
    try {
      const parsed = JSON.parse(jsonText);
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.providers) ? parsed.providers : [parsed];
      let count = 0;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        await apiFetch("/api/pool", {
          method: "POST",
          body: JSON.stringify({
            preset: item.preset || "custom",
            name: item.name,
            baseUrl: item.baseUrl,
            protocol: item.protocol,
            defaultModel: item.defaultModel,
            models: item.models,
            mode: item.mode,
          }),
        });
        count++;
      }
      setStatus({ tone: "success", message: `成功导入 ${count} 个无密钥模型配置` });
      onImported?.();
    } catch (err: any) {
      setStatus({ tone: "error", message: `导入失败: ${err?.message || "JSON 无效"}` });
    }
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="无密钥模型预设导入导出 (.fdmodel)"
      maxWidth="max-w-2xl"
    >
      <div className="space-y-3">
        <div className="flex gap-2">
          <Button
            onClick={exportPresets}
          >
            <Download /> 导出当前渠道预设
          </Button>
          <Button
            onClick={importPresets}
            disabled={!jsonText.trim()}
            variant="primary"
          >
            <Upload /> 导入到 API 渠道
          </Button>
        </div>
        <InlineBanner tone={status?.tone ?? "info"} message={status?.message} onDismiss={() => setStatus(null)} dense />
        <textarea
          value={jsonText}
          onChange={(e) => setJsonText(e.target.value)}
          rows={12}
          placeholder="点击「导出」或粘贴 .fdmodel / Crane JSON 配置…"
          className="crane-field font-mono text-xs"
        />
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 3. Parallel Multi-Model Evaluation Runner
// ---------------------------------------------------------------------------

interface EvalResult {
  roleId: string;
  roleName: string;
  status: "idle" | "running" | "done" | "error";
  ttftMs: number | null;
  totalMs: number | null;
  charsPerSec: number | null;
  output: string;
  error?: string;
}

export function EvaluationRunnerModal() {
  const open = useAppStore((s) => s.evalOpen);
  const setModal = useAppStore((s) => s.setModal);

  const evalPromptErrId = useId();
  const evalPromptRef = useRef<HTMLInputElement>(null);
  const [roles, setRoles] = useState<Array<{ id: string; name: string; model?: string }>>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [prompt, setPrompt] = useState("用 3 句话对比 Rust 所有权与 TypeScript 类型系统的核心取舍。");
  const [promptError, setPromptError] = useState("");
  const [results, setResults] = useState<EvalResult[]>([]);
  const [running, setRunning] = useState(false);

  useEffect(() => {
    if (!open) return;
    apiFetch<any[]>("/api/roles")
      .then((list) => {
        const clean = (list ?? []).map((r) => ({ id: r.id, name: r.name || r.id, model: r.model }));
        setRoles(clean);
        setSelected((prev) => (prev.length ? prev : clean.slice(0, 2).map((r) => r.id)));
      })
      .catch(() => {});
  }, [open]);

  const runEval = async () => {
    if (running) return;
    if (!prompt.trim()) {
      setPromptError("请输入用于对比评测的提示词");
      evalPromptRef.current?.focus();
      return;
    }
    if (!selected.length) return;
    setPromptError("");
    setRunning(true);
    const targets = roles.filter((r) => selected.includes(r.id));
    setResults(
      targets.map((r) => ({
        roleId: r.id,
        roleName: r.name,
        status: "running",
        ttftMs: null,
        totalMs: null,
        charsPerSec: null,
        output: "",
      })),
    );

    await Promise.all(
      targets.map(async (role) => {
        const started = performance.now();
        let ttft: number | null = null;
        let text = "";
        try {
          const sess = await apiFetch<{ id: string }>(`/api/roles/${encodeURIComponent(role.id)}/sessions`, {
            method: "POST",
            body: JSON.stringify({ title: `[Eval] ${prompt.slice(0, 28)}` }),
          });
          await streamPostSSE(
            `/api/roles/${encodeURIComponent(role.id)}/sessions/${encodeURIComponent(sess.id)}/messages`,
            { text: prompt },
            (frame) => {
              const ev = frame.data;
              const delta = ev?.delta ?? ev?.text ?? ev?.content ?? "";
              if ((frame.event === "delta" || ev?.type === "delta" || ev?.type === "thought" || ev?.type === "reasoning") && typeof delta === "string" && delta) {
                if (ttft === null) ttft = Math.round(performance.now() - started);
                if (ev?.type !== "reasoning" && ev?.type !== "thought") text += delta;
                setResults((prev) =>
                  prev.map((item) =>
                    item.roleId === role.id ? { ...item, ttftMs: ttft, output: text } : item,
                  ),
                );
              }
            },
          );
          const totalMs = Math.max(1, Math.round(performance.now() - started));
          setResults((prev) =>
            prev.map((item) =>
              item.roleId === role.id
                ? {
                    ...item,
                    status: "done",
                    ttftMs: ttft ?? totalMs,
                    totalMs,
                    charsPerSec: Number(((text.length / totalMs) * 1000).toFixed(1)),
                    output: text || "(无文本输出)",
                  }
                : item,
            ),
          );
        } catch (err: any) {
          setResults((prev) =>
            prev.map((item) =>
              item.roleId === role.id
                ? { ...item, status: "error", totalMs: Math.round(performance.now() - started), error: err?.message || "执行失败" }
                : item,
            ),
          );
        }
      }),
    );
    setRunning(false);
  };

  return (
    <Dialog
      open={open}
      onClose={() => setModal("evalOpen", false)}
      title="多模型并行对比评测器"
      maxWidth="max-w-5xl"
    >
      <div className="crane-eval">
        <div className="crane-form-field">
          <span className="crane-form-field-label crane-form-field-label-row">
            <span>参与对比</span>
            <span className={`crane-form-count ${selected.length >= 2 ? "is-ok" : ""}`}>已选 {selected.length} 个 · 建议 2–4 个</span>
          </span>
          <div className="crane-eval-roles" role="group" aria-label="参与对比的角色">
            {roles.map((r) => {
              const on = selected.includes(r.id);
              return (
                <button
                  key={r.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() =>
                    setSelected((prev) => (on ? prev.filter((x) => x !== r.id) : [...prev, r.id]))
                  }
                  className="crane-eval-role"
                >
                  <PersonaAvatar id={r.id} name={r.name} size={20} />
                  <span className="truncate">{r.name}</span>
                  <span className="crane-member-pick-check" aria-hidden><Check /></span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="crane-form-field">
          <span className="crane-form-field-label">同一道题</span>
          <div className="crane-eval-prompt">
            <input
              ref={evalPromptRef}
              type="text"
              aria-label="并行评测提示词"
              aria-invalid={promptError ? "true" : "false"}
              aria-describedby={promptError ? evalPromptErrId : undefined}
              value={prompt}
              onChange={(e) => {
                setPrompt(e.target.value);
                if (promptError) setPromptError("");
              }}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void runEval(); } }}
              className="crane-field flex-1"
            />
            <Button
              disabled={running || !selected.length}
              loading={running}
              onClick={runEval}
              variant="primary" size="lg"
            >
              <Play aria-hidden />
              <span>{running ? "并行评测中…" : "开始并行对比"}</span>
            </Button>
          </div>
          <FieldError id={evalPromptErrId} message={promptError} />
        </div>

        {results.length > 0 && (
          <div className="crane-eval-results">
            {results.map((r) => (
              <article key={r.roleId} className="crane-eval-card" data-status={r.status}>
                <header className="crane-eval-card-head">
                  <span className="crane-eval-card-name">
                    <PersonaAvatar id={r.roleId} name={r.roleName} size={20} />
                    <span className="truncate">{r.roleName}</span>
                  </span>
                  <span className="crane-eval-status">{r.status === "running" ? "生成中" : r.status === "done" ? "完成" : "失败"}</span>
                </header>
                <dl className="crane-eval-metrics">
                  <div><dt>TTFT</dt><dd>{r.ttftMs ?? "—"}<small>ms</small></dd></div>
                  <div><dt>总耗时</dt><dd>{r.totalMs ?? "—"}<small>ms</small></dd></div>
                  <div><dt>速率</dt><dd>{r.charsPerSec ?? "—"}<small>ch/s</small></dd></div>
                </dl>
                {r.error ? (
                  <InlineBanner tone="error" message={r.error} dense />
                ) : (
                  <div className="crane-eval-output">
                    {r.output || (r.status === "running" ? "正在流式输出…" : "")}
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 4. Global Command Palette & Search (Ctrl+K)
// ---------------------------------------------------------------------------

export function CommandPaletteModal({
  onNavigateThread,
}: {
  onNavigateThread?: (item: any) => void;
}) {
  const open = useAppStore((s) => s.paletteOpen);
  const mode = useAppStore((s) => s.mode);
  const setModal = useAppStore((s) => s.setModal);
  const toggleWorkbench = useAppStore((s) => s.toggleWorkbench);

  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<any[]>([]);
  const [hitsQuery, setHitsQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const searchSeqRef = useRef(0);
  const paletteListId = useId().replace(/:/g, "");

  type PaletteAction = { id: string; title: string; keys?: string; icon: React.ComponentType<{ size?: number; "aria-hidden"?: boolean }>; run: () => void };
  const actions: PaletteAction[] = [
    ...(mode === "code"
      ? [{ id: "act-quota", title: "打开 Code 算力舱与额度", keys: "Ctrl U", icon: Gauge, run: () => setModal("quotaOpen", true) }]
      : [{ id: "act-bot-pool", title: "打开 Bot 算力舱", keys: "Ctrl U", icon: CircleUserRound, run: () => setModal("botPoolOpen", true) }]),
    { id: "act-plugins", title: "打开按需插件与适配器商店", icon: Puzzle, run: () => setModal("pluginsOpen", true) },
    { id: "act-eval", title: "打开多模型并行评测器", icon: Columns3, run: () => setModal("evalOpen", true) },
    { id: "act-wb", title: "切换右侧工作台抽屉", keys: "Ctrl I", icon: PanelRight, run: () => toggleWorkbench() },
    { id: "act-settings", title: "打开系统设置", keys: "Ctrl ,", icon: Settings, run: () => setModal("settingsOpen", true) },
  ];

  useEffect(() => {
    const seq = ++searchSeqRef.current;
    if (!open) {
      setQuery("");
      setHits([]);
      setHitsQuery("");
      return;
    }
    const q = query.trim();
    if (!q) {
      setHits([]);
      setHitsQuery("");
      return;
    }
    const timer = setTimeout(() => {
      apiFetch<any>(`/api/search?q=${encodeURIComponent(q)}`)
        .then((res) => {
          if (seq !== searchSeqRef.current) return;
          setHits(Array.isArray(res) ? res : Array.isArray(res?.hits) ? res.hits : []);
          setHitsQuery(q);
        })
        .catch(() => {
          if (seq !== searchSeqRef.current) return;
          setHits([]);
          setHitsQuery(q);
        });
    }, 120);
    return () => clearTimeout(timer);
  }, [open, query]);

  const trimmedQuery = query.trim();
  const needle = trimmedQuery.toLowerCase();
  const filteredActions = actions.filter((a) => !needle || a.title.toLowerCase().includes(needle));
  const activeHits = hitsQuery === trimmedQuery ? hits : [];
  const rows = [
    ...filteredActions.map((a) => ({ kind: "action" as const, id: a.id, title: a.title, item: a })),
    ...activeHits.map((h, i) => ({
      kind: "search" as const,
      id: `hit-${i}`,
      title: h.title || h.sessionId || h.roomId || "对话记录",
      sub: h.snippet || h.role || h.roleId || "",
      item: h,
    })),
  ];

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActiveIdx((i) => Math.min(rows.length - 1, i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActiveIdx((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter" && rows[activeIdx]) {
      e.preventDefault();
      const row = rows[activeIdx];
      if (row.kind === "action") {
        setModal("paletteOpen", false);
        row.item.run();
      } else {
        onNavigateThread?.(row.item);
        setModal("paletteOpen", false);
      }
    }
  };

  const runRow = (row: (typeof rows)[number]) => {
    setModal("paletteOpen", false);
    if (row.kind === "action") row.item.run();
    else onNavigateThread?.(row.item);
  };
  const renderRow = (row: (typeof rows)[number], idx: number) => {
    const active = idx === activeIdx;
    const Icon = row.kind === "action" ? row.item.icon : TextSearch;
    return (
      <button
        key={row.id}
        type="button"
        role="option"
        aria-selected={active}
        data-active={active ? "true" : "false"}
        onMouseMove={() => { if (!active) setActiveIdx(idx); }}
        onClick={() => runRow(row)}
        className="crane-palette-item"
      >
        <span className="crane-palette-icon" aria-hidden><Icon aria-hidden /></span>
        <span className="crane-palette-text">
          <span className="crane-palette-title">{row.title}</span>
          {row.kind === "search" && row.sub ? <span className="crane-palette-sub">{row.sub}</span> : null}
        </span>
        {row.kind === "action" && row.item.keys && (
          <span className="crane-palette-keys" aria-label={`快捷键 ${row.item.keys}`}>
            {row.item.keys.split(" ").map((k) => <kbd key={k} className="crane-kbd">{k}</kbd>)}
          </span>
        )}
        <span className="crane-palette-enter" aria-hidden><CornerDownLeft /></span>
      </button>
    );
  };
  const actionCount = rows.filter((r) => r.kind === "action").length;

  return (
    <Dialog open={open} onClose={() => setModal("paletteOpen", false)} title="搜索与命令" maxWidth="max-w-2xl">
      <div className="crane-palette" onKeyDown={handleKeyDown}>
        <div className="crane-palette-search">
          <Search className="crane-palette-search-icon" aria-hidden />
          <input
            type="text"
            autoFocus
            value={query}
            aria-label="搜索对话或命令"
            role="combobox"
            aria-expanded="true"
            aria-controls={`${paletteListId}-list`}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder="输入关键字检索全部对话，或选择快捷命令…"
            className="crane-palette-input"
          />
        </div>

        <div className="crane-palette-list" role="listbox" id={`${paletteListId}-list`} aria-label="结果">
          {actionCount > 0 && <div className="crane-palette-group" role="presentation">命令</div>}
          {rows.slice(0, actionCount).map((row, idx) => renderRow(row, idx))}
          {rows.length > actionCount && <div className="crane-palette-group" role="presentation">对话记录</div>}
          {rows.slice(actionCount).map((row, i) => renderRow(row, actionCount + i))}
          {rows.length === 0 && (
            <div className="crane-palette-empty">
              <p className="crane-palette-empty-title">没有匹配「{trimmedQuery}」的命令或对话</p>
            </div>
          )}
        </div>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 5. System & Connection Settings Modal (Ctrl+,)
// ---------------------------------------------------------------------------

export function SettingsModal() {
  const open = useAppStore((s) => s.settingsOpen);
  const entry = useAppStore((s) => s.settingsEntry);
  const setModal = useAppStore((s) => s.setModal);
  const theme = useAppStore((s) => s.theme);
  const setTheme = useAppStore((s) => s.setTheme);
  const language = useAppStore((s) => s.language);
  const setLanguage = useAppStore((s) => s.setLanguage);
  const soundEnabled = useAppStore((s) => s.soundEnabled);
  const setSoundEnabled = useAppStore((s) => s.setSoundEnabled);

  const [tab, setTab] = useState<"appearance" | "devices" | "security" | "channels" | "reviewer" | "shortcuts">(entry);
  useEffect(() => {
    if (open) setTab(entry);
  }, [entry, open]);
  const revisionRef = useRef(0);
  const [serverName, setServerName] = useState("Crane");
  const [font, setFont] = useState(() => resolveFontWithOverride("system"));
  const [fontSize, setFontSize] = useState<number>(16);
  const [devices, setDevices] = useState<any[]>([]);
  const [conn, setConn] = useState<any>(null);
  const [pairOut, setPairOut] = useState<string | null>(null);
  const [security, setSecurity] = useState<any>(null);
  const [channels, setChannels] = useState<any[]>([]);
  const channelTokenErrId = useId();
  const channelTokenRef = useRef<HTMLInputElement>(null);
  const [newChKind, setNewChKind] = useState("slack-socket");
  const [newChToken, setNewChToken] = useState("");
  const [newChTokenError, setNewChTokenError] = useState("");
  const [newChRole, setNewChRole] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [modelExchangeOpen, setModelExchangeOpen] = useState(false);
  const [pairCopied, setPairCopied] = useState(false);
  const [hasCustomTheme, setHasCustomTheme] = useState(() =>
    Boolean(typeof localStorage !== "undefined" && localStorage.getItem(VSCODE_THEME_STORAGE_KEY)),
  );

  useEffect(() => {
    if (!open) return;
    setNotice(null);
    setSaveError(null);
    setPairCopied(false);
    setHasCustomTheme(Boolean(typeof localStorage !== "undefined" && localStorage.getItem(VSCODE_THEME_STORAGE_KEY)));
    Promise.all([
      apiFetch<any>("/api/settings"),
      apiFetch<any[]>("/api/devices"),
      apiFetch<any>("/api/connection"),
      apiFetch<any>("/api/security"),
      apiFetch<any[]>("/api/channels"),
    ])
      .then(([s, d, c, sec, ch]) => {
        if (s) {
          revisionRef.current = s.revision ?? 0;
          const v = s.values ?? {};
          if (v.theme === "light" || v.theme === "dark") setTheme(v.theme, { persist: false });
          else if (v.theme === "system" && !getExplicitSavedTheme()) setTheme("system", { persist: false });
          applySavedLanguage(v.language, setLanguage);
          const nextFont = resolveFontWithOverride(v.font);
          const nextSize = normalizeFontSize(v.fontSize, 16);
          setFont(nextFont);
          setFontSize(nextSize);
          applyTypographyToDocument({ font: nextFont, fontSize: nextSize });
          if (typeof v.serverName === "string" && v.serverName.trim()) setServerName(v.serverName);
        }
        setDevices(d ?? []);
        setConn(c);
        setSecurity(sec);
        setChannels(ch ?? []);
      })
      .catch(() => {});
  }, [open, setTheme, setLanguage]);

  const latestPrefsRef = useRef({ theme, language, font, fontSize, serverName });
  latestPrefsRef.current = { theme, language, font, fontSize, serverName };
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());

  const saveAppearance = (patch: Partial<{ theme: ThemePreference; language: "zh-CN" | "en"; font: FontPreference; fontSize: number; serverName: string }>) => {
    setSaveError(null);
    latestPrefsRef.current = {
      ...latestPrefsRef.current,
      ...patch,
      theme: patch.theme ?? latestPrefsRef.current.theme,
    };
    const task = saveQueueRef.current.then(async () => {
      const cur = latestPrefsRef.current;
      const nextTheme: ThemePreference = cur.theme === "dark" || cur.theme === "light" || cur.theme === "system" ? cur.theme : "system";
      const nextFont = normalizeFontPreference(cur.font);
      const nextFontSize = normalizeFontSize(cur.fontSize, 16);
      const nextServerName = cur.serverName.trim() || "我的 Crane";
      const nextValues = {
        theme: nextTheme,
        language: cur.language,
        font: toCoreFontPreference(nextFont),
        fontSize: nextFontSize,
        serverName: nextServerName,
      };
      const sendPatch = (rev: number) =>
        apiFetch<any>("/api/settings", {
          method: "PATCH",
          body: JSON.stringify({ revision: rev, values: nextValues }),
        });
      try {
        const snap = await sendPatch(revisionRef.current);
        revisionRef.current = snap.revision;
        setNotice("设置已保存");
      } catch (err: any) {
        if (err instanceof ApiError && err.status === 409 && typeof err.payload?.current?.revision === "number") {
          try {
            const retrySnap = await sendPatch(err.payload.current.revision);
            revisionRef.current = retrySnap.revision;
            setNotice("设置已保存");
            return;
          } catch (retryErr: any) {
            setSaveError(retryErr?.message || "保存设置失败");
            return;
          }
        }
        setSaveError(err?.message || "保存设置失败");
      }
    });
    saveQueueRef.current = task.catch(() => {});
    return task;
  };

  return (
    <Dialog open={open} onClose={() => setModal("settingsOpen", false)} title="设置" maxWidth="max-w-4xl">
      <div className="mb-5">
        <div className="crane-settings-tabs flex flex-wrap gap-1" role="tablist" aria-label="设置分组">
          {[
            { id: "appearance", label: "外观与交互" },
            { id: "devices", label: "设备与局域网接入" },
            { id: "security", label: "安全审计" },
            { id: "channels", label: "IM 频道网关" },
            { id: "reviewer", label: "审查器" },
            { id: "shortcuts", label: "快捷键" },
          ].map((t) => (
            <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id as typeof tab)} className="crane-segmented-tab">
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <InlineBanner tone="success" message={notice} onDismiss={() => setNotice(null)} className="mb-4" />
      <InlineBanner tone="error" message={saveError} onDismiss={() => setSaveError(null)} className="mb-4" />

      {tab === "appearance" && (
        <div className="space-y-6 text-xs">
          <section className="crane-section-card space-y-4">
            <h3 className="text-[14px] font-semibold tracking-[-0.01em] text-[var(--fg)]">界面主题</h3>
            <div role="radiogroup" aria-label="界面主题选择" className="crane-segmented flex-wrap">
              {([
                ["system", "跟随系统"],
                ["light", "浅色"],
                ["dark", "深色"],
              ] as const).map(([id, title]) => (
                <label key={id} className="crane-segmented-tab" data-active={theme === id}>
                  <input className="sr-only" type="radio" name="crane-theme" value={id} checked={theme === id}
                    onChange={() => {
                      setTheme(id);
                      void saveAppearance({ theme: id });
                    }} />
                  {title}
                </label>
              ))}
            </div>
          </section>

          <div className="crane-section-card grid grid-cols-1 gap-3.5 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1.5 block font-medium text-[var(--fg-2)]">界面语言</span>
              <select
                value={language}
                onChange={(e) => {
                  const val = e.target.value as "zh-CN" | "en";
                  setLanguage(val);
                  void saveAppearance({ language: val });
                }}
                className="crane-select"
              >
                <option value="zh-CN">简体中文</option>
                <option value="en" disabled>English（即将支持）</option>
              </select>
            </label>

            <label className="block">
              <span className="mb-1.5 block font-medium text-[var(--fg-2)]">字体家族</span>
              <select
                value={font}
                onChange={(e) => {
                  const nextFont = normalizeFontPreference(e.target.value);
                  setFont(nextFont);
                  applyTypographyToDocument({ font: nextFont });
                  void saveAppearance({ font: nextFont });
                }}
                className="crane-select"
              >
                <option value="system">Geist（默认无衬线）</option>
                <option value="open-runde">Open Runde（圆润无衬线）</option>
                <option value="mono">Geist Mono（等宽字体）</option>
                <option value="serif">Source Serif 4（衬线）</option>
                <option value="dyslexic">OpenDyslexic（易读字体）</option>
              </select>
            </label>

            <div>
              <span className="mb-1.5 block font-medium text-[var(--fg-2)]">界面字号</span>
              <div className="crane-segmented flex w-full">
                {[
                  { size: 13, label: "13px 紧凑" },
                  { size: 14, label: "14px 标准" },
                  { size: 15, label: "15px 舒适" },
                  { size: 16, label: "16px 宽松" },
                ].map((opt) => (
                  <button
                    key={opt.size}
                    type="button"
                    data-active={fontSize === opt.size}
                    onClick={() => {
                      setFontSize(opt.size);
                      applyTypographyToDocument({ fontSize: opt.size });
                      void saveAppearance({ fontSize: opt.size });
                    }}
                    className="crane-segmented-tab flex-1 px-2 text-[12px] tabular-nums"
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <label className="block">
              <span className="mb-1.5 block font-medium text-[var(--fg-2)]">服务器展示名</span>
              <input
                type="text"
                value={serverName}
                onChange={(e) => setServerName(e.target.value)}
                onBlur={() => void saveAppearance({ serverName })}
                className="crane-field"
              />
            </label>
          </div>

          <div className="crane-section-card flex flex-wrap items-center justify-between gap-2.5">
            <label className="inline-flex items-center gap-2 text-xs text-[var(--fg)]">
              <input
                type="checkbox"
                checked={soundEnabled}
                onChange={(e) => {
                  setSoundEnabled(e.target.checked);
                  tactileAudio.enabled = e.target.checked;
                  if (e.target.checked) tactileAudio.play("approve");
                }}
              />
              <span>开启操作轻触音效</span>
            </label>
            <Button
              onClick={() => setModelExchangeOpen(true)}
              size="sm"
            >
              导入 / 导出模型配置预设
            </Button>
          </div>

          <div className="crane-section-card flex flex-wrap items-center justify-between gap-3">
            <div className="font-medium text-[var(--fg)]">VS Code / Open VSX 主题文件导入</div>
            <div className="flex items-center gap-2">
              <Button asChild size="sm"><label className="cursor-pointer">
                <span>导入 .json 主题</span>
                <input
                  type="file"
                  accept=".json,application/json"
                  className="hidden"
                  onChange={async (e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    if (!file) return;
                    setSaveError(null);
                    try {
                      const vars = applyVsCodeThemeJson(await file.text());
                      setHasCustomTheme(true);
                      setNotice(`已导入 VS Code 主题（映射 ${Object.keys(vars).length} 项色值）`);
                    } catch {
                      setNotice(null);
                      setSaveError("主题 JSON 解析失败，请检查文件格式");
                    }
                  }}
                />
              </label></Button>
              {hasCustomTheme && (
                <Button
                  onClick={() => {
                    clearVsCodeThemeVars();
                    setHasCustomTheme(false);
                    setSaveError(null);
                    setNotice("已恢复 Crane 默认主题色板");
                  }}
                  size="sm" className="text-[var(--fg-2)]"
                >
                  重置
                </Button>
              )}
            </div>
          </div>
          <ModelExchangeModal open={modelExchangeOpen} onClose={() => setModelExchangeOpen(false)} />
        </div>
      )}

      {tab === "devices" && (
        <div className="space-y-4 text-xs">
          <div className="crane-section-card flex flex-wrap items-center justify-between gap-2.5">
            <div>
              <div className="font-semibold text-[var(--fg)]">当前端点</div>
              <div className="mt-0.5 font-mono text-[11px] text-[var(--fg-2)]">
                {conn?.addresses?.join(" · ") || "127.0.0.1"} ({conn?.lan ? "局域网可访问" : "仅本机环回"})
              </div>
            </div>
            <Button
              onClick={async () => {
                setSaveError(null);
                try {
                  const res = await apiFetch<{ code: string }>("/api/devices/pair", { method: "POST", body: "{}" });
                  setPairOut(res.code);
                } catch (err: any) {
                  setSaveError(err?.message || "生成配对码失败");
                }
              }}
              variant="primary" size="sm"
            >
              <KeyRound /> 生成移动端/新终端配对码
            </Button>
          </div>
          {pairOut && (
            <div className="crane-pop-in flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-sm)] bg-[var(--cr-fill)] px-4 py-3 font-mono text-sm font-semibold text-[var(--fg)]">
              <span>新设备配对码：{pairOut}</span>
              <Button
                onClick={() => {
                  void navigator.clipboard?.writeText(pairOut).then(() => {
                    setPairCopied(true);
                    setTimeout(() => setPairCopied(false), 1800);
                  });
                }}
                size="sm" className="font-sans text-xs font-medium"
              >
                <span key={pairCopied ? "ok" : "cp"} className="crane-icon-swap">
                  {pairCopied ? <Check className="text-[var(--ok)]" /> : <Copy />}
                </span>
                <span>{pairCopied ? "已复制" : "复制配对码"}</span>
              </Button>
            </div>
          )}
          <div className="space-y-2">
            {devices.map((d) => (
              <div key={d.id} className="flex items-center justify-between rounded-[var(--radius-sm)] px-4 py-3 hover:bg-[var(--cr-hover)]">
                <div>
                  <span className="font-medium text-[var(--fg)]">{d.name}</span> {d.current && <span className="text-[var(--ok)]">(当前)</span>}
                </div>
                {!d.current && (
                  <ConfirmActionButton
                    ariaLabel={`吊销设备 ${d.name}`}
                    confirmLabel="确认吊销"
                    className="text-xs text-[var(--err)] hover:underline"
                    onConfirm={async () => {
                      setSaveError(null);
                      try {
                        await apiFetch(`/api/devices/${encodeURIComponent(d.id)}`, { method: "DELETE" });
                        setDevices((prev) => prev.filter((x) => x.id !== d.id));
                        setNotice(`已吊销设备 ${d.name}`);
                      } catch (err: any) {
                        setSaveError(err?.message || "吊销设备失败");
                      }
                    }}
                  >
                    吊销
                  </ConfirmActionButton>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "security" && (
        <div className="space-y-5 text-xs">
          <div className="crane-section-card flex items-center justify-between">
            <div className="flex items-center gap-2.5">
              <LockKeyhole className="text-[var(--ok)]" />
              <div className="font-medium text-[var(--fg)]">凭据与权限自检状态</div>
            </div>
            <Button
              onClick={async () => {
                setSaveError(null);
                try {
                  const res = await apiFetch<any>("/api/security/harden", { method: "POST" });
                  setSecurity(res);
                  setNotice("已收紧凭据文件权限");
                } catch (err: any) {
                  setSaveError(err?.message || "收紧权限失败");
                }
              }}
              variant="primary" size="sm"
            >
              一键收紧权限
            </Button>
          </div>
          {security && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              {[
                ["权限检查", security.supported === false ? "此平台不支持（Windows）" : "已启用"],
                ["凭据文件", security.ok ? "仅本人可读写" : `${(security.files ?? []).filter((f: any) => !f.ok).length} 个需要收紧`],
              ].map(([label, value]) => (
                <div key={label} className="flex items-center justify-between rounded-[var(--radius-sm)] bg-[var(--cr-fill)] px-4 py-3">
                  <span className="font-medium text-[var(--fg-2)]">{label}</span>
                  <span className="text-[var(--fg)]">{value}</span>
                </div>
              ))}
            </div>
          )}
          <details className="crane-inspector-section">
            <summary>查看技术详情 (JSON)</summary>
            <pre className="crane-code-pre mt-3 max-h-56 rounded-[var(--radius-lg)] p-4 text-[11px]">
              {JSON.stringify(security, null, 2)}
            </pre>
          </details>
        </div>
      )}

      {tab === "channels" && (
        <div className="space-y-3 text-xs">
          <form
            noValidate
            onSubmit={async (e) => {
              e.preventDefault();
              if (!newChToken.trim()) {
                setNewChTokenError("请输入频道 Bot / App Token");
                channelTokenRef.current?.focus();
                return;
              }
              setNewChTokenError("");
              setSaveError(null);
              try {
                const ch = await apiFetch<any>("/api/channels", {
                  method: "POST",
                  body: JSON.stringify({ kind: newChKind, token: newChToken.trim(), role: newChRole.trim() || undefined }),
                });
                setChannels((prev) => [...prev, ch]);
                setNewChToken("");
                setNotice("已添加 IM 频道网关");
              } catch (err: any) {
                setSaveError(err?.message || "添加频道失败");
              }
            }}
            className="space-y-1.5"
          >
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(170px,1.15fr)_1fr_1fr_auto]">
              <select aria-label="IM 频道类型" value={newChKind} onChange={(e) => setNewChKind(e.target.value)} className="crane-select">
                <option value="slack-socket">Slack Socket Mode</option>
                <option value="telegram">Telegram Bot</option>
                <option value="discord">Discord Bot</option>
                <option value="lark">飞书 Lark</option>
                <option value="webhook">通用 Webhook</option>
              </select>
              <input
                ref={channelTokenRef}
                type="password"
                aria-label="IM 频道 Token"
                aria-invalid={newChTokenError ? "true" : "false"}
                aria-describedby={newChTokenError ? channelTokenErrId : undefined}
                value={newChToken}
                onChange={(e) => {
                  setNewChToken(e.target.value);
                  if (newChTokenError) setNewChTokenError("");
                }}
                placeholder="Bot / App Token"
                className="crane-field"
              />
              <input type="text" value={newChRole} onChange={(e) => setNewChRole(e.target.value)} placeholder="绑定 Bot / Role ID" className="crane-field" />
              <Button type="submit" variant="primary">
                <Plus /> 添加频道
              </Button>
            </div>
            <FieldError id={channelTokenErrId} message={newChTokenError} />
          </form>
          <div className="space-y-2">
            {channels.map((ch) => (
              <div key={ch.id} className="flex items-center justify-between rounded-[var(--radius-sm)] px-4 py-3 hover:bg-[var(--cr-hover)]">
                <span className="inline-flex items-center gap-2.5">
                  <VendorBrandIcon idOrName={ch.kind} size={20} />
                  <span>{ch.kind} · {ch.role || "默认"} ({ch.id})</span>
                </span>
                <ConfirmActionButton
                  ariaLabel={`移除频道 ${ch.id}`}
                  confirmLabel="确认移除"
                  onConfirm={async () => {
                    setSaveError(null);
                    try {
                      await apiFetch(`/api/channels/${encodeURIComponent(ch.id)}`, { method: "DELETE" });
                      setChannels((prev) => prev.filter((x) => x.id !== ch.id));
                      setNotice(`已移除频道 ${ch.id}`);
                    } catch (err: any) {
                      setSaveError(err?.message || "移除频道失败");
                    }
                  }}
                >
                  <Trash2 />
                </ConfirmActionButton>
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "reviewer" && <ReviewerSettings />}
      {tab === "shortcuts" && (
        <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
          {[
            ["Ctrl+U / ⌘U", "打开算力舱与额度"],
            ["Ctrl+K / ⌘K", "全局命令与对话全文检索"],
            ["Ctrl+Shift+P / ⌘⇧P", "打开命令面板"],
            ["Ctrl+B / ⌘B", "显示或隐藏侧栏"],
            ["Ctrl+J / ⌘J", "Code 切换终端，Bot 与群聊打开详情"],
            ["Ctrl+` / ⌘`", "切换 Code 终端"],
            ["Ctrl+I / ⌘I", "折叠 / 展开右侧工作台抽屉"],
            ["Ctrl+, / ⌘,", "打开系统设置"],
            ["Ctrl+Shift+T", "恢复刚关闭的工作线程"],
            ["长按 Ctrl+Q", "桌面端防误退确认守卫"],
          ].map(([k, d]) => (
            <div key={k} className="flex items-center justify-between rounded-[var(--radius-sm)] bg-[var(--cr-fill)] px-4 py-3">
              <span className="flex items-center gap-2 text-[var(--fg-2)]">
                <Keyboard /> {d}
              </span>
              <kbd className="crane-kbd px-2 py-0.5 text-[11px]">{k}</kbd>
            </div>
          ))}
        </div>
      )}
    </Dialog>
  );
}
