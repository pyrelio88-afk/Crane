// 产品版本与 User-Agent 的单一来源（R8-13，D-33，ADR-0008）。L0：只依赖 node:*。
// 版本号只从仓库根 package.json 读（桌面打包 desktop/build.mjs 会把 package.json 与 src/ 一起复制），不在源码里写死。
// User-Agent 只声明 Crane 的真实身份 "Crane/<版本>"：不模仿浏览器或任何第三方客户端（硬规则 3，PENDING P-07）。
import { readFileSync } from "node:fs";

function readPackageVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
  if (typeof pkg.version !== "string" || !pkg.version) throw new Error("package.json has no version");
  return pkg.version;
}

/** package.json 的 version，例如 "0.11.0"。 */
export const CRANE_VERSION = readPackageVersion();

/** Crane 自己发出的 HTTP 请求所带的 User-Agent：固定为 `Crane/<package.json 版本>`。 */
export const CRANE_USER_AGENT = `Crane/${CRANE_VERSION}`;
