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

/** Anthropic `error.type` for an HTTP status (`/v1/messages` answers in Anthropic's shape, LV-R07). */
function anthropicErrorType(status: number): string {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 413) return "request_too_large";
  if (status === 429) return "rate_limit_error";
  if (status === 529) return "overloaded_error";
  return status >= 500 ? "api_error" : "invalid_request_error";
}

/**
 * The status a gateway client sees. LV-R07: an upstream 401/403 (a pool key or sign-in the upstream refused) is not the
 * caller's credential problem — passing it through makes clients think their gateway token is bad. It answers 502 with the
 * original as `upstream_status`. The gateway's own token check answers 401 elsewhere and never comes through here.
 */
function gatewayStatus(error: unknown): { status: number; upstreamStatus?: unknown } {
  const narrowed = errorStatusOf(error);
  if ((narrowed.status === 401 || narrowed.status === 403) && (error as { code?: unknown } | null)?.code !== "credentials_locked") {
    return { status: 502, upstreamStatus: narrowed.upstreamStatus ?? narrowed.status };
  }
  return narrowed;
}

/** Answer a gateway error; never throws (a failed write destroys the socket so the client is not left hanging). */
export function writeGatewayError(res: ServerResponse, error: unknown, path = ""): void {
  const e = error as { message?: unknown; code?: unknown; outcome?: unknown } | null | undefined;
  try {
    if (res.headersSent) {
      res.end();
      return;
    }
    const { status, upstreamStatus } = gatewayStatus(error);
    const message = redactText(String(e?.message ?? error)); // an upstream 401 echoing a pool key never reaches the caller (BC-22)
    const code = typeof e?.code === "string" && PUBLIC_CODES.has(e.code) ? e.code : undefined;
    const outcome = e?.outcome ? { outcome: e.outcome } : {};
    const upstream = upstreamStatus !== undefined ? { upstream_status: upstreamStatus } : {};
    res.writeHead(status, { "content-type": "application/json", ...(e?.outcome ? { "x-crane-outcome": String(e.outcome) } : {}) });
    if (path.startsWith("/v1/messages")) {
      // LV-R07: the Anthropic endpoint answers every error in Anthropic's shape (not only model_not_found, BC-02).
      const type = code === MODEL_NOT_FOUND ? "not_found_error" : anthropicErrorType(status);
      res.end(JSON.stringify({ type: "error", error: { type, message, ...outcome, ...upstream } }));
      return;
    }
    const typed = code === MODEL_NOT_FOUND ? { type: "invalid_request_error", param: "model", code } : code ? { code } : {};
    res.end(JSON.stringify({ error: { message, ...typed, ...outcome, ...upstream } }));
  } catch {
    res.destroy();
  }
}
