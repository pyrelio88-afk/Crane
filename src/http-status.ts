/**
 * RB1 / BC-01：HTTP 状态码只在合法范围内写出。
 * 上游错误体里的厂商数字码（智谱 `1301`、OneAPI 类 `20015`）或插件 worker 回报的 status 不是 HTTP 状态码，
 * 直接交给 `writeHead` 会抛 `ERR_HTTP_INVALID_STATUS_CODE`：请求挂死、产生未处理的 rejection，一分钟内多了会触发崩溃守卫。
 * 规则：错误状态只认 400–599 的整数，其余一律 502，原值放在错误体的 `upstreamStatus` 字段里。
 * 系统化的 AppError 单点映射仍归 R8-05。
 */

/** An integer HTTP error status (400–599). */
export function isHttpErrorStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599;
}

/** An error status that `writeHead` accepts; anything else (vendor code, plugin status) becomes 502 and is kept as `upstreamStatus`. */
export function narrowErrorStatus(value: unknown): { status: number; upstreamStatus?: unknown } {
  if (isHttpErrorStatus(value)) return { status: value };
  return { status: 502, upstreamStatus: value };
}

/** The HTTP status to answer an error with: its own `status` when it is one, `fallback` when it has none, 502 when it is out of range. */
export function errorStatusOf(error: unknown, fallback = 500): { status: number; upstreamStatus?: unknown } {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  if (status === undefined || status === null) return { status: fallback };
  return narrowErrorStatus(status);
}

/**
 * The status and body a JSON reply is actually written with: any valid final status (200–599) as given;
 * anything else becomes 502 and the original value rides along as `upstreamStatus` (error paths narrow first with `errorStatusOf`).
 */
export function writableJsonReply(code: unknown, body: unknown): { status: number; body: unknown } {
  if (typeof code === "number" && Number.isInteger(code) && code >= 200 && code <= 599) return { status: code, body };
  const extra = { upstreamStatus: code };
  return { status: 502, body: body && typeof body === "object" && !Array.isArray(body) ? { ...body, ...extra } : { error: "upstream error", ...extra } };
}

/** A request body that is a JSON object: not `null`, an array, or a scalar (BC-13). */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
