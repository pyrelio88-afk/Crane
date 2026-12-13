import React, { useEffect, useId, useRef, useState } from "react";
import { apiFetch } from "../../lib/api.ts";
import { useAppStore } from "../../store/app-store.ts";
import { useSidebarSources } from "../../features/sidebar/sources.ts";
import { Dialog } from "../ui/Dialog.tsx";
import { Button } from "../ui/Button.tsx";
import { Check, Play } from "../Icons.tsx";
import { PersonaAvatar } from "../BrandIcons.tsx";
import { InlineBanner } from "../InlineFeedback.tsx";
import { initial, inspect, labels, run, sharedFiles, stop, type Role, type Result, type Task } from "./run.ts";
import { PatchPreview } from "./PatchPreview.tsx";
import "./parallel.css";

function report(results: Result[]) {
  return results.map(({ task, output, error, branch, files, status, total, ttft }) => [
    `## ${task.role.name} · ${labels[status]}`,
    [task.projectName, branch, `首字 ${ttft ?? "—"} ms`, `耗时 ${total ?? "—"} ms`].filter(Boolean).join(" · "),
    task.prompt, output, error, files?.length && `未提交文件\n${files.map((path) => "- " + path).join("\n")}`,
  ].filter(Boolean).join("\n\n")).join("\n\n---\n\n");
}

export function EvaluationRunnerModal() {
  const open = useAppStore((s) => s.evalOpen);
  const projects = useSidebarSources((s) => s.code?.projects);
  const close = () => useAppStore.getState().setModal("evalOpen", false);
  const [roles, setRoles] = useState<Role[]>([]);
  const [loadError, setLoadError] = useState("");
  const [revision, reload] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [projectId, setProject] = useState("");
  const directoryHint = useId();
  const project = projects?.find((p) => p.id === projectId);
  const [prompt, setPrompt] = useState("");
  const [editing, configure] = useState(true);
  const [split, setSplit] = useState(false);
  const [notes, setNotes] = useState(new Map<string, string>());
  const [results, setResults] = useState<Result[]>([]);
  const [busy, setBusy] = useState(false);
  const [path, preview] = useState("");
  const [notice, setNotice] = useState("");
  const locked = useRef(false);
  const targets = roles.filter((r) => selected.includes(r.id));
  const overlaps = sharedFiles(results);
  const update = (task: Task, patch: Partial<Result>) =>
    setResults((prev) => prev.map((r) => r.task === task ? { ...r, ...patch } : r));

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    apiFetch<Role[]>("/api/roles", { signal: controller.signal }).then((list) => {
      if (controller.signal.aborted) return;
      const clean = list.map((r) => ({ id: r.id, name: r.name || r.id, model: r.model }));
      setRoles(clean);
      setLoadError(clean.length ? "" : "暂无可用角色，请先配置角色。");
      setSelected((prev) => {
        const kept = prev.filter((id) => clean.some((role) => role.id === id));
        return kept.length ? kept : clean.slice(0, 2).map((r) => r.id);
      });
    }).catch(() => { if (!controller.signal.aborted) setLoadError("无法读取角色"); });
    return () => controller.abort();
  }, [open, revision]);

  async function execute(retry?: Task) {
    if (locked.current) return;
    const tasks = retry ? [retry] : targets.map((role) => ({
      role, projectId: project?.id, projectName: project?.name,
      prompt: [prompt.trim(), split && notes.get(role.id)?.trim()].filter(Boolean).join("\n\n"),
    }));
    if (!tasks.length || tasks.some((t) => !t.prompt) || (!retry && projectId && !project)) return;
    locked.current = true;
    setBusy(true);
    configure(false);
    preview("");
    setNotice("");
    setResults((prev) => retry ? prev.map((r) => r.task === retry ? initial(retry) : r) : tasks.map(initial));
    try {
      await Promise.all(tasks.map((task) => run(task, (patch) => update(task, patch))));
    } finally {
      locked.current = false;
      setBusy(false);
      useAppStore.getState().refreshWorkspace();
    }
  }

  async function cancel(r: Result) {
    if (!r.sessionId) return;
    update(r.task, { status: "stopping", error: undefined });
    try {
      await stop(r.task, r.sessionId);
    } catch {
      setResults((prev) => prev.map((item) => item.task === r.task && item.status === "stopping"
        ? { ...item, status: r.status, error: "停止请求失败，请重试或打开会话核实。" } : item));
    }
  }

  const jump = (r: Result) => {
    if (!r.sessionId) return;
    close();
    useAppStore.getState().openConversation({ kind: "code", roleId: r.task.role.id, sessionId: r.sessionId });
  };
  const copy = async (text: string) => {
    try { await navigator.clipboard.writeText(text); setNotice("已复制"); }
    catch { setNotice("无法访问剪贴板，请手动选择文本复制。"); }
  };
  const stoppable = results.filter((r) => r.status === "running" || r.status === "approval");
  const pending = results.filter((r) => r.status === "approval").length;
  const invalid = !targets.length || targets.some((role) => !prompt.trim() && !(split && notes.get(role.id)?.trim()));
  return <Dialog open={open} onClose={close} title="并行工作台" maxWidth="max-w-5xl">
    <div className="crane-eval crane-parallel">
      {results.length > 0 && <div className="parallel-row">
        <strong>{results[0]?.task.projectName ?? "角色默认目录"} · {results.filter((r) => r.status === "done").length}/{results.length} 完成</strong>
        <span role="status">{notice}</span>
        <Button size="sm" onClick={() => void copy(report(results))}>复制 Markdown 报告</Button>
        <Button size="sm" aria-expanded={editing} onClick={() => configure(!editing)}>
          {editing ? "收起设置" : busy ? "查看设置" : "调整任务"}
        </Button>
      </div>}
      {editing && <>
        <div className="parallel-row">
          <div className="parallel-switch" role="group" aria-label="任务模式">
            <button type="button" disabled={busy} aria-pressed={!split} onClick={() => setSplit(false)}>同题对比</button>
            <button type="button" disabled={busy} aria-pressed={split} onClick={() => setSplit(true)}>分工协作</button>
          </div>
          <select className="crane-field" aria-label="运行目录" aria-describedby={directoryHint} disabled={busy} value={projectId} onChange={(e) => setProject(e.target.value)}>
            <option value="">各角色默认目录</option>
            {projectId && !project && <option value={projectId}>项目不可用</option>}
            {projects?.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
        <p id={directoryHint}>{project
          ? "独立 Git 工作树，仅包含已提交内容。创建失败不会回退到原目录。"
          : projectId ? "项目不可用，请重新选择运行目录。" : "默认目录可能重叠。并行改代码时，请选择 Git 项目。"}</p>
        {loadError && <div className="parallel-row"><span role="alert">{loadError}</span>
          <Button size="sm" onClick={() => reload(revision + 1)}>重新加载角色</Button></div>}
        <div className="crane-eval-roles" role="group" aria-label="参与对比的角色">
          {roles.map((role) => {
            const on = selected.includes(role.id);
            return <button type="button" key={role.id} disabled={busy} aria-pressed={on} className="crane-eval-role"
              onClick={() => setSelected(on ? selected.filter((id) => id !== role.id) : [...selected, role.id])}>
              <PersonaAvatar id={role.id} name={role.name} size={20} />
              <span className="truncate">{role.name}</span>
              <span className="crane-member-pick-check" aria-hidden><Check /></span>
            </button>;
          })}
        </div>
        <textarea disabled={busy} className="crane-field" rows={3} aria-label="并行评测提示词" aria-keyshortcuts="Control+Enter Meta+Enter"
          placeholder={split ? "共同目标和约束，可留空并分别填写任务" : "输入所有角色要完成的任务…"}
          value={prompt} onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing && !loadError) {
              e.preventDefault(); void execute();
            }
          }} />
        {split && <div className="crane-eval-results">{targets.map((role) => <label key={role.id}>{role.name}
          <textarea className="crane-field" rows={2} disabled={busy} placeholder="补充本角色的具体分工"
            value={notes.get(role.id) ?? ""} onChange={(e) => setNotes(new Map(notes).set(role.id, e.target.value))} />
        </label>)}</div>}
      </>}
      {(editing || busy) && <div className="parallel-row">
        <span role="status">已选 {targets.length} 个角色{busy ? " · 关闭面板后继续运行" : <span className="block sm:inline"> Ctrl / ⌘ + Enter</span>}
          {pending > 0 && ` · ${pending} 个等待审批`}</span>
        {stoppable.length > 1 && <Button onClick={() => stoppable.forEach((r) => void cancel(r))}>停止运行中的任务</Button>}
        {editing && <Button variant="primary" disabled={busy || invalid || !!loadError || !!projectId && !project} onClick={() => void execute()}>
          <Play aria-hidden />{busy ? "执行中…" : split ? "开始分工协作" : "开始并行对比"}
        </Button>}
      </div>}
      {results.length > 0 && <>
        {overlaps.size > 0 && <div className="parallel-overlap" role="status">
          多个工作树改动了相同路径，合并前请检查
          <div className="parallel-row">{[...overlaps].map((file) =>
            <Button size="sm" key={file} aria-pressed={path === file} onClick={() => preview(path === file ? "" : file)}>对比 {file}</Button>)}</div>
        </div>}
        <div className="crane-eval-results">{results.map((r) => {
          const { task, sessionId } = r;
          return <article key={task.role.id} aria-label={task.role.name} className="crane-eval-card" data-status={r.status}>
            <header className="crane-eval-card-head">
              <span className="crane-eval-card-name"><PersonaAvatar id={task.role.id} name={task.role.name} size={20} />
                <span className="truncate">{task.role.name}</span></span>
              <span className="crane-eval-status">{labels[r.status]}</span>
            </header>
            <details><summary>查看任务</summary><div className="crane-eval-output">{task.prompt}</div></details>
            {r.error && <InlineBanner tone="error" message={r.error} dense />}
            {r.output && <div className="crane-eval-output">{r.output}</div>}
            {r.status === "done" && !r.output && <p>无文本输出</p>}
            <dl className="crane-eval-metrics">
              <div><dt>首字</dt><dd>{r.ttft ?? "—"}<small>ms</small></dd></div>
              <div><dt>耗时</dt><dd>{r.total ?? "—"}<small>ms</small></dd></div>
              <div><dt>速率</dt><dd>{r.speed ?? "—"}<small>字/s</small></dd></div>
            </dl>
            {sessionId && path && r.files?.includes(path) &&
              <PatchPreview key={JSON.stringify([sessionId, path])} roleId={task.role.id} sessionId={sessionId} path={path} />}
            {r.files && <details><summary>{r.branch} · {r.files.length} 个未提交文件</summary>
              {r.files.map((file) => <button className="parallel-path" type="button" key={file} aria-pressed={file === path}
                onClick={() => preview(path === file ? "" : file)}>{overlaps.has(file) && "共同改动 · "}{file}</button>)}</details>}
            {r.gitError && <p>无法读取工作树状态</p>}
            <div className="parallel-row">
              {sessionId && <Button size="sm" onClick={() => jump(r)}>{r.status === "approval" ? "处理审批" : "打开会话"}</Button>}
              {stoppable.includes(r) && <Button size="sm" onClick={() => void cancel(r)}>停止</Button>}
              {!busy && (r.status === "error" || r.status === "cancelled") &&
                <Button size="sm" onClick={() => void execute(task)}>新会话重试</Button>}
              {r.output && <Button size="sm" onClick={() => void copy(r.output)}>复制输出</Button>}
              {!busy && sessionId && task.projectId && <Button size="sm" onClick={() => void inspect(task, sessionId,
                (patch) => setResults((prev) => prev.map((item) => item === r ? { ...r, ...patch } : item)))}>刷新改动</Button>}
            </div>
          </article>;
        })}</div>
      </>}
    </div>
  </Dialog>;
}
