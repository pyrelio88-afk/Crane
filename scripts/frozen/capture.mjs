// 冻结资产截图采集（R0 tools/frozen/capture.mjs 移植，R1-05，ADR-0003）。
// 用 <repo>/ui/node_modules 中的 vite / @vitejs/plugin-react / @tailwindcss/vite 构建 scripts/frozen/app，
// 组件取自 <repo>/ui/src（按导出名定位，重构移动文件不影响），CSS 与 ui/src/main.tsx 的导入列表一致；
// 在回环端口上提供构建产物，用 Playwright Chromium 截图亮/暗 × DPR。
// 确定性：prefers-reduced-motion、Playwright 假时钟固定在同一时刻并只推进 1000 ms、指针不动、固定 DPR 与 Chromium 参数。
// R1-33：假时钟的 performance.now()（= rAF 时间戳）必须从 0 开始——只调用 pauseAt，不先 install（见 ADR-0003「偶发差异的根因」）；
// 推进前等 IntersectionObserver 首次回调送达；每张图连续两次截图一致才接受。
// 构建目录与截图都写在仓库外（调用方保证 outDir 不在仓库内）。
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { captureStable } from "./stable.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const SECTIONS = ["avatar-shapes", "avatar-colors", "avatar-expressions", "avatar-accessories", "avatar-small", "brand-icons"];
// 与 R0 harness 逐字相同的时刻字符串（V8 把其中的 CST 解析为 UTC-6），改动会让时钟偏移、使基线失效。
const T0 = new Date("Thu 2026-01-01 8:00 AM CST (UTC+08:00)");
// 页面暂停在墙钟 T0+1000、performance.now()=0，再推进 ADVANCE_MS 后截图：截图时墙钟 T0+2000、performance.now()=1000
// （与 R0 相同；R1e 修复轮在 harness 内临时打印 Date.now()-T0 实测为 2000）。
const ADVANCE_MS = 1000;
// 推进前等 IntersectionObserver 首次回调的上限（Node 侧真实时间）。
const IO_TIMEOUT_MS = 10_000;

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) { if (!/node_modules|__tests__|dist/.test(name)) walk(p, acc); }
    else if (/\.tsx?$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name)) acc.push(p);
  }
  return acc;
}

async function buildHarness(repo, buildDir) {
  const ui = path.join(repo, "ui"), uiSrc = path.join(ui, "src"), uiModules = path.join(ui, "node_modules");
  if (!existsSync(uiModules)) throw new Error(`缺少 ${uiModules}（在 ui/ 运行 npm install）`);
  const files = walk(uiSrc);
  const findExport = (name) => {
    const re = new RegExp(`export\\s+(function|const)\\s+${name}\\b`);
    const hits = files.filter((f) => re.test(readFileSync(f, "utf8")));
    if (hits.length !== 1) throw new Error(`应恰有一处 ${name} 定义，实际：${hits.join(", ") || "无"}`);
    return hits[0];
  };
  const avatarFile = findExport("CraneBotAvatar");
  const brandFile = findExport("VendorBrandIcon");
  const cssImports = [...readFileSync(path.join(uiSrc, "main.tsx"), "utf8").matchAll(/^import\s+["']([^"']+\.css)["'];?/gm)]
    .map((m) => m[1]).map((spec) => (spec.startsWith(".") ? path.resolve(uiSrc, spec) : path.join(uiModules, spec)));
  if (!cssImports.length) throw new Error("ui/src/main.tsx 中没有 CSS 导入");

  const virtualId = "virtual:crane-frozen";
  const virtualCode = [
    ...cssImports.map((p) => `import ${JSON.stringify(p)};`),
    `export { CraneBotAvatar } from ${JSON.stringify(avatarFile)};`,
    `export { VendorBrandIcon } from ${JSON.stringify(brandFile)};`,
  ].join("\n");
  const imp = (p) => import(pathToFileURL(p).href);
  const pkgMain = (dir) => { const pj = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")); const e = pj.exports?.["."]; const m = (typeof e === "string" ? e : e?.import?.default ?? e?.import ?? e?.default) ?? pj.module ?? pj.main; return path.join(dir, m); };
  const vite = await imp(pkgMain(path.join(uiModules, "vite")));
  const react = (await imp(pkgMain(path.join(uiModules, "@vitejs/plugin-react")))).default;
  const tailwind = (await imp(pkgMain(path.join(uiModules, "@tailwindcss/vite")))).default;

  await vite.build({
    configFile: false,
    root: path.join(HERE, "app"),
    logLevel: "warn",
    plugins: [
      { name: "crane-frozen-virtual", enforce: "pre", resolveId: (id) => (id === virtualId ? "\0" + virtualId : null), load: (id) => (id === "\0" + virtualId ? virtualCode : null) },
      // Tailwind v4 从 base 扫描源码；在内存里给入口 CSS 追加 @source 指向被测 ui/src，使组件用到的工具类存在。
      { name: "crane-frozen-tw-source", enforce: "pre", transform(code, id) {
          const file = path.resolve(id.split("?")[0]);
          const inUiSrc = process.platform === "win32" ? file.toLowerCase().startsWith(uiSrc.toLowerCase()) : file.startsWith(uiSrc);
          if (file.endsWith(".css") && inUiSrc && /@import\s+["']tailwindcss["']/.test(code)) {
            return { code: `${code}\n@source ${JSON.stringify(uiSrc.replace(/\\/g, "/"))};\n`, map: null };
          }
          return null;
        } },
      react(),
      tailwind(),
    ],
    resolve: { alias: [{ find: /^(react|react-dom)(\/.*)?$/, replacement: `${uiModules}/$1$2` }] },
    css: { postcss: { plugins: [] } },
    build: { outDir: buildDir, emptyOutDir: true, target: "esnext", minify: false, reportCompressedSize: false, chunkSizeWarningLimit: 100000 },
  });
  // 自检：组件用到的工具类必须在构建出的 CSS 里（Tailwind 源扫描或 CSS 导入配置错误时尽早失败）。
  const cssOut = readdirSync(path.join(buildDir, "assets")).filter((f) => f.endsWith(".css")).map((f) => readFileSync(path.join(buildDir, "assets", f), "utf8")).join("\n");
  for (const needle of [".inline-flex", ".rounded-\\[", "crane-avatar"]) {
    if (!cssOut.includes(needle)) throw new Error(`构建出的 CSS 缺少 ${needle}；Tailwind 源扫描或 CSS 导入有误`);
  }
  return { avatarFile: path.relative(repo, avatarFile), brandFile: path.relative(repo, brandFile), cssImports: cssImports.map((p) => path.relative(repo, p)) };
}

function serve(dir) {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".woff2": "font/woff2", ".woff": "font/woff", ".json": "application/json" };
  const server = createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    let p = path.join(dir, decodeURIComponent(u.pathname));
    if (!p.startsWith(dir) || !existsSync(p) || statSync(p).isDirectory()) p = path.join(dir, "index.html");
    res.writeHead(200, { "content-type": types[path.extname(p)] ?? "application/octet-stream", "cache-control": "no-store" });
    res.end(readFileSync(p));
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r(server)));
}

/** 采集全部截图到 outDir，返回 { files, browserVersion, build }。 */
export async function capture(repo, outDir, { dprs = [1, 2], log = () => {} } = {}) {
  const { chromium } = await import("playwright");
  const buildDir = path.join(tmpdir(), `crane-frozen-build-${process.pid}`);
  rmSync(buildDir, { recursive: true, force: true });
  const build = await buildHarness(repo, buildDir);
  const server = await serve(buildDir);
  const base = `http://127.0.0.1:${server.address().port}`;
  mkdirSync(outDir, { recursive: true });
  let browser;
  const files = [];
  try {
    try {
      browser = await chromium.launch({ args: ["--font-render-hinting=none", "--disable-lcd-text", "--force-color-profile=srgb"] });
    } catch (error) {
      throw new Error(`Chromium 启动失败（npx playwright install chromium；Linux 缺库时见 docs/adr/0003）：${String(error.message).split("\n")[0]}`);
    }
    for (const dpr of dprs) for (const theme of ["light", "dark"]) {
      const ctx = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: dpr, colorScheme: theme, reducedMotion: "reduce", locale: "zh-CN", timezoneId: "Asia/Shanghai" });
      await ctx.addInitScript((t) => { try { localStorage.setItem("crane_ui_theme", t); } catch { /* 无存储 */ } }, theme);
      const page = await ctx.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      // 只用 pauseAt（它会自行安装假时钟）。旧写法 install(T0) + pauseAt(T0+1000) 在新文档里重放时，会把两次调用之间
      // Node 侧的真实毫秒数 δ 加到假 performance.now() 上；rAF 落在 16 ms 网格，δ mod 16 ≥ 8 时 runFor(1000) 多跑一帧，
      // 恰在眨眼中途的 flower 头像眼睑就差一帧（2x 第 1760–1823 行 / 1x 第 864–927 行）。负载越高 δ 越大，越容易出现。
      // 注入的假时钟一开始处于“跟随真实时间”模式，日志（pauseAt）要等页面第一次调用时钟 API 才重放；负载下模块脚本
      // 晚于 100 ms 才首次调用时，真实时间计时器已把 ticks 推进约 100 ms（实测 101）。紧接着时钟脚本再加一个初始化脚本，
      // 在文档创建时同步调用 performance.now()，让重放立即发生、ticks 停在 0。
      await page.clock.pauseAt(new Date(T0.getTime() + ADVANCE_MS));
      await ctx.addInitScript(() => { performance.now(); });
      await page.goto(`${base}/?theme=${theme}`, { waitUntil: "load" });
      // 页面内轮询会被假时钟接管，所以在 Node 侧轮询。
      for (let i = 0; !(await page.evaluate(() => window.__harnessMounted === true)); i++) {
        if (i > 300) throw new Error(`harness 未挂载：${errors.join("; ")}`);
        await new Promise((r) => setTimeout(r, 100));
      }
      await page.waitForLoadState("networkidle");
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all([...document.images].map((i) => (i.complete ? i.decode().catch(() => {}) : new Promise((r) => { i.onload = i.onerror = r; }))));
        const hrefs = [...new Set([...document.querySelectorAll("image")].map((n) => n.getAttribute("href") || n.getAttribute("xlink:href")).filter(Boolean))];
        await Promise.all(hrefs.map((h) => new Promise((r) => { const im = new Image(); im.onload = im.onerror = () => im.decode().catch(() => {}).then(r); im.src = h; })));
      });
      // IntersectionObserver 的回调是真实任务，不受假时钟控制；引擎靠它把视口外的头像停下。runFor 每触发一个计时器都会让出
      // 一个真实宏任务，迟到的初始回调若落在推进途中，会让视口外头像走一段时间。这里新建一个观察者并等它首次回调：
      // 同一文档的观察者按创建顺序在同一次更新里计算，它到了，引擎（先创建、先 observe）的初始回调也已送达。
      // page.evaluate 本身不超时，所以在 Node 侧加上限（页面内 setTimeout 已被假时钟接管，不能用）；超时即工具失败 rc=2。
      let ioTimer;
      try {
        await Promise.race([
          page.evaluate(() => new Promise((resolve) => { const io = new IntersectionObserver(() => { io.disconnect(); resolve(undefined); }); io.observe(document.body); })),
          new Promise((_, reject) => { ioTimer = setTimeout(() => reject(new Error(`[${theme}@${dpr}x] 等待 IntersectionObserver 首次回调超过 ${IO_TIMEOUT_MS} ms：页面未渲染或 IO 送达语义变化（ADR-0003 升级复核项）`)), IO_TIMEOUT_MS); }),
        ]);
      } finally { clearTimeout(ioTimer); }
      const ticks0 = await page.evaluate(() => performance.now());
      if (ticks0 !== 0) throw new Error(`[${theme}@${dpr}x] 假时钟 performance.now() 起点应为 0，实际 ${ticks0}；rAF 相位会随之漂移（ADR-0003）`);
      await page.clock.runFor(ADVANCE_MS);
      const ticks1 = await page.evaluate(() => performance.now());
      if (ticks1 !== ADVANCE_MS) throw new Error(`[${theme}@${dpr}x] 推进后 performance.now() 应为 ${ADVANCE_MS}，实际 ${ticks1}`);
      await page.waitForLoadState("networkidle");
      // 页面运行时错误一律让测试失败（调用方归为工具失败 rc=2），不能只记日志：不可见路径上的错误也可能改变像素。
      if (errors.length) throw new Error(`[${theme}@${dpr}x] 页面错误：\n  ${errors.join("\n  ")}`);
      for (const id of SECTIONS) {
        const file = path.join(outDir, `${id}--${theme}--${dpr}x.png`);
        const { bytes, attempts } = await captureStable(() => page.locator(`#${id}`).screenshot({ animations: "disabled", caret: "hide" }));
        if (attempts > 2) log(`[${theme}@${dpr}x] ${id}：第 ${attempts} 次才得到连续两次一致的截图`);
        writeFileSync(file, bytes);
        files.push(file);
      }
      await ctx.close();
    }
    return { files, browserVersion: browser.version(), build };
  } finally {
    await browser?.close();
    server.close();
    rmSync(buildDir, { recursive: true, force: true });
  }
}
