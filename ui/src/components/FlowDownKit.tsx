import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Download,
  Plus,
  Trash2,
  Upload,
} from "./Icons.tsx";
import { ApiError, apiFetch } from "../lib/api.ts";
import { tactileAudio } from "../lib/audio.ts";
import { applySavedLanguage, applyTypographyToDocument, applyVsCodeThemeJson, clearVsCodeThemeVars, getExplicitSavedTheme, normalizeFontPreference, normalizeFontSize, resolveFontWithOverride, toCoreFontPreference, VSCODE_THEME_STORAGE_KEY, type FontPreference } from "../lib/appearance.ts";
import { useAppStore, type ThemePreference } from "../store/app-store.ts";
import { ModalTabs } from "./ModalTabs.tsx";
import { previewPresets, projectPresets } from "./ModelPresets.ts";
import { Dialog } from "./ui/Dialog.tsx";
import { VendorBrandIcon } from "./BrandIcons.tsx";
import { ConfirmActionButton, FieldError, InlineBanner } from "./InlineFeedback.tsx";
import { Button } from "./ui/Button.tsx";
import { SHORTCUTS } from "../lib/shortcut-catalog.ts";
import { DevicePairing } from "./DevicePairing.tsx";
import { ReviewerSettings } from "./ReviewerSettings.tsx";
import "./settings-recovery.css";

// ---------------------------------------------------------------------------
// 2. Model Exchange (.fdmodel / Crane JSON preset export/import)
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
  const [busy, setBusy] = useState<"export" | "import" | null>(null);
  const preview = useMemo(() => previewPresets(jsonText), [jsonText]);
  const fieldId = useId();
  const botCount = preview.items.filter((item) => item.purpose === "bot").length;
  const summary = [preview.items.length - botCount && `Code ${preview.items.length - botCount} 项`, botCount && `Bot ${botCount} 项`]
    .filter(Boolean).join(" · ");

  const exportPresets = async () => {
    setStatus(null);
    setBusy("export");
    try {
      const res = await apiFetch<{ providers: unknown[] }>("/api/pool");
      const { items: providers, error } = projectPresets(res.providers);
      if (error) {
        setStatus({ tone: "error", message: res.providers.length ? error : "还没有可导出的 API 渠道" });
        return;
      }
      setJsonText(JSON.stringify({ format: "crane-fdmodel-v1", exportedAt: new Date().toISOString(), providers }, null, 2));
      setStatus({ tone: "success", message: `已导出 ${providers.length} 个预设` });
    } catch {
      setStatus({ tone: "error", message: "无法读取渠道，请检查连接后重试" });
    } finally {
      setBusy(null);
    }
  };

  const importPresets = async () => {
    const { items } = preview;
    if (!items.length || busy) return;
    setStatus(null);
    setBusy("import");
    let count = 0;
    try {
      for (const item of items) {
        await apiFetch("/api/pool", { method: "POST", body: JSON.stringify(item) });
        count++;
      }
      setJsonText("");
      setStatus({ tone: "success", message: `已导入 ${count} 个预设` });
    } catch {
      // Each successful POST creates a new channel. Never resubmit an acknowledged item.
      if (count) setJsonText(JSON.stringify({ providers: items.slice(count) }, null, 2));
      const prefix = count ? `已导入 ${count}/${items.length}，下方仅保留未确认项。` : "";
      setStatus({ tone: "error", message: `${prefix}无法创建渠道，请核对已有渠道和配置后重试` });
    } finally {
      setBusy(null);
      if (count) onImported?.();
    }
  };

  return (
    <Dialog open={open} onClose={onClose} title="模型预设" maxWidth="max-w-2xl">
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={fieldId} className="text-xs font-medium">.fdmodel / JSON</label>
          <Button size="sm" onClick={exportPresets} loading={busy === "export"} disabled={busy === "import"}>
            <Download /> 导出当前渠道
          </Button>
        </div>
        <InlineBanner tone={status?.tone ?? "info"} message={status?.message} onDismiss={() => setStatus(null)} dense />
        <p id={`${fieldId}-notice`} className="text-xs text-[var(--fg-2)]">仅导出预设字段，不含独立密钥字段。分享前请检查自定义地址中是否含有密钥。</p>
        <textarea
          id={fieldId}
          data-autofocus
          value={jsonText}
          readOnly={!!busy}
          aria-invalid={!!preview.error}
          aria-describedby={preview.error ? `${fieldId}-error` : `${fieldId}-notice`}
          onChange={(e) => { setStatus(null); setJsonText(e.target.value); }}
          rows={9}
          spellCheck={false}
          placeholder="粘贴渠道预设"
          className="crane-field font-mono text-xs"
        />
        <FieldError id={`${fieldId}-error`} message={preview.error} />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span role="status" className="text-xs text-[var(--fg-2)]">{summary}</span>
          <Button onClick={importPresets} disabled={!preview.items.length || busy === "export"}
            loading={busy === "import"} variant="primary">
            <Upload /> 导入到 API 渠道
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// 3. Parallel Multi-Model Evaluation Runner
// ---------------------------------------------------------------------------

export { EvaluationRunnerModal } from "./parallel/ParallelWorkspace.tsx";

// ---------------------------------------------------------------------------
// 4. Global Command Palette & Search (Ctrl+K)
// ---------------------------------------------------------------------------

export { CommandPaletteModal } from "./CommandPaletteModal.tsx";

// ---------------------------------------------------------------------------
// 5. System & Connection Settings Modal (Ctrl+,)
// ---------------------------------------------------------------------------

const SETTINGS_TABS = [
  { id: "appearance", label: "外观与交互" },
  { id: "devices", label: "设备与局域网接入" },
  { id: "security", label: "安全审计" },
  { id: "channels", label: "IM 频道网关" },
  { id: "reviewer", label: "审查器" },
  { id: "shortcuts", label: "快捷键" },
] as const;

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

  const [tab, setTab] = useState<typeof SETTINGS_TABS[number]["id"]>(entry);
  const settings = useRef<HTMLDivElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const importTheme = useRef<HTMLButtonElement>(null);
  const themeFile = useRef<HTMLInputElement>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [reload, setReload] = useState(0);
  const [hardening, setHardening] = useState(false);
  useEffect(() => {
    if (open) setTab(entry);
    else {
      setModelExchangeOpen(false);
      setNewChToken("");
      setNewChTokenError("");
    }
  }, [entry, open]);
  const revisionRef = useRef(0);
  const [serverName, setServerName] = useState("Crane");
  const [font, setFont] = useState(() => resolveFontWithOverride("system"));
  const [fontSize, setFontSize] = useState<number>(16);
  const [devices, setDevices] = useState<any[]>([]);
  const [conn, setConn] = useState<any>(null);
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
  const [hasCustomTheme, setHasCustomTheme] = useState(() =>
    Boolean(typeof localStorage !== "undefined" && localStorage.getItem(VSCODE_THEME_STORAGE_KEY)),
  );

  useEffect(() => {
    if (!open) return;
    setNotice(null);
    setSaveError(null);
    // A quick reopen can reuse a dialog still partway through its exit.
    const body = settings.current?.closest("[data-dialog-body]");
    if (body) body.scrollTop = 0;
    setHasCustomTheme(Boolean(typeof localStorage !== "undefined" && localStorage.getItem(VSCODE_THEME_STORAGE_KEY)));
  }, [open]);

  // Keep the action mounted through a retry, but never carry it into another panel.
  useEffect(() => { setLoadError(null); }, [open, tab]);

  // An import receipt can push its still-focused button below a short dialog.
  useLayoutEffect(() => {
    const button = importTheme.current;
    if (button && document.activeElement === button) button.scrollIntoView?.({ block: "nearest" });
  }, [notice, saveError, loadError, loading]);

  // A failed or slow audit must not mask the other pages or imply a safe connection.
  useEffect(() => {
    setLoading(false);
    if (!open || tab === "shortcuts" || tab === "reviewer") return;
    let current = true;
    setLoading(true);
    if (tab === "devices") setConn(null);
    if (tab === "security") setSecurity(null);
    const load = async () => {
      if (tab === "devices") {
        const [list, connection] = await Promise.all([apiFetch<any[]>("/api/devices"), apiFetch<any>("/api/connection")]);
        if (!current) return;
        if (!Array.isArray(list)) throw new Error("设备列表无效");
        setDevices(list);
        setConn(connection ?? {});
      } else if (tab === "security") {
        const result = await apiFetch<any>("/api/security");
        if (current) setSecurity(result);
      } else if (tab === "channels") {
        const list = await apiFetch<any[]>("/api/channels");
        if (current) setChannels(list);
      } else {
        const s = await apiFetch<any>("/api/settings");
        if (!current) return;
        const v = s?.values;
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("服务器设置无效");
        revisionRef.current = s.revision ?? 0;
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
    };
    void load().then(() => {
      if (!current) return;
      // Transfer focus before removing Retry, and only if the user has not moved on.
      if (retry.current && document.activeElement === retry.current) {
        settings.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
      }
      setLoadError(null);
    }, (err) => {
      if (current) setLoadError(err?.message || "请检查网络连接");
    }).finally(() => {
      if (current) setLoading(false);
    });
    return () => { current = false; };
  }, [open, tab, reload, setTheme, setLanguage]);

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

  const sharedDisabled = loading || !!loadError;
  // Keep recovery visible, but let an immediate local error own the assertive alert.
  const readTone = loading ? "info" : saveError ? "warning" : "error";
  return (
    <>
    <Dialog open={open} onClose={() => setModal("settingsOpen", false)} title="设置" maxWidth="max-w-4xl">
      <div ref={settings} className="crane-system-settings">
      <ModalTabs label="设置分组" items={SETTINGS_TABS} value={tab} onChange={setTab}>
      {loadError ? (
        <InlineBanner tone={readTone} dense className="mb-3">
          <div className="flex items-start justify-between gap-2">
            <span className="min-w-0 [overflow-wrap:anywhere]">
              {loading ? "正在载入…" : (tab === "appearance" ? "服务器设置加载失败：" : "加载失败：") + loadError}
            </span>
            <Button ref={retry} size="sm" loading={loading} onClick={() => setReload((n) => n + 1)}>重试</Button>
          </div>
        </InlineBanner>
      ) : loading && <span role="status" className="text-xs text-[var(--fg-2)]">正在载入…</span>}
      <InlineBanner tone="success" message={notice} onDismiss={() => setNotice(null)} className="mb-4" />
      <InlineBanner tone="error" message={saveError} onDismiss={() => setSaveError(null)} className="mb-4" />

      {tab === "appearance" && (
        <div className="min-w-0 space-y-4 text-xs">
          <section className="crane-section-card">
            <div className="flex flex-wrap items-center gap-2">
            <div role="radiogroup" aria-label="界面主题" className="crane-segmented flex-wrap">
              {([
                ["system", "跟随系统"],
                ["light", "浅色"],
                ["dark", "深色"],
              ] as const).map(([id, title]) => (
                <label key={id} className="crane-segmented-tab" data-active={theme === id}>
                  <input className="sr-only" type="radio" disabled={sharedDisabled} name="crane-theme" value={id} checked={theme === id}
                    onChange={() => {
                      setTheme(id);
                      void saveAppearance({ theme: id });
                    }} />
                  {title}
                </label>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button ref={importTheme} className="scroll-my-2" size="sm" onClick={() => themeFile.current?.click()}>
                导入 VS Code / Open VSX 主题
              </Button>
              <input
                  ref={themeFile}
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
                  重置主题
                </Button>
              )}
            </div>
            </div>
          </section>

          <fieldset disabled={sharedDisabled} className="crane-section-card grid min-w-0 grid-cols-1 gap-3.5 sm:grid-cols-2">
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
              <div role="group" aria-label="界面字号" className="crane-segmented flex w-full flex-wrap">
                {[
                  { size: 13, label: "13px 紧凑" },
                  { size: 14, label: "14px 标准" },
                  { size: 15, label: "15px 舒适" },
                  { size: 16, label: "16px 宽松" },
                ].map((opt) => (
                  <button
                    key={opt.size}
                    type="button"
                    aria-pressed={fontSize === opt.size}
                    data-active={fontSize === opt.size}
                    onClick={() => {
                      setFontSize(opt.size);
                      applyTypographyToDocument({ fontSize: opt.size });
                      void saveAppearance({ fontSize: opt.size });
                    }}
                    className="crane-segmented-tab basis-2/5 grow px-2 text-[12px] tabular-nums sm:basis-auto"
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
          </fieldset>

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
              <span>操作音效</span>
            </label>
            <Button
              disabled={sharedDisabled}
              onClick={() => setModelExchangeOpen(true)}
              size="sm"
            >
              导入 / 导出模型预设
            </Button>
          </div>

        </div>
      )}

      {open && tab === "devices" && !loading && !loadError && conn && (
        <div className="space-y-4 text-xs">
          <DevicePairing connection={conn} />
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

      {tab === "security" && !loading && !loadError && security && (
        <div className="space-y-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <span role="status">
              {!security.supported ? "当前平台不支持凭据权限检查"
                : security.ok ? "凭据权限检查通过"
                : `${security.files.filter((file: { ok: boolean }) => !file.ok).length} 项凭据权限需要收紧`}
            </span>
            {security.supported && !security.ok && (
              <Button
                loading={hardening}
                onClick={async () => {
                  setSaveError(null);
                  setNotice(null);
                  setHardening(true);
                  try {
                    const res = await apiFetch<any>("/api/security/harden", { method: "POST" });
                    setSecurity(res);
                    if (res.supported && !res.ok) setSaveError("仍有权限需要收紧，请检查技术详情");
                  } catch (err: any) {
                    setSaveError(err?.message || "收紧权限失败");
                  } finally {
                    setHardening(false);
                  }
                }}
                variant="primary" size="sm"
              >
                收紧权限
              </Button>
            )}
          </div>
          <details className="crane-inspector-section">
            <summary>凭据文件详情</summary>
            <pre className="crane-code-pre mt-3 max-h-56 rounded-[var(--radius-lg)] p-4 text-[11px]">
              {JSON.stringify(security, null, 2)}
            </pre>
          </details>
        </div>
      )}

      {tab === "channels" && !loading && !loadError && (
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
              <input type="text" value={newChRole} onChange={(e) => setNewChRole(e.target.value)} placeholder="绑定 Bot / Role ID" aria-label="绑定 Bot / Role ID" className="crane-field" />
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
        <div className="grid grid-cols-1 gap-x-8 text-xs sm:grid-cols-2" tabIndex={0} aria-label="快捷键列表" role="group">
          {SHORTCUTS.map(({ keys: k, label: d }) => (
            <div key={k} className="flex flex-wrap items-center justify-between gap-1 py-2">
              <span>{d}</span>
              <kbd className="crane-kbd px-2 py-0.5 text-[11px]">{k}</kbd>
            </div>
          ))}
        </div>
      )}
      </ModalTabs>
      </div>
    </Dialog>
    {/* Siblings: a child portal would also bubble Escape to the settings dialog. */}
    <ModelExchangeModal open={open && modelExchangeOpen} onClose={() => setModelExchangeOpen(false)} />
    </>
  );
}
