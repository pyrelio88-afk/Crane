import React, { useEffect, useState } from "react";
import { apiFetch } from "../../lib/api.ts";
import { Button } from "../ui/Button.tsx";

export function PatchPreview({ roleId, sessionId, path }: { roleId: string; sessionId: string; path: string }) {
  const [patch, setPatch] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const key = encodeURIComponent(`${roleId}/${sessionId}`);
    setPatch(undefined);
    setFailed(false);
    apiFetch<{ rawDiff: string }>(`/api/worktrees/${key}/diff?base=HEAD&path=${encodeURIComponent(path)}`,
      { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) })
      .then(({ rawDiff }) => { if (!controller.signal.aborted) setPatch(rawDiff); })
      .catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [roleId, sessionId, path, revision]);
  return <section className="parallel-patch" aria-label={`${path} 改动`}>
    <div className="parallel-row"><code>{path}</code>
      <Button size="sm" onClick={() => refresh(revision + 1)}>刷新差异</Button></div>
    {failed ? <p role="alert">无法加载差异</p> : patch === undefined ? <p role="status">读取中…</p>
      : !patch ? <p>相对 HEAD 无可显示的差异，未跟踪文件不包含在 Git diff 中。</p>
      : <pre tabIndex={0}>{patch.slice(0, 64000).split("\n").map((line, i) =>
        <span key={i} data-sign={line[0]}>{line}{"\n"}</span>)}</pre>}
    {patch && patch.length > 64000 && <p>仅预览前 64,000 个字符，请在会话中查看完整改动。</p>}
  </section>;
}
