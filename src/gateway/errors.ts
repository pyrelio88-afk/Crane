/**
 * RB1：网关错误的写出口。
 * - BC-01：状态码只写 400–599，厂商码/插件码映射为 502，原值放进 `upstream_status`；写出本身失败时销毁连接，请求不挂死。
 * - BC-02：未知/拼错的模型名直接 404 `model_not_found`，一次上游请求都不发；两个端口都用协议自己的错误形状
 *   （OpenAI：`{error:{message,type,param,code}}`；`/v1/messages`：Anthropic `{type:"error",error:{type,message}}`）。
 * 其余错误在主端口仍走通用 catch（错误体格式统一归 R8-10 / BC-14）。
 */
import type { ServerResponse } from "node:http";
import { errorStatusOf } from "../http-status.ts";
import { redactText } from "../security/redact.ts";

const MODEL_NOT_FOUND = "model_not_found";

/** Codes a caller may see in the error body; anything else stays internal. */
const PUBLIC_CODES = new Set([MODEL_NOT_FOUND, "proxy_unavailable"]);

/** The 404 for a model no enabled provider explicitly serves (BC-02). The message is the one RL1-05 acceptance names. */
export function modelNotFoundError(model: string): Error {
  return Object.assign(new Error(`No enabled provider serves model "${model}"`), { status: 404, code: MODEL_NOT_FOUND });
}

export function isModelNotFound(error: unknown): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === MODEL_NOT_FOUND;
}

/** Answer a gateway error; never throws (a failed write destroys the socket so the client is not left hanging). */
export function writeGatewayError(res: ServerResponse, error: unknown, path = ""): void {
  const e = error as { message?: unknown; code?: unknown; outcome?: unknown } | null | undefined;
  try {
    if (res.headersSent) {
      res.end();
      return;
    }
    const { status, upstreamStatus } = errorStatusOf(error);
    const message = redactText(String(e?.message ?? error)); // an upstream 401 echoing a pool key never reaches the caller (BC-22)
    const code = typeof e?.code === "string" && PUBLIC_CODES.has(e.code) ? e.code : undefined;
    const outcome = e?.outcome ? { outcome: e.outcome } : {};
    const upstream = upstreamStatus !== undefined ? { upstream_status: upstreamStatus } : {};
    res.writeHead(status, { "content-type": "application/json", ...(e?.outcome ? { "x-crane-outcome": String(e.outcome) } : {}) });
    if (code === MODEL_NOT_FOUND && path.startsWith("/v1/messages")) {
      res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message } }));
      return;
    }
    const typed = code === MODEL_NOT_FOUND ? { type: "invalid_request_error", param: "model", code } : code ? { code } : {};
    res.end(JSON.stringify({ error: { message, ...typed, ...outcome, ...upstream } }));
  } catch {
    res.destroy();
  }
}
