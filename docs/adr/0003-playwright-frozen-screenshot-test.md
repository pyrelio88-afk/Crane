---
status: accepted
date: 2026-11-29
deciders: Builder（R1a）；R1a 复审 S2 后修订（改为复用 desktop/png.mjs）；R1e（R1-33）补“偶发差异的根因与修复”
---

# 0003 冻结资产截图测试用 Playwright（仅开发门禁）

## 背景与问题

spec §二要求冻结资产（毛绒头像 30/56/126 px 矩阵、14/20/28 px 品牌图标表，亮/暗）在重构前后像素不变。R0 的 harness 在仓库外（`/workspace/crane/tools/frozen/`，依赖 tools 目录里的 playwright 1.49.1、pngjs、pixelmatch）。R1-05 要把它变成仓库内可执行的 `npm run test:frozen`，截图 PNG 绝不进仓库。

## 决策驱动

- 与 R0 基线逐像素一致（同一 Chromium 构建）。
- 仓库只放“像素指纹”，PNG 写仓库外；需要差异像素数时才指向仓库外的基线 PNG。
- 不影响发布包与运行时。

## 考虑的方案

1. **playwright 1.49.1（devDependency）+ 复用仓库已有的 `desktop/png.mjs`**（最终选中，R1a 复审 S2 后）
   - 代码量：`run.mjs` 约 95 行、`capture.mjs` 约 150 行（移植）、`png.ts` 40 行（只有指纹与比对，无编解码）。
   - 概念数：采集 → 解码（规范实现）→ 指纹（尺寸 + 像素 SHA-256 + 每 32 行一段的像素哈希）→ 比对；可选逐像素。
   - 依赖数：1 个（playwright，含 playwright-core）；0 行新编解码代码。
   - 迁移成本：harness 与 `matrix.json` 原样移植；锁 1.49.1 使用与 R0 相同的 Chromium 131.0.6778.33（`chromium-1148`）。
   - `desktop/png.mjs` 是仓库里规范的零依赖 PNG 实现（已被 `scripts/objective-audit.mjs`、`scripts/make-icons.mjs`、`desktop/ico.mjs`、`desktop/electron/prepare-icons.mjs` 复用，`test/desktop-icons.test.ts` 覆盖）：校验 CRC 与截断，支持全部非隔行颜色类型与位深、五种行过滤器，满足截图需要，无需补齐，`desktop/png.mjs` 未改动。
2. **playwright + 自带最小 PNG 编解码（node:zlib，`png.ts` 115 行）**（R1a 初版，已被方案 1 取代）：与 `desktop/png.mjs` 重复实现解码、编码与 crc32，违反 Canonical Implementation；且不校验 CRC/截断。
3. **playwright + pngjs + pixelmatch（照搬 R0）**：多 2 个依赖；只为“差异像素数”这一可选功能。阈值 0 的 pixelmatch 等价于逐通道相等，自写 20 行即可。
4. **@playwright/test 测试运行器**：多一套测试框架与配置文件（test:core 用 node:test，test:ui 用 vitest），概念数 +1，无额外收益。

总复杂度：方案 1 最低（0 新编解码代码、1 个依赖）。初版漏比了方案 1，R1a 复审指出后改选。

## 决策

- `devDependencies`：`"playwright": "1.49.1"`（精确版本）。只用于开发门禁 `npm run test:frozen`；不 import 进 `src/`、`ui/src/`，不进 `ui/dist`，不在 Electron `files`/`extraResources` 与 `desktop/build.mjs` 的 `COPY` 中（这些都不含根 `node_modules`）。
- `scripts/frozen/baseline.<platform>-<arch>.json`：每张图的 `width`/`height`/`sha256`（对解码后的 RGBA，而不是 PNG 字节）/`bands`（16 位十六进制 × 每 32 行）+ Chromium 版本 + `matrix.json` 的 SHA-256。本机为 `baseline.linux-arm64.json`（20 张，49 KB）。
- 默认只比哈希：不一致时报告变化的行段；设置 `CRANE_FROZEN_BASELINE_DIR=<仓库外 PNG 目录>` 时再给出逐像素差异数，并在输出目录写 `diff-*.png`。
- 输出目录：`--out` > `$CRANE_SHOTS_DIR/frozen-<时间戳>` > `os.tmpdir()/crane-frozen-<时间戳>`；位于仓库内时拒绝运行（rc=2）。`.gitignore` 另加 `scripts/frozen/**/*.png`。
- 基线只能在已接受的提交上用 `--update-baseline` 生成；已有基线且有差异时还需 `--force`（冻结资产原则上不变）。另一台机器（不同字体/Chromium）需要自己的 `baseline.<platform>-<arch>.json`。
- Linux 缺库时：`sudo -n apt-get install -y libatk1.0-0 libatspi2.0-0 libxcomposite1 libxdamage1 fonts-noto-cjk`；浏览器：`npx playwright install chromium`。

### 后果

- 好处：任何 Builder / Verifier 一条命令即可证明冻结资产像素不变，约 50 s。
- 代价：需要本机 Chromium（≈ 850 MB 浏览器缓存，在 `~/.cache/ms-playwright`，不在仓库）。
- 替换并删除的旧实现：仓库外 `tools/frozen` 不在仓库内，保持不动（作为 R0 基线的来源）。
- 包体增量：发布包 0 KB；开发机 `node_modules` + 3 个包 ≈ 10 856 KB（playwright + playwright-core）。

## 验证

- 在 `1acf9a0` 上采集的 20 张图，用 R0 的 `tools/frozen/compare.mjs`（pixelmatch threshold 0）与 `/workspace/crane/shots/R0/frozen/` 比较：0 差。第二次采集与 JSON 基线比较：20/20 OK。
- `CraneBotAvatar.tsx:109` square 眼睛 `cx` 50→51：8 张图 DIFF（1396–4810 px），rc=1；已撤销（日志 `/workspace/crane/logs/R1a/demos/frozen-mutation.log`）。
- `test/frozen-png.test.ts`（test:core，4 例）覆盖比较逻辑本身，以及截图实际走的解码路径（8 位 RGBA 五种过滤器、不同压缩下指纹相同）。
- 改用 `desktop/png.mjs` 后重跑 `npm run test:frozen`：20/20 OK，`baseline.linux-arm64.json` 字节不变（指纹按解码后像素计算）。
- 页面运行时错误（`pageerror`）让采集失败，rc=2（R1a 复审 N6）；`--out` 先解析软链再按路径段判断是否在仓库内（N5）。

## 偶发差异的根因与修复（R1-33，R1e）

### 现象
同一代码上 `avatar-shapes` 偶发 DIFF，总在同一行段（2x 第 1760–1823 行，1x 第 864–927 行）；master 未改代码 3 次中 1 次出 2 张。机器有其他 Builder 并发跑门禁时更常见。

### 定位
- 差异像素（`CRANE_FROZEN_BASELINE_DIR=/workspace/crane/shots/R0/frozen`）：light 2x 2239 px，边界框 x 283–2107、y 1785–1814（CSS 约 892–907），恰好 12 簇＝flower 那一行的 12 个头像（4 种颜色 × 30/56/126 px），只有眼睛不同。12 个头像同用 seed `shape-flower`，所以同步眨眼。
- 减弱动效下引擎仍保留眨眼（`motionMode(reduced) = "blink"`）。按 `idleEngine.ts` 的种子序列算各行首次眨眼时刻：flower 0.8198 s，眨眼 0.22 s（右眼再晚 0.01 s）→ 截图时刻 t≈1.0 s 正处在睁眼途中，眼睑缩放对 t 极敏感；视口内其他行要么已眨完（sparkle 0.61 s）要么还没开始；视口外的头像被 IntersectionObserver 停住。截图里的 flower 本来就是“半睁眼”，基线也是。
- 引擎 t 由 rAF 时间戳差累计。Playwright 假时钟的 rAF 落在 `performance.now()` 的 16 ms 网格上（`getTimeToNextFrame = 16 - ticks % 16`）。旧写法 `clock.install({time: T0})` + `clock.pauseAt(T0+1000)` 在新文档里**重放日志**时，会把两次调用在 Node 侧 `Date.now()` 的差 δ（真实毫秒，含两次 addInitScript/evaluate 往返）加到 ticks 上（`playwright-core/lib/generated/clockSource.js` `_replayLogOnce`）。于是首帧在 ceil16(δ)，`runFor(1000)` 的末帧在 floor16(δ+1000)：δ mod 16 < 8 时比 ≥ 8 时少一帧（16 ms）。负载越高 δ 越大，越容易跨过 8。
- 第二条同源路径：注入的假时钟一开始处于“跟随真实时间”模式（`inject()` 末尾 `controller.resume()`），日志要等页面**第一次调用**时钟 API 才重放；负载下模块脚本晚于 100 ms 才首次调用时，真实时间计时器已把 ticks 推进约 100 ms。修复后的首轮循环在负载下实测到 ticks0 = 101（被下面第 1 条的断言拦下，rc=2），由此补上“文档创建时同步调用 `performance.now()`”。
- 证实：临时让 harness 打印推进前的 `performance.now()`，并在 install 与 pauseAt 之间人为等 10 ms：四个上下文 ticks0 = 14 / 17 / 12 / 14，恰好 mod 16 ≥ 8 的三个（light 1x、light 2x、dark 2x）DIFF，=17（mod 16 = 1）的 dark 1x OK。只调用 `pauseAt`（不 install）：四个上下文 ticks0 = 0，20/20 与现有 JSON 基线一致。
- 已排除：字体/图片解码（差异只在眼睑，身体位图与文字无差）、filter/模糊光栅不确定（眼睛不用 filter；同相位下逐像素 0 差）、`Math.random`/`Date.now`（引擎用种子 mulberry32；`Date.now` 由假时钟提供，只用于差值）。

### 修复（只改 harness：`scripts/frozen/capture.mjs`、新增 `scripts/frozen/stable.ts`）
1. 只调用 `page.clock.pauseAt(T0 + 1000)`（它会自行安装假时钟），日志里没有 install 条目，重放不再加 δ；紧接着 `ctx.addInitScript(() => { performance.now(); })`，在文档创建时（时钟脚本与日志脚本之后、任何任务之前）同步触发重放，真实时间计时器没有机会推进：推进前 `performance.now()` 恒为 0。推进前断言为 0、推进后断言为 1000，不符即工具失败（rc=2），防止 Playwright 升级后语义变化悄悄带回相位漂移。页面暂停在墙钟 T0+1000、`performance.now()`=0，推进 1000 ms 后截图，截图时墙钟为 T0+2000（旧写法 install→T0、pauseAt→T0+1000、runFor→+1000 也是 T0+2000，与旧基线相同；R1e 修复轮在 harness 内临时打印 `Date.now()-T0`，四个上下文均实测为 2000）。
2. 推进前新建一个 IntersectionObserver 并等它首次回调（Node 侧 `Promise.race` 加 10 s 上限，超时 rc=2；页面内 `setTimeout` 已被假时钟接管，不能用）。IO 回调是真实任务，不受假时钟控制；`runFor` 每触发一个计时器就让出一个真实宏任务，迟到的初始回调若落在推进途中，会让视口外的头像走一段时间（可能停在眨眼中）。同一文档的观察者在同一次更新里按创建顺序计算，新观察者的回调到了，引擎先创建、先 observe 的观察者也已送达。
3. 每张图连续两次截图字节一致才接受（`captureStable`，最多 5 次，不收敛 rc=2）。时钟已暂停，正常一次即通过；它兜住未完成的解码/光栅化这类“截图时页面仍在变”的问题，而不是挑一张凑数。
- **升级复核（必做）**：本修复依赖 playwright-core 1.49.1 `lib/generated/clockSource.js` 的两处内部行为——`_replayLogOnce`（未暂停时把相邻日志条目的 Node 侧 `Date.now()` 差加到 ticks；pauseAt 之后不再补真实时间）与 `inject()` 末尾的 `controller.resume()`（首次调用时钟 API 前跟随真实时间）——以及 Blink 中同一文档的 IntersectionObserver 回调按创建顺序在同一次更新里送达（第 2 条的前提）。升级 Playwright（及其捆绑的 Chromium）时必须复核这三点，并在负载下（如后台 `yes > /dev/null` 加并发 typecheck）重跑 ≥10 次 `npm run test:frozen`、全部 20/20。0/1000 断言与 IO 等待超时只把语义变化转成 rc=2，不替代复核。
- 没有加 `--disable-gpu`、改 DPR 或任何容差：headless Chromium 本来走软件光栅，换参数会改变抗锯齿、使基线失效；根因已确定性消除，像素 SHA-256 仍是唯一判据。
- 冻结资产（`ui/src/avatar/**`、`CraneBotAvatar.tsx`）与 `baseline.linux-arm64.json` 均未改动：新相位（δ≡0）落在旧基线所在的 “δ mod 16 < 8” 一支，所以无需重采。

### 验证
- 连续 10 次 `npm run test:frozen`（其中第 8–10 次同时后台 `yes > /dev/null` 与循环 `npm --prefix ui run typecheck`）：见 `/workspace/crane/logs/R1e/frozen/summary.txt`，每次 20/20 OK。
- 反例：`CraneBotAvatar.tsx` 眼睛 `cx` 临时 +1 → DIFF、rc=1，恢复后 20/20（`/workspace/crane/logs/R1e/frozen/mutation.log`）。
- `test/frozen-stable.test.ts`（5 例，含默认 max=5）覆盖 `captureStable`。
