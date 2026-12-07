# R1d 独立复审（Reviewer）

- 范围：`git diff r1a-pass..bc5f3ab`（`b82482d..bc5f3ab`，6 个提交 a1340f1 / 3e8071a / e0a698d / abb6b88 / 04cd5cc / bc5f3ab，35 个文件，+1485/−3763）；任务 R1-12、R1-13；DUPLICATES D-12、D-16；PENDING P-08；PROGRESS「R1d 死路径清理」；规格 SPEC §二、§三、§五.7、§六。
- 方式：只读。没有改代码，没有提交，没有 `npm ci/install`。只跑了 1 个单文件测试：`ui/ vitest run src/__tests__/r1d-avatar-spec.test.ts` → 8/8 通过。另用 node 独立重算了 `fnv1a` 期望值。没有读取私密凭证目录或 `~/.crane`。
- 门禁：`/workspace/crane/logs/R1d-final/summary.txt`（日志写于 00:16–00:34 UTC，晚于最后一个提交 23:29 UTC），六项 rc=0；test:core 977（973/0/4），test:ui 76 个文件 575（574 通过 + 1 跳过）。`lint.log`：`arch: OK … knip 0/144/192；依赖方向违规 6（均已登记）`，`raised 0 条`。
- 截图：`/workspace/crane/shots/R1d/DIFF.md`（26 张，基线 `logs/R1d/screens/base/`）。

## VERDICT：PASS-WITH-NITS

没有硬规则违规，没有 blocker。有 3 条 should-fix：S1 METRICS 重复条目指标失真；S2 r177 弧形眼的边距与文档不符；S3「无法等价的 Canvas 断言」清单不完整。三条都只改文档或测试，不改生产代码。按 §六，须在本轮由修复 Builder 修完，再交新 Reviewer 快速复审。

---

## 硬规则逐条（§三 / 清单 A）

| 规则 | 结论 | 证据 |
|---|---|---|
| 数据格式只增可选字段，旧数据可读 | OK | `crane:/hebao:/botark:` 三种前缀仍然认：`ui/src/lib/bot-appearance.ts:102` `AVATAR_SPEC_PREFIX = /^(crane\|hebao\|botark):/`，`:103-107` `splitBotAvatarSpec`。`SHAPE_ALIASES`（`:46-83`）逐字保留，所以旧形状 id（`programmer`、`teardrop`、`pill`…）也能解析。新测试 `ui/src/__tests__/r1d-avatar-spec.test.ts:10-19` 三种前缀各测一遍；`r17-bot-face.test.tsx:43-45` 原有断言不变。服务端 `src/` 没有改动。 |
| 无 UA 伪装 / 请求头改写 / Magpie | OK | diff 不涉及 `src/`、`desktop/`，也不涉及网络代码。 |
| 账号隔离、代理隔离、权限边界不变 | OK | 没有触及。 |
| 无密钥或账号数据入库 | OK | 截图、日志、合成 home 都在仓库外（`/workspace/crane/shots`、`/workspace/crane/logs`、`/tmp/...`）。 |
| 内部 id、数据目录、环境变量、存储键未改名 | OK | 存储格式 `crane:<shape>:<color>`（`encodeBotAvatarSpec` 未改）和 data-* 属性都没变。 |
| 无重型/新依赖 | OK | `package.json`、`ui/package.json` 未改。 |
| 冻结资产像素不变 | OK（附条件：test:frozen 偶发不稳，见 H） | ① `git diff r1a-pass..bc5f3ab -- ui/src/avatar` 为空。② `CraneBotAvatar.tsx` 只改了 `:4` 一行：`./botFaceMark.ts` → `../lib/bot-appearance.ts`。③ 移动后的实现我做了逐字节比较，见 E1。④ 品牌图标、`brand-resolver.ts`、`BrandIcons.tsx` 未改。⑤ `test:frozen` 在本分支跑了 3 次，1 次 20/20 零差，2 次各 1 张 `avatar-shapes` 同一行段有差；同一 harness 在未改动的 r1a-pass 上也复现了同一行段（`logs/R1d/master-frozen-*.log`），已记入 R1-33。合并前 Verifier 必须自己重跑 `test:frozen`。 |

## 清单 A–J

### A 硬规则
OK（见上表）。

### B 闭环（只建不迁）
OK。
- 三个文件已删除：`components/BotMotionAvatar.tsx`（974 行）、`botMark3d.ts`（499 行）、`botFaceMark.ts`（1589 行）。全仓 `git grep -E "BotMotionAvatar|botMark3d|botFaceMark|MarkPose|renderBotFace"` 在 `bc5f3ab` 上，代码里只剩迁移说明注释：`features/bot-appearance/*.ts(x):1`，以及 `__tests__/*` 里 9 处 `R1-13:` 注释。没有 import，没有动态 `import()`，`desktop/` 也没有引用。`r9-polish.test.tsx:69` 的动态 import 已改指 `features/bot-appearance/BotAppearanceModal.tsx`。
- 原调用方已全部迁移：`BotRosterSidebar.tsx:12-13`、`BotStage.tsx:12`、`CraneBotAvatar.tsx:4`、`scripts/objective-audit.mjs:172-176`（改读 lib + features）、`test/arch-gate.test.ts:258-266`、`m22-decluttering.test.tsx:15-17`、`test-setup.ts:30-31`（注释更新；canvas stub 仍有用户：`avatar-image.ts:17` 的上传裁剪）。
- 前缀解析只剩一处。全仓 `git grep "hebao:|botark:"` 只命中：`lib/bot-appearance.ts:102`（唯一解析器）、`BrandIcons.tsx:86` 和 `src/bots.ts:145` 的注释、`scripts/frozen/matrix.json` 夹具数据、测试。`avatar-theme.ts:23` 的 `split(":")` 解析的是 `crane-seal:`，不是这三种前缀。原来的第二个解析器（`botFaceMark.ts:587-592`）已并进 `resolveBotFaceShape` → `splitBotAvatarSpec`（`bot-appearance.ts:111`）。
- nit N1：仍有文档引用已删除的文件：`NEXT_AGENT_PROMPT.md:120,124`（“关键文件”列表）、`:314`；`docs/architecture/MAP.md:180` 的 V1 行没有标记已清零；`DUPLICATES.md` D-13（`botFaceMark.ts:616`、`BotMotionAvatar.tsx:251,256`）和 D-14（`BotMotionAvatar.tsx:521,531`）的 file:line 已失效。`CHANGELOG.md:55` 和 `DEVIATIONS.md` 属于历史快照，可以不动。

### C Deletion Test（新抽象）
OK。
- `features/bot-appearance/AvatarColorPicker.tsx`（81 行）承载两行调色板加自定义色块的渲染与选中逻辑。拆出来是为了让 `BotAppearanceModal.tsx` 不超过 400 行（380 行）。它是一块真实的 DOM，不是纯转发。我用 `diff -w` 比较了旧 `BotAppearanceModal` 函数体与新文件：除这块配色区以外完全一致。配色区里 `selected`/`aria-pressed` 的条件被提成 `paletteActive={!uploadedDataUrl && !useCustom}` 和 `customActive={!uploadedDataUrl && useCustom}`（`BotAppearanceModal.tsx:258-260`），与原条件等价。
- `avatar-image.ts`：两个纯函数。nit N2：文件头 `:1` 写着“原样迁出”，但 `eyeColorIsDark` 有改写：原来是 `parseInt((normalizeBotHex(hex) ?? "#000000").slice(1), 16)`，现在是 `:40` `Number.parseInt(normalizeBotHex(hex)?.slice(1) ?? "0", 16)`。行为等价（null → 0），应该是为了避开裸色 lint。建议把注释改成“等价迁出（去掉裸色字面量）”。
- `splitBotAvatarSpec` 是模块私有（abb6b88），封装三种前缀的识别，是合并后唯一的解析点，不是浅层转发。
- `__tests__/avatar-svg-geometry.ts`：测试辅助（路径采样、栅格统计、引擎步进）。它的 `A` 命令按 rx=ry 处理（`:45-46` 读 r 后丢掉 ry 和 rot）。当前 `AVATAR_GEOMETRY` 里只有 sparkle 用 `A`，而且是圆角，所以成立。nit N3：在 `:45` 加一行断言 `rx===ry`，或者在注释里写明这个假设。

### D 依赖方向
OK。
- `lib/bot-appearance.ts` 不再 import 任何组件（原 `:1` → `components/botFaceMark.ts`），V1 已消失。`features/bot-appearance/*` 只依赖 `components/`（Icons、CraneDialog、InlineFeedback、CraneBotAvatar）和 `lib/`，方向符合 §五.4（ui 原语 ← features ← modes）。`modes/bot/*` → `features/` 也合规。
- `scripts/arch-baseline.json`：`knownViolations` 删除 V1（7 → 6）；`maxLines` 删除三个已删文件，`BotRosterSidebar` 1845 → 1838，`tokens.css` 2688 → 2687；`rawHex.ts` 删除两项；knip 187/201 → 144/192。整个 diff 只有下降或删除，`raised: []`（`:508`），`lint.log` 也显示 `raised 0 条`。
- `test/arch-gate.test.ts:261-266` 的期望去掉 V1，用例数不变。断言写的是“恰好等于 V2–V7”，这样以后 V1 复现会被抓到，没有削弱。
- madge 环：`lint.log` `环 src 10、ui 0`，与 R0 相同。
- 说明：knip 含测试口径 `exportList` 里少了 `idleEngine#spring/stepSpring/sharedScheduler`、`plushMaterial#PLUSH_MID/plushRes`。原因是新测试开始使用这些既有导出，不是冻结文件改了（`ui/src/avatar` 零 diff）。

### E 单一来源
OK，附 1 条 nit。
- **E1 冻结计算逐字节等价（已核实）**：从 `git show r1a-pass:ui/src/components/botFaceMark.ts` 和 `bc5f3ab:ui/src/lib/bot-appearance.ts` 各抽出 `BOT_FACE_SHAPES` 数组、`BOT_FACE_LABELS`、`SHAPE_ALIASES`、`isBotFaceShape`、`fnv1a` 函数体，逐个做字符串相等比较，5/5 相等。`resolveBotFaceShape` 只有前缀分支有改写：原来是 `trim` → 排除 `data:image/` → `startsWith` 三前缀 → `split(":")[1]`；现在是 `splitBotAvatarSpec(hints?.avatar?.trim())?.shape`（`bot-appearance.ts:111`）。`data:image/` 本来就不匹配三种前缀，`split` 取下标 1 也一样，所以等价。存储值路径 `parseBotAvatarSpec` 仍然不 trim（`:263-267`），与原来一致，测试 `r1d-avatar-spec.test.ts:25-28` 锁住了这一点。PROGRESS 里提到的 1 320 组探针我没有重跑，但上面的静态比较已经足以确认等价。
- `fnv1a` 期望值独立复核：`["", "crane", "alive-bot", "测试 Grok", "b1"]` → `[2166136261, 462731910, 2447421234, 4024027200, 2351703228]`，与 `r1d-avatar-spec.test.ts:35` 一致。
- 新测试 `r1d-avatar-spec` 的断言是真的：三种前缀和别名映射（`programmer→capsule`、`teardrop→drop`、`pink→magenta`）、形状提示的 trim/不 trim 区别、照片/印章/其他前缀/带前导空格的值返回 null、未知形状回落到种子散列、形状表 13 项顺序、`AVATAR_SHAPES` 前 5 项、种子形状和种子颜色的公式。这些断言都可能失败，没有“只跑不断言”。
- D-16 标 ◐ 是对的：UI 侧已单一来源，服务端共享 schema 仍归 R5。
- nit N4（D-12/D-16 行内容过时）：`DUPLICATES.md:28` D-12 的“现有实现”列还写着 974 行、生产调用方为 0 等改前状态，D-16 `:32` 还指向 `botFaceMark.ts:587-592`。建议在状态列（见 S1）写一句“R1d 已删除/已合并，原记录见 PROGRESS R1d”，或者把这两行移到已完成小节。

### F 测试
数量 OK，3 处问题（S2、S3、N5–N7）。

**数量**：13 个文件的 vitest 运行数，R1b-fix 与 R1d-final 日志逐个对比：bot-mode 16/16、codex-audit-ui 7/7、m22 8/8、r10 2/2、r14 5/5、r15 2/2、r17 9/9、r177-eye 16→21（每个形状一例，13→18 个形状）、r177-hex 2/2、r8-appearance-hex 6/6、r8-selection 3/3、r9 13/13、r18 8/8。静态计数 85→85，运行数 97→102。test:ui 562 → 575（+8 来自 `r1d-avatar-spec`，+5 来自 r177）。没有新增 `.skip/.todo/.only`。

**逐个抽查改写后的断言**：
- `r10-avatar`：可以接受。悬停倾斜 lean 0.5→2°、1→4°，并且有钳制（40 与 1 结果相同）；共享指针订阅数从 `≤5` 收紧为 `=5`，卸载后为 0，比原来更强。但原用例的另一半“尺寸越大倾斜范围越大”没有了：SVG 引擎的倾斜与尺寸无关（`idleEngine.ts:391` `clamp(lean)*4`），所以 `:26` 的 96px 断言与 30px 的完全同义（N5，并入 S3 的清单）。
- `r14-bot-mark`：可以接受。形状目录检查扩到 18 个形状，并要求每个都有几何与毛绒位图；弹簧沿用原阈值（>0.85，|v|<0.3）；新增 `gazeToward` 钳制和卸载时移除监听器；still/减少动效改为 SVG 版本，并加了瞳孔变化断言。原来的“列表尺寸倾斜 ≥14°/8°”没有了（S3）。
- `r15-presence-and-glass`：基本可以接受。亮暗对比阈值 1.8 不变，而且来自实际渲染的 `-tone` 渐变。但“大头像倾斜 ≥40°/22°”和“网格细分”被换成了毛绒层级与位图分辨率，属于换了契约，不是等价（S3）。
- `r17-bot-face`：可以接受，强度够。9 例都对 18 个形状做实渲染或几何断言，原阈值能沿用的都沿用了（多瓣重叠 >0.35、近方 >0.85、sparkle 内外比 0.35–0.64、尖端比 <0.18、pebble 宽高比 1.05–1.28）。“6 角星 → 5 角（`Q`×10）”“picker 常量 → 实渲染的 112/30 px”属于合理替换。
- `r18-avatar-plump-anchor`：可以接受。心形和 sparkle 的阈值完全沿用。“静止漂移 <0.01”和“各形状漂移差 <0.015”在 SVG 冻结几何上不成立，改为“水平居中 <3% + 总漂移 <6%”，PROGRESS 已如实记录，可以接受。22° 用例跑满 3×2×2×150 s，并断言 `maxDeg > 2`，不会空过；还加了“两个瞳孔位移恒相同”。nit N6：`:127` `toBeCloseTo(bodyFit(shape), 9)` 近似同义反复（`bodyFit` 就是组件公式 `fit*AVATAR_BODY_SCALE` 的复刻），`>0.85` 也不是原来 `poseCanvasShrink > 0.97` 的同一个量；`:116` 的 `0.86` 是硬编码，没有从 `CraneBotAvatar.tsx:556` 导出。建议在注释里说明它测的是“静止不额外缩小”，或者导出这个常量。
- `r177-bot-eye-safe-region`：椭圆眼部分很强：引擎实测的瞳孔包络 × 3.5 单位边距 × 6 个表情 × 18 个形状，加上同一 transform/包装层的结构断言。弧形眼部分见 S2。
- `codex-audit-ui`：可以接受。“静止 0°”改为：所有 `transform` 里没有 `rotate`、包装层没有 transform、身体与眼睛同一个 fit transform、两眼同高。比原来只读 dataset 更接近像素事实。
- `bot-mode`：可以接受。full 模式包装层 transform 逐帧变化；`still` 后引擎实例数为 0、transform 复位、眼睑和瞳孔没有 transform；72px follow 仍在动；减少动效时 `data-motion=blink`，12 s 内包装层不动，眼睑有写入。我确认过 blink 模式确实挂了引擎实例（`CraneBotAvatar.tsx:474` 只有 `mode === "none"` 才跳过），所以 `stepAvatars` 不是空转。
- `r8-appearance-hex`：可以接受。眼距 ≥1.25 设备像素的阈值沿用，改为对 18 个形状加瞳孔包络实测。nit N7：`:77` 的包络值 `±2.8 / −1.4…+1.9` 是硬编码，r177 里已经有 `pupilEnvelope()` 实测值（±2.81，−1.41…+1.9），建议共用，免得引擎振幅变了这里不跟着变。
- `r177-bot-hex-color`：可以接受，比原来更强（原 Canvas 用例只断言节点存在，现在断言 fill、data-color、base-fill 和位图滤镜 id）。

**4 条无法保留的 Canvas 断言的替换**（r18 漂移差 <0.015、r18 静止漂移 <0.01、r17 6 角星、r17 sparkle/picker 常量）：判定合理。每条要么在 SVG 冻结几何上数学上不成立，要么只属于已删除的绘制代码，而且都用同等数量、能失败的 SVG 断言替换了。

**S2（should-fix）r177 弧形眼没有边距，与 PROGRESS 的说法不符**：`r177-bot-eye-safe-region.test.ts:106-111` 对 cheery/sleepy/wink 的弧形眼只检查端点和顶点 3 个点 ± 水平包络是否在轮廓内：没有加 `EDGE_MARGIN`（3.5），没有纵向包络（`yMin/yMax`），也没有算描边宽度。PROGRESS 表里写的是“× 3.5 单位边距全部在轮廓内（弧形眼取端点与顶点）”，读起来像弧形眼也有边距。修法（二选一）：① 弧上的点也用 `ellipseSamples(x, y, strokeHalf, strokeHalf, EDGE_MARGIN)` 或至少偏移 `EDGE_MARGIN`，加上 `dy ∈ {yMin, 0, yMax}`；② 如果加了会失败（冻结几何不能改），就在测试注释和 PROGRESS 里如实写“弧形眼只做无边距的包含检查”，并列入 S3 的清单。原测试没有覆盖弧形眼，所以这不算回退，但文档说法必须与断言一致。

**S3（should-fix）“无法等价、已替换的 Canvas 专属断言”清单不完整**：PROGRESS R1d 那一段只列了 r18 的两条和 r17 的“6 角星/sparkle 参数/picker 常量”。下面这些 Canvas 契约同样消失了，或者被换成了别的契约，没有列进去：r10“尺寸越大倾斜范围越大”；r14“列表尺寸倾斜 ≥14°/8°”；r15“96px 倾斜 ≥40°/22°”和“网格细分随尺寸”；r177“偏航/旋转/俯仰包络、眼部缩放 ≥0.6、`plain.cy` 缩放不变性”；r18“小幅侧倾时眼睛精确跟随、眼距比 >0.99”和“静止 shrink >0.97”；r8“`eyeEdgeMarginFor(128,2)==EYE_EDGE_MARGIN`”。逐文件表里多数有提到，但汇总段落说“只有这几条”，同时又声称“不削弱”，口径不一致。修法：把汇总段落改成逐条清单（断言 → 为什么在 SVG 上不存在或不成立 → 用什么替换），并把 PENDING P-08 的“不削弱”改为“数量不减；N 条 Canvas 专属契约按清单替换”。这不改测试，只改文档。

### G 可访问性
OK。配色区 DOM、`aria-label`、`aria-pressed`、`title` 与原来逐字一致（见 C）。弹窗原样迁移，焦点和键盘行为没变（`bot-mode` 的“回滚与键盘菜单导航”用例仍然通过）。减少动效的判定仍在冻结组件里，未改。

### H 视觉
OK（Visual QA 结论以 `shots/R1d/DIFF.md` 为准，本文不替代它）。
- 26 张中 9 张零差。有差的分两类：① 头像眼睛（眨眼/视线帧）和小图标抗锯齿，同一份 r1d 代码重拍也在同一位置出现同量级差异（25/17/92 px）；② `newBotAppearance()` 每次随机外观导致的 add-bot 页面整片变化。外观固定的场景（`bot-appearance-modal` 1440 亮/暗）的大头像和 18 个缩略图全部零差，这是本轮唯一移动过的 UI（弹窗加配色区）的直接证据。
- 自定义色块的勾号从裸色改为 `var(--crane-swatch-check-*)`：经 reicon 的 `createIcon.js:125` 写进 `style.color`，路径用 `fill="currentColor"`，所以 CSS 变量能解析，像素不变。这个场景只在存了自定义 hex 时出现，截图矩阵没有覆盖，但 `r9-polish` 有 DOM 用例覆盖。
- 建议（并入 R1-33）：截图采集应冻结待机引擎（加 `still` 或固定引擎时钟），并把 `newBotAppearance` 的随机种子设为固定值，否则每轮都要人工把“噪声”和“改动”分开。
- `test:frozen` 偶发不稳，见 A 表。Verifier 需要重跑。

### I 性能
OK。构建产物对比 R1a-verify → R1d-final：JS 合计 1865.02 → 1865.09 kB（+0.07 kB：`BotModeWorkspace` +0.09，`CraneBotAvatar` −0.02），`index.css` +0.04 kB（新 token）。Canvas 代码原来已经被 tree-shake 掉了，所以体积几乎不变。没有新增 rAF、滤镜或监听器（rAF 引擎属于冻结的 `idleEngine`，未改）。

### J 可维护性
OK，附 nit。
- 新文件都不超过 400 行（380/81/43）。没有调试代码，没有 TODO。
- **问题 6 · tokens.css 新增两个 token：可以接受，附 nit N8。** 目的是让新文件 `AvatarColorPicker.tsx` 不含裸色，合规（§五.7 要求“必须使用 token”），值不变。但是：① `tokens.css:18` 把两个声明和注释挤在 `color-scheme` 之后一行，为了凑行数棘轮（同时还删了 `:2060`、`:2166` 两处空行，2688 → 2687），可读性差；② 同一语义（浅色色块上的勾号颜色）在 `r178.css:142` 仍然是 `#1d1d1f`，与新 token `#17181c` 并存，是既有的不一致。建议拆成两行，并在 R1 的 token 收敛任务里让 `.crane-swatch[data-light]` 也用同一个 token（两者值不同，统一属于视觉变更，要交 Visual QA）。
- **问题 6 · BotRosterSidebar 的 import 合并：判 nit，接受。** `BotRosterSidebar.tsx:22-24` 把 9 行 `import type` 收成 1 行，是为了抵消 `:12-13` 多出的 1 行 import，否则行数棘轮会 1845 → 1846 被拒。如果不收，就只能新建一个 features 的 index 再导出层，而那是 §五.3 要删的纯转发层。所以这是有理由的格式调整，不是无关改动。但它只需要净省 1 行，实际省了 8 行，而且这一行超长（约 150 列）。可以接受；以后拆分 BotRosterSidebar 时恢复成多行。
- nit N9：`CraneBotAvatar.tsx:2` 和 `:4` 现在从同一个模块 import 了两次。这样做是为了严格满足“只改一行”，可以接受；以后冻结文件允许做 import 整理时再合并。

---

## 问题 7 · METRICS 重复条目 33 → 31：S1（should-fix）

**定级：should-fix**（不是 blocker：它不进门禁，脚注也如实交代了原因；但按 §六，METRICS 是逐轮对比的指标表，这一格现在的口径和 R0 不同，数值是错的）。

- 现象：`scripts/arch-metrics.mjs:119` 用 `/^\|\s*D-\d+\s*\|/gm` 统计 DUPLICATES 表行数。R1d 在 ID 列追加了状态（`DUPLICATES.md:28` `| D-12 ✅ R1d（…） |`，`:32` `| D-16 ◐ R1d（…） |`），这两行就不再匹配。`docs/architecture/METRICS.md:39` 填的是 31，脚注 ¹ 承认表里仍有 33 行。
- 为什么算失真：这个数之所以下降，是因为正则恰好匹配不上，不是因为两条重复真的消失了。D-16 只完成了一半（服务端 schema 仍是两份），却被算成“减少”；以后谁在任何一行 ID 列加个标注，这个数也会跟着掉。无论按“表行数”口径（应为 33）还是“未关闭条目”口径（应为 32，只有 D-12 关闭），31 都不对。脚注不能替代修正。
- 修法（推荐 ①）：
  1. ID 列只写 `D-12`、`D-16`。状态写进现有的“轮次”列（例如 `R1（像素中性）· ✅ R1d`），或者新增一列“状态”（`open / ◐ / ✅`）。脚本不用改，计数回到 33。
  2. 同时（或者改用这一步）让脚本按状态分别计数：用 `/^\|\s*(D-\d+)\b[^|]*\|/gm` 取所有行，再按 `✅` 拆成 `open`/`done`，输出“33（未关闭 32 · ◐1 · ✅1）”，METRICS 这一列改记“未关闭”。如果这样做，`METRICS.md` 的“指标口径说明”要加一条，R0 行注明 R0 的值就是未关闭数 33。
  3. 修完把 `METRICS.md:39` 的 `31¹` 改为实测值，删掉脚注里关于正则的那半句。
- 同一张表的顺带修正：脚注说 production 死导出 351（`abb6b88`），PROGRESS 验收段写的是 352。脚注已经解释了原因，可以保留，但 PROGRESS 最好也补一句“abb6b88 后为 351”。

---

## 问题清单

### blocker
无。

### should-fix（本轮修完，再交新 Reviewer 快速复审）
- **S1** `docs/architecture/DUPLICATES.md:28,32` + `docs/architecture/METRICS.md:39`：重复条目指标因 ID 列加了标注而从 33 掉到 31，属于失真。修法见“问题 7”①（状态移出 ID 列），必要时加 ②（脚本按状态计数）。
- **S2** `ui/src/__tests__/r177-bot-eye-safe-region.test.ts:106-111` 与 `docs/architecture/PROGRESS.md`（R1d 表 r177 行）：弧形眼没有边距和纵向包络，与“× 3.5 单位边距”的说法不符。修法：给弧形眼加边距和 dy 包络；如果冻结几何下会失败，就如实改文档并列入 S3 的清单。
- **S3** `docs/architecture/PROGRESS.md`（“无法等价、已替换的 Canvas 专属断言”段）+ `docs/architecture/PENDING.md` P-08：清单漏了 r10/r14/r15 的倾斜范围、网格细分，r177 的姿态包络与眼部缩放，r18 的小幅侧倾跟随与 shrink，r8 的 128px 常量等。补成逐条清单（断言 / 为什么不成立 / 用什么替换），并把“不削弱”改为“数量不减，N 条按清单替换”。

### nit（可进任务池）
- N1 `NEXT_AGENT_PROMPT.md:120,124,314`、`docs/architecture/MAP.md:180`、`DUPLICATES.md` D-13/D-14：还引用已删除的文件，V1 没有标记已清零。
- N2 `ui/src/features/bot-appearance/avatar-image.ts:1,40`：“原样迁出”与实际改写不符（行为等价），改注释。
- N3 `ui/src/__tests__/avatar-svg-geometry.ts:45-46`：`A` 命令假设 rx=ry，加断言或注释。
- N4 `DUPLICATES.md:28,32`：D-12/D-16 行内容停留在改前状态。
- N5 `ui/src/__tests__/r10-avatar.test.tsx:26`：96px 断言与 30px 同义（SVG 倾斜与尺寸无关），删掉或注明。
- N6 `ui/src/__tests__/r18-avatar-plump-anchor.test.ts:116,127`：`0.86` 硬编码，`toBeCloseTo(bodyFit)` 近似同义反复。
- N7 `ui/src/__tests__/r8-appearance-hex.test.tsx:77`：瞳孔包络硬编码，建议与 r177 的 `pupilEnvelope()` 共用。
- N8 `ui/src/styles/tokens.css:18`：两个 token 挤在一行；`r178.css:142` `#1d1d1f` 与新 token 同语义不同值（统一属视觉变更）。
- N9 `ui/src/components/CraneBotAvatar.tsx:2,4`：同一模块 import 两次（为遵守冻结约束，暂时接受）。
- N10 `ui/src/modes/bot/BotRosterSidebar.tsx:22-24`：为抵消行数棘轮把 import type 收成一行超长行（接受；拆分该文件时恢复）。
- N11（R1-33）截图与 `test:frozen` 采集需冻结待机引擎、固定 `newBotAppearance` 种子。

## 截图结论
- bot-appearance-modal 1440 亮/暗：通过（零差）。420 亮/暗：通过（差异只在眼睛，同代码重拍复现，属于眨眼时序）。
- home、sidebar-drawer、bot-native、bot-webview：通过（0–25 px，都是眼睛帧或小图标抗锯齿，同代码重拍复现）。
- add-bot-api、add-bot-avatar-picker：不能做像素判定（随机外观），布局、文字和未选中色块零差，按通过处理；建议固定种子后重拍。
- 截图路径：`/workspace/crane/shots/R1d/`，差异图 `shots/R1d/diff/`，放大对照 `shots/R1d/crops/`。

## 发布包需要排除的文件
本轮没有新增需要排除的文件。`ui/src/__tests__/avatar-svg-geometry.ts`、`r1d-avatar-spec.test.ts` 在测试目录，按既有规则不进包；截图、日志、合成 home 都在仓库外。

## 给 Verifier
1. 合并前串行重跑六项门禁，再加 `test:frozen`（最好连跑 3 次，记录 R1-33 的不稳情况）。
2. 核对 `scripts/arch-baseline.json` 的 diff 只有下降，`raised` 为空（已核：是）。
3. P-08 标的是“用户未明确回答，按规格默认执行”。§五.2 授权“确认没有调用方后删除”，所以本轮执行有依据，但仍建议在合并说明里把 S3 的完整清单交给用户确认。

---

## 修复复审（R1d-fix）

- 范围：`git diff bc5f3ab..ccbc9e8`（feb7fa3 测试 / 4351c92 文档 / ccbc9e8 仅 PROGRESS），13 个文件，+125/−46。只读：没有改仓库、没有提交、没有 install；没有读取凭证目录或 `~/.crane`。
- 门禁：`/workspace/crane/logs/R1d-fix/summary.txt`，`head.txt` = `4351c92`，日志时间 00:49–01:04 UTC，晚于该提交（00:46 UTC）。ccbc9e8 只改 PROGRESS.md，所以门禁覆盖全部代码。六项 rc=0；core 977（973/0/4）；ui 76 个文件 575（574 通过 + 1 跳过）。`lint.log` 显示 `knip 0/144/192；依赖方向违规 6`，`raised 0 条`。
- 单跑：`r177-bot-eye-safe-region` 21/21 通过；`r8-appearance-hex` 6/6 通过（两个文件合跑 27/27）。

### VERDICT：PASS

S1–S3 都已修好，nit 处置属实，没有新的 blocker 或 should-fix。下面有 2 条信息性 nit，不阻塞。

### A 硬规则
OK。`ui/src` 中测试以外的改动只有 `features/bot-appearance/avatar-image.ts:1` 这一行注释。`ui/src/avatar`、`components/`（含 `CraneBotAvatar.tsx`）、`scripts/frozen`、`assets`、`src/`、`desktop/`、两个 `package.json`、`scripts/arch-baseline.json` 的 diff 都为空。冻结资产零改动。

### B 闭环
OK。N1 已处理：NEXT_AGENT_PROMPT 的关键文件列表和已知遗留已更新；MAP V1 已划掉并标注“✅ R1d 已清零”；D-13/D-14 中已删文件的引用已划掉。CHANGELOG 和 DEVIATIONS 属于历史快照，没有改，同意。

### C 新抽象
OK。`pupilEnvelope()` 从 r177 原样移到 `avatar-svg-geometry.ts`，函数体逐字一致，由 r177 和 r8 共用，是真实的共享逻辑，不是纯转发。N3 的 `rx !== ry` 抛错是真断言。

### D 依赖方向
OK。基线未改，`raised` 为空。

### E 单一来源 / S1
✅ 已修复。
- DUPLICATES ID 列恢复成 `| D-12 |`、`| D-16 |`，状态移到“轮次”列；表头写明“ID 列只写 D-nn”。
- 用脚本同一正则 `^\|\s*D-\d+\s*\|` 实测：33。D-12 ✅、D-16 ◐，所以未关闭数为 32，与 `METRICS.md` R1d 行“33（其中 D-12 ✅、D-16 ◐，未完全关闭 32）”一致。脚注里关于正则的说明已删。脚本没有改，口径与 R0 相同（表行数）。
- N4 已处理：“轮次”列写了改后状态；“现有实现”列保留 R0 记录，并注明这一点。

### F 测试 / S2
✅ 已修复，断言真实、能失败。
- 弧形眼（cheery/sleepy/wink）的检查：沿二次贝塞尔曲线取 9 点，坐标公式 `x0+2(1−t)t·qx+t²w`、`y0+2(1−t)t·dyc` 正确，对应相对坐标 `q` 的控制点和终点。每个点取半径“描边半宽 + 3.5”的 16 点圆，再叠加瞳孔包络 dx∈{−x,0,x}、dy∈{yMin,0,yMax}。描边宽度 `max(3, w·0.36)`、圆头端点，与 `CraneBotAvatar.tsx:189,195` 一致。`EDGE_MARGIN` 仍是 3.5，包络下限 `>1.5 / <4` 没有改，阈值没有放宽。新增 `arcEyes === 5`，防止这个分支空过。用例数 21。
- 变异验证：在 `/tmp` 的 `git archive` 拷贝中，只把弧形眼的边距改成 `EDGE_MARGIN + m`。m=1.5/3/6 仍然通过；m=8 和 m=10 都失败（mitten/triangle/star/sail 抛出 `arc eye escapes`）。结论：断言能失败。弧形眼比椭圆眼小，所以余量大（约 6–8 单位）是几何本身的结果，不是断言写空了。验证后拷贝已删除。
- N5：`lean(0.5,96) === lean(0.5,30)` 是真断言，钉住了“倾斜与尺寸无关”。N6 只加注释，导出常量要改冻结文件，已记入 R1-35①，同意。N7：r8 改用 `pupilEnvelope()`，并加了 `env.x > 1.5`，不会空过。

### F' S3 清单
✅ 已修复。PROGRESS 新增 18 条逐条表（原断言 / 为什么不成立 / 替换为）。我在 `r1a-pass` 的测试里逐个找到了原断言：`worstScale`、`plain.cy`（r177）；`meshDetailForSize`、`lightingContrast`、36px `yaw ≥20`（r15）；r14 的 `≥14` 和 `data-yaw`；r18 的 `0.97`、`0.015`、`0.01`、`0.99`、`1e-6`；r8 的 `eyeEdgeMarginFor(128`；r17 的 `6-point`、`PICKER_`；r177 头注释里的 scaleX/scaleY/lift squash。全部存在。`idleEngine.ts:391` `clamp(lean)*4` 属实。每条的“为什么不成立”都站得住，替换的断言都在现有测试里。P-08 现在写的是“数量不减，18 条 Canvas 专属契约按清单替换，待用户确认”，与 PROGRESS 的“18 条”一致；两个文件里都已不再出现“不削弱”。

### G 可访问性
不涉及。

### H 视觉
不涉及（生产代码没有改）。`test:frozen` 本轮没有跑，这一点 PROGRESS 已如实写出，仍按原审查由 Verifier 在合并前重跑（R1-33）。

### I 性能
不涉及。

### J 可维护性 / nit 处置
属实。N2 注释已改；N8/N9/N10 记入 R1-35②③④，N11 记入 R1-34，都列在 TASKS 中，理由成立（冻结文件、视觉变更、拆分时再处理）。

### 新 nit（信息性，不阻塞）
- FN1 清单 #9（`plain.cy`）和 #18（挤压时眼不动）的替换方式与 #7 相同，都是同一包装层的结构断言。三条实际是同一个 Canvas 契约的不同侧面，所以“18 条”略有重复计数。不影响结论，给用户确认时可以合并说明。
- FN2 椭圆眼里隐藏的 `crane-avatar-happy` 弧（点击/完成时显示）不在 `.crane-avatar-pupil` 下，r177 不检查它。它的几何与 cheery 弧相同（同 y、同宽、同描边），cheery 弧已经覆盖。这是既有情况，不是本轮回退。

### 给 Verifier
合并前按原审查第 1 条串行重跑六项门禁，加 `test:frozen`（连跑 3 次）；把 PROGRESS 的 18 条清单交给用户确认（P-08）。
