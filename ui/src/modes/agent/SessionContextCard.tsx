import { CircleGauge } from "../../components/Icons.tsx";

export interface SessionContext {
  used: number;
  window: number;
  share: number;
  messages: number;
  tools: number;
  system: number;
}

function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);
}

function ContextUsage({ ctx }: { ctx: SessionContext }) {
  return (
    <div>
      <div
        className="crane-ctx-bar"
        role="progressbar"
        aria-label="上下文用量"
        aria-valuemin={0}
        aria-valuemax={ctx.window}
        aria-valuenow={ctx.used}
      >
        <span data-part="system" style={{ width: `${(ctx.system / ctx.window) * 100}%` }} />
        <span data-part="tools" style={{ width: `${(ctx.tools / ctx.window) * 100}%` }} />
        <span data-part="messages" style={{ width: `${(ctx.messages / ctx.window) * 100}%` }} />
      </div>
      <p className="crane-dcard-line tabular-nums">{fmtTokens(ctx.used)} / {fmtTokens(ctx.window)} tokens</p>
      <p className="crane-ctx-legend">
        <i data-part="system" />系统 {fmtTokens(ctx.system)}
        <i data-part="tools" />工具 {fmtTokens(ctx.tools)}
        <i data-part="messages" />对话 {fmtTokens(ctx.messages)}
      </p>
    </div>
  );
}

export function sessionContextCard(ctx?: SessionContext) {
  const header = { title: "上下文", icon: <CircleGauge /> };
  if (!ctx?.window) return { ...header, body: null };

  return {
    ...header,
    meta: <span className="crane-dcard-muted tabular-nums">{Math.round(ctx.share * 100)}%</span>,
    body: <ContextUsage ctx={ctx} />,
  };
}
