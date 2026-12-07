/**
 * Turn known engine errors into plain words with the one thing the user can do next.
 * Unknown messages pass through unchanged (never hide the original detail).
 */
/** Where the banner's button takes the user: the compute pool of the current conversation kind, or the plugin store. */
export type ErrorActionKind = "compute" | "plugins";

export interface ErrorCopy {
  title: string;
  detail?: string;
  action?: { kind: ErrorActionKind; label: string };
}

const OPEN_COMPUTE = { kind: "compute", label: "打开算力舱" } as const;
const OPEN_PLUGINS = { kind: "plugins", label: "打开插件商店" } as const;

const RULES: Array<{ test: RegExp; copy: ErrorCopy }> = [
  {
    // R2 three-state delivery: 2xx received, reply lost or corrupt → outcome unknown, never auto re-sent.
    test: /accepted the request but the reply was lost or corrupt|no double delivery/i,
    copy: {
      title: "结果未知：对方已经收到请求，但回复丢失或损坏。",
      detail: "为避免重复执行，Crane 没有自动重发。请先在对方那里核对是否已经完成，再决定要不要重试。",
    },
  },
  {
    test: /Session log is corrupt; refusing to load/i,
    copy: { title: "这个线程的记录文件已损坏，无法打开。", detail: "原文件已原样保留，其他线程不受影响。" },
  },
  // UX batch 1: the pool / proxy / auth / limit / CLI errors Crane itself raises, each with a next step.
  {
    test: /no usable account|every account is disabled/i,
    copy: {
      title: "没有可用的账号或渠道。",
      detail: "账号都已停用，或没有一个能提供这个模型。到算力舱启用账号、添加 Key，或换一个模型。",
      action: OPEN_COMPUTE,
    },
  },
  {
    test: /专属代理|已拒绝直连|via dedicated proxy failed|SOCKS5 (?:authentication failed|handshake timeout|CONNECT failed)|proxy rejected CONNECT/i,
    copy: {
      title: "专属代理连不上，这一轮没有发出。",
      detail: "Crane 不会改走直连。到算力舱检查这个账号绑定的代理，或换一个代理后重试。",
      action: OPEN_COMPUTE,
    },
  },
  {
    test: /正在冷却|HTTP 429\b|\b429 (?:Too Many|限流)|too many requests|rate[_ ]?limit(?:ed|_exceeded)?\b|insufficient_quota|quota exceeded/i,
    copy: {
      title: "额度或请求频率到上限了。",
      detail: "稍等片刻再试，或到算力舱添加、切换其他账号。",
      action: OPEN_COMPUTE,
    },
  },
  {
    test: /鉴权失败|HTTP 40[13]\b|\b40[13] (?:Unauthorized|Forbidden)\b|invalid[_ ]?api[_ ]?key|incorrect api key|authentication_error/i,
    copy: {
      title: "账号鉴权失败：Key 或登录可能已失效。",
      detail: "到算力舱重新登录或更换 Key，再重试这一轮。",
      action: OPEN_COMPUTE,
    },
  },
  {
    test: /context_length_exceeded|maximum context length|prompt is too long|超过该模型的上下文窗口/i,
    copy: {
      title: "这一轮内容超过了模型的上下文上限。",
      detail: "缩短输入、压缩对话或新开一个线程；窗口设置偏小时，可以在算力舱调整这个渠道的上下文窗口。",
      action: OPEN_COMPUTE,
    },
  },
  {
    test: /spawn \S+ ENOENT|command not found|is not recognized as an internal or external command/i,
    copy: {
      title: "找不到要启动的命令行工具。",
      detail: "对应的 CLI 可能没有安装，或不在 Crane 能找到的 PATH 里。可以到插件与适配器商店安装。",
      action: OPEN_PLUGINS,
    },
  },
];

export function describeError(message: string): ErrorCopy | null {
  for (const rule of RULES) if (rule.test.test(message)) return rule.copy;
  return null;
}
