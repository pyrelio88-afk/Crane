import { InlineBanner } from "../../components/InlineFeedback.tsx";
import { Button } from "../../components/ui/Button.tsx";
import { EmptyState } from "../../components/ui/EmptyState.tsx";
import { ADD_BOT_EVENT } from "../../lib/nav-slots.ts";
import { useAppStore } from "../../store/app-store.ts";

export function ConversationListStatus({ selected, hasConversations, error, loading, onRetry }: {
  selected: boolean;
  hasConversations: boolean;
  error: string;
  loading: boolean;
  onRetry: () => void;
}) {
  const retry = <Button size="sm" loading={loading} onClick={onRetry}>重试</Button>;
  // A partial failure must not displace an open conversation or its draft.
  if (selected) {
    if (!error) return null;
    return (
      <InlineBanner tone="error" dense className="mx-4 mt-2">
        <div className="flex flex-wrap items-center justify-between gap-2"><span>{error}</span>{retry}</div>
      </InlineBanner>
    );
  }

  return (
    <main className="crane-main flex min-w-0 flex-1 items-center-safe justify-center overflow-y-auto p-4">
      {error ? <EmptyState title={<span role="alert">{error}</span>} actions={retry} />
        : loading ? <p className="text-sm text-[var(--fg-2)]" role="status">正在读取对话…</p>
        : hasConversations ? <EmptyState title="选择一个对话" actions={
          <Button onClick={() => useAppStore.getState().toggleSidebar(true)}>显示会话列表</Button>
        } />
        : <EmptyState title="还没有 Bot 对话" actions={
          <Button variant="primary" onClick={() => window.dispatchEvent(new CustomEvent(ADD_BOT_EVENT))}>添加 Bot</Button>
        } />}
    </main>
  );
}
