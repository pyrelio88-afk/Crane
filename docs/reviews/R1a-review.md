# R1a 独立复审（R1-01 ~ R1-05，门禁与基线）

- 范围：`git diff r0-pass(1acf9a0)..r1a(ed97d10)`，28 个文件；`src/`、`ui/src/`、`desktop/`、`assets/` 零改动（`git diff --stat r0-pass..r1a -- src ui desktop assets` 为空）。
- 依据：SPEC §三、§五.7、§六 清单 A–J；TASKS R1-01~R1-05；MAP §3.2。
- 本审查分两段完成。前一位审查者已核实、本文直接采信：head 上 `npm run arch` rc=0；depcruise 恰好报 V1–V7，A1 不报；工具失败 rc=2；棘轮只降不升；新增 11 例测试有真实断言，未改既有测试；冻结基线只含哈希，仓库内输出 rc=2，无本平台基线 rc=2；新依赖均为精确版本 devDependencies。
- 本次补做：反例实测、发布包排除、lockfile、.gitignore、ADR 评估、png.ts 取舍、问题定级。只读：worktree 未改动（`git status --short` 为空），本文件也未提交。

## VERDICT：PASS-WITH-NITS

没有 blocker，硬规则无 VIOLATION。有 2 条 should-fix，按 §六 须在本轮修完，并交新 Reviewer 快速复审修复部分。

---

## 本次实测证据

反例都在 `/tmp` 下的独立仓库里做：`git archive r1a` 解包，`git init` 后 add 并 commit，node_modules 与 ui/node_modules 用软链。拷贝用完已删除。

| # | 改动 | 结果 |
| --- | --- | --- |
| 0 | 未改动 | `npm run arch` 等价命令 rc=0，输出“环 src 10、ui 0；knip 1/189/201；依赖方向违规 7（均已登记）”，约 69 s |
| 1 | `ui/src/styles/workspace.css` 末尾加 `.probe{color:#abcdef}` | **rc=1**，报 `✗ 裸色 CSS ui/src/styles/workspace.css: 1 > 0` |
| 2 | 新文件 `ui/src/lib/r1a-probe.ts`（402 行），已 `git add` | **rc=1**，报 `✗ max-lines ui/src/lib/r1a-probe.ts: 402 > 400（未登记文件上限）` 和 `✗ knip 未使用文件: 2 > 1` |
| 2′ | 同一文件，未 `git add` | `--only=static` 下 rc=0，见 nit N2 |
| 3 | `lib/time.ts` 加 `import "../components/CascadingMenu.tsx"`；`lib/ids.ts` 加 `import type { CraneBotAvatar } from "../components/CraneBotAvatar.tsx"` | **rc=1**，两条 `✗ 依赖方向 ui-lib-no-upward: …`，type-only 边也被抓到 |
| 4 | 把 `knip.json` 改坏（非法 JSON） | **rc=2**，报 `工具失败 — knip: 退出码 2（Error parsing …knip.json）`，`--production` 同样失败，并输出“检查未完成（退出码 2）” |
| 5 | node_modules 换成缺 `madge` 的影子目录 | **rc=2**，报 `工具失败 — madge: 未安装（…/node_modules/madge 不存在…）`。src 与 ui 各报一次，信息重复，可忽略 |

---

## 审查清单 A–J

### A. 硬规则

- **数据格式只增可选字段，旧数据可读：N/A / OK。** 未触及数据格式、`src/`、`ui/src/`。
- **无 UA 伪装、无请求头改写、无 Magpie：OK。** 新代码只有本地回环 HTTP 服务（`scripts/frozen/capture.mjs:82-92`，只监听 `127.0.0.1`）和 Playwright。没有改写请求头。
- **账号隔离、代理隔离、权限边界不变：OK。** 运行时代码零改动。
- **未提交密钥或账号数据：OK。** 在 diff 里 grep `sk-|api_key|password|token=|.crane` 无命中。`scripts/frozen/baseline.linux-arm64.json` 只有尺寸和哈希，没有 PNG（`.gitignore:36` 另加 `scripts/frozen/**/*.png`）。
- **内部 id、数据目录、环境变量、存储键未改名：OK。** 只新增了 `CRANE_SHOTS_DIR`、`CRANE_FROZEN_BASELINE_DIR`（`scripts/frozen/run.mjs:6-8`），都只在开发门禁里用。
- **无重型依赖，新依赖都有 ADR：OK。**
  - `dependency-cruiser 18.9.0` 见 ADR-0001。
  - `madge 8.0.0`、`knip 5.88.1` 见 ADR-0002。
  - `playwright 1.49.1` 见 ADR-0003。
  - 四个都是精确版本 devDependencies（`package.json:30-41`）。它们是开发工具，不进运行时，不属于“重型 UI 框架”。
- **冻结资产像素不变：OK。** `ui/src` 零改动。像素基线来自 Builder 的证据：与 R0 的 pixelmatch 0 差，变异后 8 张 DIFF，日志 `/workspace/crane/logs/R1a/demos/frozen-mutation.log`。本审查按只读约束没有启动浏览器重跑，交给 Verifier 第七项。

**发布包排除（任务 2）：OK。**

- electron-builder 配置在 `desktop/electron/package.json` 的 `build` 字段，根 `package.json` 里没有 `build` 字段。
  - `files` 只列 `desktop/electron` 下的运行文件和 `.generated/**`。
  - `extraResources` 只放 `src`、`ui/dist`、`roles`、`bin`、根 `package.json`、`LICENSE`、`THIRD_PARTY_NOTICES.md`。
- `desktop/build.mjs:17` 的 `COPY` 同样只有 `src, ui/dist, roles, bin, package.json, LICENSE, THIRD_PARTY_NOTICES.md, README.md`。
- 所以 `scripts/`（含 `scripts/frozen/**`、`scripts/arch/**`、`arch-baseline.json`）、`knip.json`、`.dependency-cruiser.cjs`、根 `node_modules`（新 devDependencies 都在这里）、`test/**` **都不进发布包**。
- `ui/dist` 由 `ui/` 的 vite 构建，不包含 `scripts/frozen/app`。
- 唯一进包的变更是根 `package.json` 本身（作为 `core/package.json`）。它多了 `arch`、`arch:update`、`test:frozen` 三个 script 名和 4 个 devDependency 名，只是元数据，不带代码，可以接受。

### B. 闭环：OK

- R0 的 `npx -y madge/knip` 调用和临时 knip 配置已删除，`scripts/arch-metrics.mjs` 中对应旧代码已移除，见 diff 504 删除行。
- 仓库外的 `tools/frozen` 保留，作为 R0 基线来源（ADR-0003“替换并删除”一节），不属于仓库内新旧并存。
- 例外：PNG 编解码出现了第二份实现，见 E / S2。

### C. Deletion Test：OK

- `scripts/arch/collect.mjs` 封装了基于 git 的逐文件静态采集和各正则口径。
- `scripts/arch/deep.mjs` 封装了三种外部工具的调用、失败归类和环的规范化。
- `scripts/arch/ratchet.mjs` 封装了比较和只降不升的语义，有单元级夹具测试。
- `scripts/frozen/capture.mjs` 封装了 vite 构建加 Playwright 确定性截图。`run.mjs` 是 CLI 和比对。
- 以上都不是纯转发层。

### D. 依赖方向：OK

- head 上依赖方向违规正好是登记过的 7 条（V1–V7），madge 环 src 10、ui 0，与基线一致（前审已核实，本次第 0 行复现）。
- 反例 3 证明新增的 lib→components 边，包括 `import type`，会让 rc=1。
- 本轮不改业务代码，所以没有新增边。

### E. 单一来源：VIOLATION（should-fix 级，不是硬规则）

- 本轮新增 `scripts/frozen/png.ts:15-76`，是第二套 PNG 解码、编码和 CRC32。仓库里已有规范的零依赖实现 `desktop/png.mjs`：`decodePNG` 在 :29，`encodePNG` 在 :124，`crc32` 在 :20。
- 它已被 `scripts/objective-audit.mjs:18`、`scripts/make-icons.mjs:13`、`desktop/ico.mjs:6`、`desktop/electron/prepare-icons.mjs:5`、`test/desktop-icons.test.ts:9` 复用。
- 新实现违反 §五.2 Canonical Implementation，ADR-0003 的方案比较也漏了这个选项。见 S2。
- 棘轮数据只有一个来源 `scripts/arch-baseline.json`：known-violations 没用 depcruise 自带的 `--ignore-known` 文件另存，这一点好。

### F. 测试：OK

- test:core 从 960 增加到 971（+11），既有测试未改动，新测试有真实断言（前审已核实）。
- 新逻辑都有覆盖：`test/arch-gate.test.ts` 8 例，`test/frozen-png.test.ts` 3 例。
- 缺口：`--allow-raise` 只测了“能调高”（`test/arch-gate.test.ts:95-113`），见 S1。

### G. 可访问性：N/A
没有 UI 变更。

### H. 视觉：N/A
没有 UI 变更，无截图结论。冻结资产矩阵的覆盖情况：

- 头像尺寸 30/56/126：`scripts/frozen/matrix.json` 的 `avatarSizes`，`app/main.tsx:26` 的 `SizeCells` 用于全部四个头像分区（形状 18×4 色、颜色 12×2、表情 6×4、配饰 17×3 + legacy 6）。
- 品牌图标 14/20/28：`brandSizes`，154 个品牌，带框和不带框各一套（`app/main.tsx:89-90`）。
- 亮暗：`capture.mjs:111-112` 用 `colorScheme` 加 `data-theme`。
- DPR 1x/2x。
- 基线共 5 分区 × 2 主题 × 2 DPR = 20 张，与 `baseline.linux-arm64.json` 一致，Chromium 131.0.6778.33。

**覆盖完整：OK。**

### I. 性能：N/A / OK

- 首屏包体变化 0 KB（`ui/src` 未改）。
- 开发机 `node_modules` 增加约 45.7 MB，189 个包。
- lint 时间从约 13 s 涨到约 40 s，ADR-0004 已说明。本机实测完整 `arch` 约 69 s，因为内存或缓存条件不同。

### J. 可维护性：OK，有 nit

- 新文件都没超过 400 行：`arch-metrics.mjs` 253 行，其余均不到 200 行。
- 没有 TODO 或调试残留。
- 有若干 nit，见下。

---

## 逐项复核任务点

### 3. package-lock.json：OK
- `git diff --numstat` 显示 2977 行新增、337 行删除，但删除行是 Myers diff 重排造成的。
- `git diff --patience` 是 **2640 / 0**。
- 按 `packages` 做语义比较：旧 113 项，新 302 项，**删除 0，新增 189，既有包版本变化 0**。既有条目只有根条目的 `devDependencies` 字段变了。
- 新增 189 项全部是 `dev: true`。
- `fsevents`（playwright 的可选依赖）带 install script，仅 macOS。
- 许可证：MIT、ISC、BSD、Apache、0BSD、BlueOak、MPL-2.0，没有 copyleft 传染风险，而且都不进发布包。

### 4. .gitignore：OK
- `git ls-files | grep node_modules` 为 0。
- `git ls-files -ci --exclude-standard` 为空，没有已跟踪文件被新规则忽略。
- `node_modules/` 改为 `node_modules` 后，软链也会被忽略，属于预期。
- `scripts/frozen/**/*.png` 只匹配 `scripts/frozen/` 下的路径。用 `git check-ignore` 验证：`assets/x.png`、`ui/public/avatars/x.png` 不被忽略。
- 已跟踪的 46 个 png（`assets/brand-icons` 16、`ui/public` 5、`ui/public/avatars` 24、android 1）不受影响。

### 5. ADR-0001..0004：OK，有一处不足
- 每篇都列出至少 2–3 个方案，各写代码量、概念数、依赖数、迁移成本，有总复杂度结论，也有“替换并删除”和包体增量。
- ADR-0001：选 depcruise 而不是 boundaries 的理由成立。ui 没接入 root eslint；`circular + via` 能表达“只限五组之间的环”；`tsPreCompilationDeps` 能覆盖 V4–V7 的 `import type`。
- ADR-0002：锁 R0 同版本，基线可复现，理由成立。
- ADR-0004：并入 lint 以保持六项门禁不变，合理。代价是 lint 失败时要看日志末尾，已写明。
- **不足**：ADR-0003 方案 1 写“自带最小 PNG 编解码”，方案 2 写 pngjs，但**没有比较仓库里已有的 `desktop/png.mjs`**。这个选项总复杂度最低：0 新依赖，0 新编解码代码，只要约 40 行指纹和比对代码。见 S2。

### 6. png.ts 与 pngjs 的取舍
- pngjs 多一个依赖，但不进发布包；手写 115 行，概念数相同。
- 两者中我会接受手写，ADR-0003 的论证（pixelmatch 阈值 0 等于逐通道相等）本身没错。
- 但正确答案是第三种：**复用 `desktop/png.mjs`**。它是仓库里规范的零依赖 PNG 实现，已被两个 scripts 复用，有 `test/desktop-icons.test.ts` 覆盖，还更严格：校验 CRC 和截断，支持全部颜色类型和位深。`png.ts` 不校验 CRC 和截断（`png.ts:19-31`）。
- 指纹是对解码后的 RGBA 计算的，8 位 RGBA 解码结果相同，所以换用后基线 JSON 不变。
- 定为 should-fix S2。

---

## 问题清单

### blocker
无。

### should-fix（本轮修完，交新 Reviewer 快速复审）

**S1** `scripts/arch-metrics.mjs:27,64-71`：`--allow-raise` 没有任何机器约束。“提交信息必须说明理由”只靠人遵守，调高后基线 JSON 里也不留痕迹。手改 `scripts/arch-baseline.json` 同样不会被发现。

建议修法：
- `--allow-raise` 必须同时给 `--reason="<文字>"`，否则 rc=2。
- 把 `{date, reason, items[]}` 追加到基线的 `raised` 数组（`ratchet.mjs:9-21` 的 `baselineFrom` 保留旧的 `raised`），让调高在 diff 里一眼可见。
- 在 `test/arch-gate.test.ts:95-113` 补两例：没给 reason 时拒绝；调高后 `raised` 里有记录。
- 在 Verifier 清单写明：对 `git diff r(N-1)-pass..head -- scripts/arch-baseline.json` 中任何数值上升或 `raised` 新增，都要求有 ADR 或说明。

**S2** `scripts/frozen/png.ts:4-76`：与 `desktop/png.mjs:20-160` 重复实现 PNG 解码、编码和 crc32，违反 §五.2 和清单 E。

建议修法：
- 删除 `png.ts` 里的 `decodePng`、`encodePng`、`chunk`、`crc32`，改为 `import { decodePNG, encodePNG } from "../../desktop/png.mjs"`。
- 只保留 `fingerprint`、`pixelDiff`、`compareFingerprint`，约 40 行，可改名为 `scripts/frozen/fingerprint.ts`。
- `run.mjs:18` 的 import 跟着改。
- `test/frozen-png.test.ts` 里编解码往返和 5 种过滤器的用例删掉或改为测指纹，`test/desktop-icons.test.ts` 已覆盖编解码。注意测试只能改写，不能减少测试数，可以把编解码用例换成指纹或比对的边界用例。
- ADR-0003 方案表补上“复用 desktop/png.mjs”并改为选中。
- 修完重跑 `npm run test:frozen`，确认 20/20 OK、基线 JSON 不变。

### nit（可进任务池）

- **N1** `scripts/arch/ratchet.mjs:72-78`（前审写成 260-266，行号有误）：knip 只比三个计数，删一个死导出再加一个新的会被放行。环和依赖违规用的是集合比较，口径不一致。
  - 建议：基线记录 `fileList` 或导出清单（`deep.mjs:66` 已有 `fileList`），像环一样用 `setDiff`。
- **N2** `scripts/arch/collect.mjs:13`：静态指标只统计 `git ls-files`，未 add 的新文件不计入。实测：402 行的未跟踪文件在 `--only=static` 下 rc=0。而 knip、madge、depcruise 扫的是文件系统，两边口径不一致。门禁在提交后的 head 上跑，所以风险低。
  - 建议：加 `git ls-files --others --exclude-standard`，或在 `--check` 时有未跟踪的源码文件就给出警告。
- **N3** `scripts/arch-metrics.mjs:32-33,75`：`--check --only=…` 部分检查成功时 rc=0。输出虽然注明“不能作为门禁结果”，但退出码分不出来。
  - 建议：`--only` 与 `--check` 同用时，成功也返回一个非 0 的独立码（如 3），或者直接禁止同用。
- **N4** `.dependency-cruiser.cjs:64`：A1 放行范围比规格宽。`pathNot` 作用在 `to` 上，所以 `stream/` 下**任何**文件都能 import `components/Icons.tsx`，而 TASKS R1-02 只放行 `stream/StreamingMessage.tsx → components/Icons.tsx` 这一条边。
  - 建议拆成两条规则：(a) `from: stream/`，`pathNot` 排除 `StreamingMessage.tsx`，`to: components/`；(b) `from: stream/StreamingMessage.tsx`，`to: components/`，`pathNot` 排除 `Icons.tsx`。R1 把 Icons 移进 `components/ui/` 后两条一起删除。
- **N5** `scripts/frozen/run.mjs:32-33`：`rel.startsWith("..")` 会把仓库内名为 `..foo` 的目录误判为仓库外，也没有解析软链（`--out` 经软链指回仓库内时不会被拒绝）。
  - 建议：先 `realpathSync` 父目录，再判断 `rel === ".." || rel.startsWith(".." + path.sep)`。
- **N6** `scripts/frozen/capture.mjs:134`（前审写成 :224，是多文件 `cat -n` 的累计行号）：页面 `pageerror` 只记日志，不让测试失败。不可见路径上的运行时错误会被静默放过。
  - 建议：有 `pageerror` 就抛错，归为 rc=2。
- **N7** `scripts/frozen/png.ts` 共 115 行，本身可读、范围合适。它的问题在于重复实现，已并入 S2，这里不单独计。
- **N8** `docs/architecture/PROGRESS.md:83` 与事实不符：
  - 写的是“根 `node_modules` 是指向主仓库的软链，新包装进了 `/workspace/crane/repo/node_modules`”。
  - 实际上 r1a 的根 `node_modules` 是真实目录（230 项，含 madge、knip、dependency-cruiser、playwright），`/workspace/crane/repo/node_modules` 只有 84 项，而且没有 madge。
  - 同一节说 ui/node_modules 是软链，这一点属实。
  - 建议改正这一条，不影响门禁。
- **N9** `scripts/arch/deep.mjs:35,103-104`：madge 未安装时 src 和 ui 各报一条同样的失败。可以去重。

---

## 截图结论
N/A：本轮没有 UI 变更。冻结资产像素由 `npm run test:frozen` 覆盖（Builder 记录 20/20 OK），Verifier 合并前须作为第七项重跑。

## 发布包需要排除的文件
当前配置已经全部排除，无需改动：

- `scripts/frozen/**`（含 `baseline.*.json`、`matrix.json`、`app/`）
- `scripts/arch/**`、`scripts/arch-baseline.json`、`scripts/arch-metrics.mjs`
- `knip.json`、`.dependency-cruiser.cjs`
- `test/arch-gate.test.ts`、`test/frozen-png.test.ts`
- 根 `node_modules`（dependency-cruiser、knip、madge、playwright 及其 185 个传递依赖）
- `$CRANE_SHOTS_DIR` 或 `os.tmpdir()` 下的截图和 diff PNG

依据：`desktop/electron/package.json` 的 `build.files` 和 `build.extraResources`，以及 `desktop/build.mjs:17` 的 `COPY`，都不含上述路径。根 `package.json` 会作为 `core/package.json` 进包，但只多了 script 名和 devDependency 名，不带代码。

---

## 修复复审（R1a-fix）

- 复审者：新 Reviewer（全新上下文），2026-11-29。只读，未改 worktree 代码，本节未提交。
- 范围：`ed97d10..c03fe8f`。非合并提交有 5188bca、9892faf、2af3675、04b0af1、c03fe8f；合并提交 01a0136 用 `--remerge-diff` 查看。门禁日志在 `/workspace/crane/logs/R1a-fix/`。

### VERDICT：PASS-WITH-NITS

S1、S2 已修好，N1、N3–N6、N8、N9 已修，N2 保留并在 ADR 里写明理由，N7 并入 S2。没有新的 blocker 或 should-fix。

### 反例实测

在 `/tmp` 拷贝里做：`git archive c03fe8f` 后 `git init`，node_modules 用软链。用完已删除。

| 改动 | 结果 |
| --- | --- |
| `--update-baseline --allow-raise`（不带 reason） | rc=2，提示必须给 `--reason` |
| `--reason="  "`（只有空白） | rc=2；`cmp` 确认基线字节不变 |
| `--check --only=static`（未改动） | rc=3，输出“部分检查，不是门禁结果” |
| `workspace.css` 加裸色后跑 `--check --only=static` | rc=1，`✗ 裸色 CSS …: 1 > 0`。违规优先于 rc=3，语义正确 |

### 清单 A–J

**A. 硬规则：OK**
- 5 个 r1a 提交用 `git show --name-only -- src ui/src desktop assets` 查过，都是 0 个文件。
- `desktop/png.mjs` 只被复用，没有改动。
- 合并带进来的 `src/`、`ui/src` 改动全部来自 integration（R1b），不属于 r1a。
- 没有密钥，没有 PNG 入库。

**B. 闭环：OK**
- `png.ts` 删掉了自写的解码、编码和 crc32，115 行减到 40 行，只留 `fingerprint`、`pixelDiff`、`compareFingerprint`。
- `run.mjs` 改从 `../../desktop/png.mjs` 导入 `decodePNG`、`encodePNG`。旧实现没有残留。

**C. Deletion Test：OK。** `png.ts` 剩下的是真实的指纹和比对逻辑，不是转发层。

**D. 依赖方向：OK（N4）**
- A1 拆成两条同名规则：
  - 规则一：`stream/` 下除 `StreamingMessage.tsx` 以外的文件 ↛ `components/`。
  - 规则二：`StreamingMessage.tsx` ↛ `components/`，只放行 `Icons.tsx`。
- 夹具新增两个断言，都被拒：`S.tsx → Icons.tsx`、`StreamingMessage.tsx → Other.tsx`。
- 真实代码 `arch.log` 显示“依赖方向违规 7（均已登记）”。基线 knownViolations 正好是 V1–V7，两次提交间没有变化。
- `ui/src/stream/` 里只有 `StreamingMessage.tsx:4` import Icons。

**E. 单一来源：OK（S2）**
- PNG 编解码只剩一份 `desktop/png.mjs`。
- 冻结基线 JSON 没变：`git diff ed97d10 c03fe8f -- scripts/frozen/` 里不含 `baseline.*.json`。
- `test-frozen.log` 显示 20 张比对，0 张不一致，rc=0。

**F. 测试：OK**
- 测试数只增不减：
  - `arch-gate` 从 8 例增到 11 例。
  - `frozen-png` 从 3 例增到 4 例。
- 删掉的编解码用例换成了指纹不变性（五种过滤器、三种压缩级别、encodePNG 往返）、比对边界、损坏输入（CRC、截断、位深）和软链 `--out` 被拒（rc=2）。断言都是真实的。
- S1 的两例测试都是实打实的：
  - 无理由的三种写法（不给、空串、空白）都 rc=2，且基线字节不变。
  - 有理由时 `raised[0]` 的 date、reason、items 精确断言；之后下调时记录保留，`--check` 会列出它。
- N1 测试构造了“总数不变、换了一项”的情况：rc=1，报出 `#three`，而且没有报“总数 >”。
- 门禁结果：test:core 977（973 pass / 4 skipped / 0 fail），test:ui 562（561 / 1 skipped），lint、typecheck、ui-typecheck、build:ui 全部 rc=0。
- 977 与预期一致：960 + 11（r1a 初版）+ 2（R1b）+ 4（本次修复）。

**G、H. 可访问性 / 视觉：N/A。** 没有 UI 变更，冻结像素 20/20 OK。

**I. 性能：N/A。**

**J. 可维护性：OK，有 nit，见下。**

### 逐项结论

- **S1：OK。**
  - `--allow-raise` 缺 reason 或 reason 为空白时 rc=2，在测量之前就退出，基线不写。
  - 调高会往 `raised[]` 追加一条 `{date, reason, items}`。`baselineFrom` 保留旧的 `raised`。`--check` 打印 raised 条数和最近一条。
  - ADR-0004 和 PROGRESS 加了 Verifier 第八步：检查基线 diff 里有没有上调。
- **S2：OK。** 见 E、F。
- **N1：OK。**
  - 基线写入 `fileList`、`exportList`（`文件#名`）、`typeList`，用 `setDiff` 做集合比较。
  - 旧格式没有名单时退回只比总数。
  - 名单长度和计数一致：0/0、187/187、201/201。
- **N3：OK。**
  - `--check --only` 通过时 rc=3；有违规时仍是 rc=1，实测确认。
  - `npm run arch` 就是 `node scripts/arch-metrics.mjs --check`，不带 `--only`，不受影响。`arch.log` 显示 rc=0。
  - 既有用例相应从断言 0 改为断言 3。
- **N4：OK。** 见 D。
- **N5：OK。**
  - 先对最近一个已存在的祖先目录做 realpath，再按路径段判断：`split(sep)[0] !== ".."`，同时处理 `rel === ""`。
  - 有测试覆盖软链指回仓库的情况。
- **N6：OK。** 有 `pageerror` 时 throw，`run.mjs` 归为 rc=2，文件头注释也已同步。
- **N8：OK。** PROGRESS 已改正：根 node_modules 是真实目录，ui/node_modules 是软链。
- **N9：OK。** `load()` 对同一条消息去重，只报一次。
- **N2：** 按原审 nit 处理，不修。ADR-0004 写明了理由（门禁在提交后的 head 上跑），可以接受。

### 基线下调 04b0af1：OK，只降不升

对 ed97d10、9892faf、01a0136、c03fe8f 四版 `arch-baseline.json` 逐键比较：

- **9892faf：** 只新增 knip 三份名单和 `raised: []`，所有数值都没变。
- **01a0136：** 基线 JSON 没有变化。
- **04b0af1：**
  - knip files 1→0、exports 189→187（名单删了 `hebaoMark.ts` 和 2 个 magpie 导出，没有新增）。
  - `server.ts` 3256→3233，`QuotaConsoleModal.tsx` 2115→2109。
  - 删掉 `hebaoMark.ts` 的 maxLines 和 rawHex 条目。
  - 没有任何上调；`raised` 仍为空，knownViolations 和 cycles 不变。

### 合并 01a0136：OK，没有丢 R1b 内容

- 唯一的冲突在 `PROGRESS.md`。解决方式是两段都保留：先 R1a 门禁与修复记录，再 R1b 一节，冲突标记已清除。
- 逐行核对：R1b 对 docs 新增的每一行（`R1b-review.md` 109 行、`R1b-vqa.md` 27 行、PROGRESS 31 行，以及 DEVIATIONS、MAP、PENDING、TASKS 和三篇功能文档）在合并结果里都能找到，缺失 0 行。

### nit（不阻塞，可进任务池）

- **F-N1：** `scripts/frozen/png.ts` 里已经没有 PNG 编解码，文件名有误导。原审建议改名为 `fingerprint.ts`，这次没有改。
- **F-N2：** `--allow-raise` 只约束了脚本这条路径。直接手改 `arch-baseline.json` 上调数值仍然不会被机器发现，只能靠 Verifier 第八步人工查 diff。目前可以接受。如需加强，可以在 `--check` 时与 `git show <上一轮 pass>:scripts/arch-baseline.json` 比较，发现未登记的上调就 rc=1。
- **F-N3：** `.dependency-cruiser.cjs` 里两条规则同名 `ui-stream-no-components`，输出可读性没问题。R1 把 Icons 移进 `components/ui/` 时，按注释合回一条即可。
