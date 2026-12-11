// 向 CI Core 要一枚一次性配对码（2 分钟有效），只打印配对码本身。
import { readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { base, token } = JSON.parse(readFileSync(resolve(process.env.CRANE_CI_STATE ?? join(ROOT, "android", "build", "ci-core.json")), "utf8"));
const res = await fetch(`${base}/api/devices/pair`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: "{}" });
if (!res.ok) throw new Error(`devices/pair → ${res.status}`);
process.stdout.write((await res.json()).code);
