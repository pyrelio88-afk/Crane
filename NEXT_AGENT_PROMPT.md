# Crane 0.10.1 下一代理交接 Prompt

你接手的是 `Crane` 0.10.1 的重建级迭代。用户明确要求：判断进度只看磁盘源码、真实运行结果和真实浏览器截图，不要相信旧报告、旧截图、测试名称或历史声明。当前仓库没有 `.git`，不要假设可以用 Git 历史恢复或判断差异。

## 首先遵守的边界

- Crane 是 agent、Bot、API、订阅路由的集合体。网关、模型连接、代理和 Bot 原生页面由 Crane 自己负责。
- Magpie 只能用于一次性、直接导入渠道、用量或迁移数据，不得充当网关、代理、中转、运行时依赖或订阅传输后端。
- 不伪装 User-Agent，不改写请求头。
- 保持现有技术栈、数据格式兼容、账号隔离、代理隔离和权限边界。账号数据是敏感信息，禁止写入日志、截图、提交记录、测试报告或聊天。
- 不复制 BotArk、Orca、Grok Bot、ChatGPT、苹果等产品的品牌、视觉、插画或文案。只能研究它们的方法，并自行实现原创界面。
- Google 登录只允许一次系统默认浏览器 OAuth 跳转，不得创建 Crane 自有认证窗口。
- 用户要求严格按产品规格顺序执行，前面的问题解决并验证后再做下一项。不要跳步。

## 源码与首次检查

源码根目录应包含：

- `src/`
- `ui/`
- `desktop/`
- `test/`
- `scripts/`
- `docs/`
- `assets/`
- `roles/`
- `android/`
- `package.json`
- `package-lock.json`

ZIP 故意不包含 `node_modules`、`ui/node_modules`、`dist`、`ui/dist`、`NVIDIA Corporation`、本地 state、账号文件、凭据、代理文件、日志、截图或测试 home。

先做只读盘点：

```powershell
Get-Location
Get-ChildItem -Force
rg --files -g '!node_modules/**' -g '!ui/node_modules/**' -g '!dist/**' -g '!ui/dist/**'
rg -n "sync-magpie|runMagpieSync|magpie://|magpie accounts|Magpie 网关|magpie gateway|magpie subscription" src ui test docs README.md
rg -n "reicon|lucide|heroicons|react-icons|phosphor|radix-icons" ui/src package.json ui/package.json
```

不要读取或迁移真实 `CRANE_USER_HOME`。所有运行、登录和迁移测试都使用隔离的临时目录与合成账号。

## 已实际复核的基线

此前代理在当前源码上实际运行过：

- `npm run test:core`: 退出码 `0`，962 项，958 通过，0 失败，4 跳过。
- `npm run test:ui`: 退出码 `1`，527 项中 526 通过、1 失败。失败位置是 `test/vitest/session-recovery-index.test.ts:153`，在 Windows 并发下约 6410 ms 超时，限制为 5000 ms，没有断言失败。
- 单独复跑上述文件时 10/10 通过，文件总耗时约 11 秒，其中 4098 个会话测试约 8.8 秒。说明 5 秒上限对 Windows 并发偏紧，但修复时要排除真正挂起。

`build:ui`、`typecheck`、`lint`、`ui` 的 TypeScript 检查曾在更早版本通过。最终源码冻结前没有重新完成全部六项 gate，因此不能把“曾通过”当成当前源码通过。每次修改后必须重新运行：

```powershell
npm run build:ui
npm run typecheck
npm run lint
npm run test:core
npm run test:ui
npm --prefix ui run typecheck
```

六项退出码必须全为 `0`。若 `test:ui` 仍只在昂贵测试上因 Windows 并发超时，可在 `ui/vitest.config.ts` 设置合理的 15–20 秒上限并附测量依据。不要用提高超时掩盖挂起或逻辑失败。

单独复跑示例必须从仓库根目录执行：

```powershell
npm --prefix ui run test -- ../test/vitest/session-recovery-index.test.ts
```

当前执行环境使用 PowerShell。`shell: bash` 可能进入失效的 WSL，除非另行验证，否则不要使用。

## 已知源码状态与必须优先复现的问题

以下只是代码线索，仍需真实复现。

### 1. Magpie 网关残留

重点检查：

- Magpie 定时同步已在 R1b 删除（`runMagpieSync`、10 分钟定时器、`magpie data` / `magpie usage --csv` 子进程均已移除），只保留一次性导入；`src/subscriptions.ts` 已不存在。复核时确认没有重新引入即可。
- `README.md`、`docs/native-clients-and-self-hosting.md`、`docs/researcher-and-ai-video-workflows.md` 中仍记录或描述旧 Magpie 网关行为。
- `src/vault.ts`、`src/routing.ts` 中 `magpie://import` 是允许的直接导入 URI，不要机械删除。
- `/api/pool/sync-magpie` 必须返回 404，源码中不得存在可触发的同步、代理或订阅桥路径。

分类规则：

- 保留本机 `usage.jsonl` 直接导入、`/api/pool/discover-magpie`、`/api/pool/import-magpie`、直接 `magpie://import` 迁移。
- 删除所有网关、代理、中转、外部 CLI 运行时依赖、订阅传输路径、标签、审计事件和无用测试夹具。
- 最后用正反两类测试证明：直接导入可用，网关和同步路径不存在。

### 2. 算力舱账号计数

最可能的状态链：

- `src/bot-accounts.ts` 的 `beginLogin()` 创建 `pending`。
- `summary()` 排除 `pending`。
- 新账号 `/complete` 与 `importCredential()` 会调用 `completeLogin()`。
- `ui/src/lib/bot-pool.ts` 的已有账号登录可能返回 `confirm`。
- `ui/src/modes/bot/BotAccountsSection.tsx` 已处理 `signed-in`、`needs-paste`、`blocked`，但可能没有处理 `confirm`。
- `ui/src/components/BotPoolModal.tsx` 的 `AddAccount` 有部分 `confirm` 处理，可作为参考。

必须用合成数据端到端复现：

1. 创建 pending 账号。
2. 完成登录并确认。
3. `/api/bot-accounts` 返回非零可用数。
4. 算力舱真实 UI 显示同一数量。
5. Bot 与代理分区仍隔离。
6. 半途取消或失败登录不能算作可用账号。

不要简单地把 `pending` 计入 `summary()`。修复真实状态转换、确认分支和刷新链路。

### 3. 头像与配饰审计结论

关键文件：

- `ui/src/components/CraneBotAvatar.tsx`
- `ui/src/lib/bot-appearance.ts`
- `ui/src/components/crane-avatar.css`
- `ui/src/styles/r176.css`
- `ui/src/features/bot-appearance/`（外观弹窗与图片工具；原 Canvas 头像 `BotMotionAvatar.tsx`、`botFaceMark.ts`、`botMark3d.ts` 已在 R1d 删除，形状表与 `fnv1a` 在 `lib/bot-appearance.ts`）

已确认：

- 当前 SVG 身体为单轮廓、单色填充，双眼大小一致。
- ~~Canvas 13 种造型有质心眼部锚点、安全区和 59 项既有测试通过。~~（R1d：Canvas 头像已删除，相关测试改为对 SVG `CraneBotAvatar` 的 18 种造型断言，见 PROGRESS R1d。）
- 蝴蝶结锚定左上。
- 双翼位于两侧，但 `crane-wing` 单翼只画右侧。
- `cap + feather` 没有碰撞规避，会同时堆在头顶同一区域。
- 多个配饰的数据格式已支持 `avatarAccessories[]`，旧 `avatarAccessory` 仍需兼容。
- `crane-wing` 与 `crane-wings` 当前互斥。
- 小于 72px 的 SVG 只做非常轻微的呼吸，24–40px 侧栏中待机动效不可感知。
- 旧 SVG 鼠标追踪可给眼睛组额外平移，但现有测试没有覆盖平移后的眼球 containment。

用户对此的明确要求：

- 头像扁平，一个形状、一种主色、一双有表情的眼睛。不要高光、渐变或 3D 体积感。
- 爱心和菱形等形状必须饱满，眼睛要钉在每种造型的视觉中心，随身体转动，不能飘或越出身体。
- 增加原创鹤造型和表情。可研究方法，不得照搬 Dot、Cue、Grok Bot 等视觉。
- 支持原创配饰叠加：鹤翼、鹤羽、头冠、帽子、眼镜、蝴蝶结等。不同配饰不得只替换，必须可真实叠加。
- 蝴蝶结固定左上角。
- 鹤翼支持单个或双侧位于身体两边。至少支持右单翼，若规格要求“单个”应补齐可选左单翼，且与双翼互斥规则清楚。
- 配饰不要都堆在头顶。鹤羽和帽子同时存在时必须有避让或独立锚位。
- 24–32px 侧栏头像也必须能感知待机呼吸、眨眼或轻微的原创鹤动作，不能只在 72px 以上明显。
- Bot 思考/回复时使用它自己的小头像动画，不能显示通用三个点。
- 导入平台 Bot 的 avatar 角落有平台小标。
- 选中、悬停、焦点、禁用四种状态必须可区分，不能只依赖颜色。
- 数据兼容只允许新增可选字段。

必须生成真实浏览器预览矩阵，不能只依赖几何测试：

- 13 种造型。
- 全部表情。
- 鹤翼单右、单左（若实现）、双翼。
- 每个配饰和关键多配饰叠加。
- 每种动画阶段。
- 24、28、32、40、72px 和编辑大图。
- 亮色与暗色。
- 逐一检查双眼等大、视觉中心、containment、配饰碰撞、蝴蝶结位置、群组叠层、动效可感知性和平台角标。

新增旧 SVG 测试：在所有形状、最大视线偏移、呼吸和工作形变下采样双眼与配饰边界，至少保留现有 Canvas containment 基线。

### 4. Code 与 Bot 合一

最后的合并改动没有独立复审，必须重新审。

- 一个外壳、一个顶栏，无 Code/Bot 模式切换。
- 左侧单列，固定顺序为 Bot → 项目 → 群聊 → 会话。
- 四段均可折叠。
- 一个搜索框同时过滤四段。
- 同一时间只能有一行选中。
- 唯一一个 `+` 菜单，仅包含“新建会话 / 添加 Bot / 新建群聊”。
- 添加 Bot 先选来源：订阅、API、Agent、或导入账号 Bot。
- “设置”和“算力舱”合并在侧栏底部为单一入口，内部所有项必须可打开。
- Agent 会话显示 Code 线程、工具块、Diff、终端，右栏为项目信息。
- 账号 Bot 显示平台原生网页与身份条，账号和代理隔离。
- 订阅、API 或 Agent Bot 显示聊天界面，右栏为检查器。
- 侧栏 Bot 行只显示小头像、名字、最后一句去 Markdown 的单行省略预览。置顶放前并仅用小标记，运行或待处理只显示小点。
- Bot 区不要大磁贴、不要“空闲”等副标题、不要重复“Bot”标题或无意义分组头。
- Bot 侧栏支持重命名。

### 5. 视觉规范

约 90% 黑、白、灰中性色，参考极简但不得照抄品牌视觉。禁止渐变、高饱和、霓虹、发光、纸纹、噪点、污浊重灰和复杂阴影卡片。

- Geist；代码使用 Geist Mono；若字体加载失败，备选 Open Runde。
- 全应用最多三档圆角。
- 组件内外边距约为常规页面 1.5 倍，宁可留空。
- 标题粗而深，正文细而浅，层级只靠排版、对齐和间距。
- 禁止大框套小框、嵌套卡片、多余分割线。
- 禁止标语、副标题、次级标签和解释性文案，例如“轻点形象互动……”“还没有会话”。
- 空状态仅保留头像、一句标题和建议胶囊。

图标必须全部使用 `reicon-react@1.2.6` 的 Outline 风格，不得混用其他图标库。统一尺寸和线宽，按语义去重。全量搜索并清理手写 SVG、旧图标 CSS 映射和其他库残留，同时保留真正属于品牌头像或产品插画的原创 SVG。

次要操作默认隐藏，只在悬停、聚焦、滚动靠近或开始操作时出现。隐藏不能引起布局抖动。触屏和窄屏必须有可点击入口。

桌面端多级菜单必须同时具备：

- 打开延时。
- 关闭延时。
- 安全三角区，鼠标从父项移动到子项且位于三角内时保持打开。

必须覆盖鼠标、键盘、触屏，并确保浮层不越出窗口。

### 6. 功能问题

这些不能只靠组件测试替代真实应用验证：

- 关闭终端后可以重新打开。
- 停靠终端中可以再打开第二个终端。
- Bot 未配置模型时，错误内提供可操作的“去配置”入口。
- 群聊成员缺少账号时不能静默不回复，要有明确可见反馈和处理入口。
- 算力舱账号数与 `/api/bot-accounts` 实际结果一致。
- `Ctrl+B`、`Ctrl+J`、`Ctrl+Shift+P`、`Ctrl+\`` 在真实窗口焦点下有可见效果。
  不要只触发测试中的 `window.keydown` 就认定 Electron 分发完成。核查真实渲染进程和 Electron 快捷键路径。
- Bot 侧栏可重命名。
- 会话搜索、重命名、删除到回收区、`/` 模板键盘操作、行菜单窗口内定位要回归。
- 群聊、Bot、项目、会话三种对象的右栏必须跟随正确选择，不能串状态。

必须真实测试或明确标记未完成：

- Bot 外观编辑
- 网络模式
- 网页权限
- 导入导出
- 加密备份
- 手机同步
- 归档 Bot
- 平台登录流程
- Diff 页
- Electron 实机运行
- 账号隔离与代理隔离

### 7. 截图与尺寸验收

验收以真实浏览器截图为准，不以代码计算数值为准。使用隔离测试 home 和合成数据。

必测亮色与暗色：

- 1280×800
- 1440×900
- 420 宽

另测所有宽度：

- 280
- 320
- 360
- 420
- 540
- 768
- 1024
- 1280

Windows 实机测试显示缩放：

- 100%
- 125%
- 150%

每个页面至少检查对齐、换行、留白、遮挡、横向溢出、浮层越界、侧栏与右栏折收、按钮可见性、焦点态、小头像动效。截图存放在源码外部验收目录，禁止打进最终源码 ZIP。

### 8. 之后再做

其余视觉与功能稳定后，再：

- 深度调研 `guanmo-ai/ui-moments` 的公开实现方法。
- 给 Crane 重新起名，体现 agent router、Bot router、API router、订阅 router 的集合体。
- 起名前检查 GitHub、npm 和同类产品重名。
- 不复制参考产品品牌、视觉、文案或插画。

## 建议执行顺序

1. 复现并修复算力舱账号状态和刷新链路，用合成账号验证隔离。
2. 删除 Magpie 网关、外部 CLI 和订阅传输路径，只保留直接导入。
3. 修复终端重开、第二终端、模型配置入口、群聊缺账号、快捷键、Bot 重命名。
4. 独立复审 Code/Bot 单一外壳、侧栏顺序、四段折叠、单一搜索、唯一选中、唯一 `+`、底部合并入口。
5. 完成 Reicon、意图控件、多级菜单延时与安全三角区。
6. 清理副标题、嵌套框、额外分割线和解释性文案。
7. 重构头像与配饰，做完整矩阵和动效验收。
8. 完成全部尺寸、亮暗主题、Windows 缩放和 Electron 实机验收。
9. 审核其余未验证功能、账号隔离和代理隔离。
10. 做参考项目调研与改名重名检查。
11. 运行完整六项 gate，退出码必须全部为 0。
12. 再生成源码 ZIP，使用白名单与严格排除，解压校验，并写新的下一代理 Prompt。

## 最终交付

最终回复必须给出：

- 当前实际完成与仍未完成的内容。
- 六项 gate 的精确退出码和摘要。
- 截图目录及关键截图位置。
- 仍未验证或失败的风险。
- 桌面最新源码 ZIP 的绝对路径、大小和 SHA-256。
- 给下一代理的 Markdown Prompt 绝对路径。

不要把测试数据、本地账号、代理配置、密钥、日志或截图打进源码 ZIP。


---

## 2026-11-29 更新（头像与图标轮次，已合并 master）

- 头像：每种形状用预渲染的短绒毛绒贴图（`ui/src/avatar/assets/plush/`，代码着色，见 `plushMaterial.ts`、`plushAssets.ts`），眼睛与配饰为矢量，翅膀和尾羽藏在身后，丹顶为小红帽片。图片加载失败时回退到矢量。
- 待机动画：零依赖共享引擎 `ui/src/avatar/idleEngine.ts`（呼吸、眨眼、扫视、小动作、打盹、悬停跟随、点击、回复中点头）；尊重减少动态偏好。
- 厂商图标：放在 Bot 名字前面，全部使用官方图标（来源见 `assets/brand-icons/SOURCES.md`），没有官方图标的才用中性图标，不再使用字母块。
- 可见名称统一为 Crane（以后不再改名）；内部 id、数据目录不变。**2026-12-03 用户决定：「云栖台」是侧栏「群聊」下方「算力舱 + Bot 库」合并入口的名称（`ui/src/features/sidebar/ComputeEntry.tsx`，鹤形线性图标），不是应用名；应用名仍为 Crane 不变。**（同日上一轮曾误把整个应用改名为云栖台，已撤回。）
- 门禁（2026-11-29，串行）：build:ui、typecheck、lint、ui typecheck 均为 0；test:core 960（956/0/4）；test:ui 75 个文件，561 通过、1 跳过。
- 门禁（2026-12-03 云栖台迭代，串行，Linux arm64）：build:ui、typecheck、lint（arch OK，knip 0/128/179）、ui typecheck 均为 0；test:core 1300（1296/0/4）；test:ui 106 个文件，808 通过、1 跳过。
- 已知遗留：~~Canvas 头像（BotMotionAvatar）仍为矢量~~（R1d 已删除 Canvas 头像）；av1-avatar-containment 测试仍在检查已不再使用的 keyframes；9 个文件仍是 CRLF；打字时的反应（视线跟随光标）尚未做。
