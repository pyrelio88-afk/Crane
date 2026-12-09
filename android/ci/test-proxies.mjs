// CI 用：网页 Bot 代理验证用的两个本地 HTTP 正向代理（只处理 http:// 绝对 URI 的 GET），各自在页面里写上自己的标记。
//   A  :18081  无认证      → 页面含 PROXY-A-OK
//   B  :18082  Basic 认证  → 先回 407，带 crane-ci / synthetic-proxy-pass 才放行，页面含 PROXY-B-OK
//   直连 :18083 普通网页    → 页面含 DIRECT-OK（用来确认不走代理的进程确实直连）
// 每个服务器的 /__stats 直连返回它收到的代理请求数与 Host 列表，供模拟器里的测试核对。
import { createServer } from "node:http";

const USER = "crane-ci", PASS = "synthetic-proxy-pass";
function proxy(tag, port, auth) {
  const stats = { proxied: 0, rejected407: 0, hosts: [] };
  createServer((req, res) => {
    if (req.url === "/__stats") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify(stats)); }
    if (!/^http:\/\//.test(req.url ?? "")) { res.writeHead(400); return res.end("not a proxy request"); }
    if (auth) {
      const want = "Basic " + Buffer.from(`${USER}:${PASS}`).toString("base64");
      if (req.headers["proxy-authorization"] !== want) {
        stats.rejected407++;
        res.writeHead(407, { "proxy-authenticate": 'Basic realm="crane-ci"', "content-type": "text/plain" });
        return res.end("proxy auth required");
      }
    }
    stats.proxied++; stats.hosts.push(new URL(req.url).host);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(`<html><body><p>PROXY-${tag}-OK host=${new URL(req.url).host}</p></body></html>`);
  }).listen(port, "0.0.0.0", () => console.log(`proxy ${tag} on ${port}`));
}
proxy("A", 18081, false);
proxy("B", 18082, true);
createServer((req, res) => {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(`<html><body><p>DIRECT-OK path=${req.url}</p></body></html>`);
}).listen(18083, "0.0.0.0", () => console.log("direct on 18083"));
