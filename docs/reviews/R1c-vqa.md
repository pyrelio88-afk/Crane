# R1c Visual QA（R1-06/07/09/10：设计 token 合并 + 死 CSS 删除）

审查人：Visual QA，全新上下文。只看截图，没有读代码 diff，也没有读凭证目录。
输入：`R0/screens`（基线，320 张）、`R1c/screens`（新，320 张）、`R1c/screens-rerun`（147 张）、`R1c/ab/*--base|new.png`（同一台服务器、同一时刻的 b82482d 与 r1c 对照）、`R1c/DIFF.md`，以及 SPEC §二 和 §六 H。
本次审查的产物（都是新建，未改动 Builder 的文件）：
- `R1c/vqa/an.py`：我自己写的逐像素对比与区域聚类，threshold 0，8px 网格，输出 `R1c/vqa/regions.json`
- `R1c/vqa/sheet.py`：生成对照拼图，每格三行：R0 / R1c / 差异（红色），输出 `R1c/vqa/sheets/*.png`，共 36 张
- `R1c/vqa/crop.py`：生成放大对照，三栏：R0 / R1c / 差异放大，输出 `R1c/vqa/crops/*.png`

## VERDICT：PASS

截图集里**没有一处像素变化可以归因于 R1c**。卡片圆角、边框、背景色、阴影和暗色下的颜色，在 9 个宽度 × 亮/暗下都和 R0 一致。
我独立复算的总量与 DIFF.md 吻合：116 张 0 差，204 张有差，每张的差异 px 数逐一对得上。
唯一允许的变化是 Code 对话里表格圆角 11→12px。截图集里没有对话记录，所以这项**没有截图证据**，见文末“未覆盖”。

## 抽查覆盖（SPEC §六 H：每屏有截图证据）

我亲自看了 36 张对照拼图：9 个宽度 × 亮/暗 × 每组 6 个场景，共 108 对。
- 每组的 6 个场景：home、Bot 工作台（bot-native）、设置（settings-modal）、添加 Bot（add-bot-vps-creds）、算力舱（compute-console），以及侧栏抽屉（sidebar-drawer，<768）或设置菜单（settings-menu，≥768）。
- 其余场景（home-empty、code-session、search、bot-pool、bot-webview、bot-long-name、add-bot-api/account/subscription/instabox/avatar-picker）没有逐张看图，用逐区域统计核对差异位置，可疑处另做放大图。

| 宽度 | 亮 | 暗 |
|---|---|---|
| 280 | OK（sheets/280x800-light-1/2） | OK（280x800-dark-1/2） |
| 320 | OK | OK |
| 360 | OK | OK |
| 420 | OK | OK |
| 540 | OK | OK |
| 768 | OK | OK |
| 1024 | OK | OK |
| 1280 | OK | OK |
| 1440 | OK | OK |

拼图里所有红色差异块只落在下面四类位置。页面底色、侧栏底、模态卡片底色、遮罩、边框线、按钮、输入框、选中态底色和分隔线都没有出现任何差异像素。

## 逐类核对 DIFF.md 的判定

| 类别 | 结论 | 证据 |
|---|---|---|
| 1. 会话行相对时间 | **OK** | 差异只在侧栏会话行的时间文字上：宽屏约 x152,y496/536/576 的 16×16 块；home 768/1024 亮那块更宽，因为“刚刚”变成“1分”，文字宽了。图上能直接读到时间不同，例如 home-768-light 的“刚刚→1分”、settings-modal-1280-dark 的“8分→10分”。settings-modal 1280/1440 里标题截断位置随之移动（“周报草稿 示…”变成“周报草稿…”），原因同样是时间文字变宽，不是布局变化。 |
| 2. 侧栏 Bot 头像待机帧 | **OK** | 差异只在 x≈40–110、y≈100–300 的头像眼睛和身体上，≤24×16 px。放大图 `vqa/crops/bp1024l-av.png` 显示是眼睛帧不同。sidebar-drawer 只有 1–2 px，d=1。home-empty 18 张全部 0 差。 |
| 3. 添加 Bot 随机预览头像 | **OK** | 每张有两三块：预览头像本身（32×32），加上颜色选中环从一个色块移到另一个（例如 `vqa/crops/api1280l-sw.png`：R0 选中粉色，R1c 选中橙色）。7 个色块本身的颜色两边完全一致。add-bot-avatar-picker 整片缩略图变化，同样因为外观随机。 |
| 4. 抗锯齿 / 亚像素抖动 | **OK（附说明）** | 见下一节。 |

### 第 4 类重点：选中卡片圆角、小图标、文字错位

1. **选中卡片圆角，几何没有变化。** 以 add-bot-vps-creds-1440-dark 选中的“自由 VPS”卡左上角为例，逐像素灰度如下（`vqa/crops/vps1440d-card.png`）：
   - 底色 20、卡内填充 46、描边 245，两边完全相同；
   - 圆弧经过的像素位置相同；
   - 只有弧上的抗锯齿像素差 1–2 级灰度，整张图最大差 5。
   如果圆角半径改变 1px，圆弧会整体移位，差值会是几十级，并且所有同类卡片都会变；边框色或底色 token 一变，直边和整块填充也会变。这些都没有出现。
   - 同类情况：vps/instabox/subscription 在 280/320/540/768/1280/1440 的选中卡角，d≤4；settings-modal-1440-light 选中段控件的角，d≤5。
   - OpenBot 小图标（例如 vps-1280-dark x536,y360），112 px 全部 d=1，见 `vqa/crops/vps1280d-icon.png`。
2. **同一构建两次拍摄会在“R0 态”和“变体态”之间来回跳。** 我在每个区域都对照了首拍、重拍和 ab-new（三次都是 r1c 构建）与 ab-base（b82482d）：
   - vps-1280-dark、instabox-1280/768-dark、vps-280-light、vps-320-dark、instabox-1440-dark、settings-modal-1440-light、bot-long-name-540-dark：首拍是变体，重拍或 ab-new **与 R0 完全一致**。
   - vps-1440-light 的卡角、vps-280-dark 的卡角、bot-webview-1440-dark 顶栏 x200,y16（4 px）：**b82482d 本身也与 R0 不同**，说明是基线与当前机器之间的漂移。
   - compute-console-768-light：首拍 1441 px，是一行文字上下错 1px（`vqa/crops/cc768l.png`）；重拍对 R0 为 0。暗色版重拍仍有 1417 px，但重拍与首拍之间相差 3722 px，同一代码两次也不同。
3. **剩余风险（低，不阻塞）**：有三个区域在 r1c 的三次拍摄里都是变体，而 b82482d 的两次（R0 和 ab-base）都不是：
   - add-bot-vps-creds-1440-dark：x920,y320“Bot 形象”按钮图标；x784/992,y480 选中卡角
   - add-bot-vps-creds-768-dark：x280,y360 图标；x448,y424 卡角
   - add-bot-subscription-280-dark：x32–136,y608 选中段的四个角，d≤3
   我仍判为渲染抖动，理由有三：
   - 768 与 1280 的模态在像素网格上完全重合（偏移正好 256px）。vps-1280-dark 里同一个图标、同一个卡角在 r1c 重拍和 ab-new 中都回到了 R0 态，所以 r1c 的 CSS 能渲染出 R0 的像素；
   - 差值只有 1–5 级灰度，只出现在曲线和图标上，直边一个像素都没变；
   - DIFF.md 记录的 A/B 计算样式对比显示，卡片、边框、圆角、颜色 0 差。
   如果下一轮想彻底关掉这条，可以在同一进程里把 b82482d 与 r1c 交替各拍 3 次，只拍这三张。

## SPEC §二（冻结资产）

- Bot 毛绒头像：侧栏头像只有待机帧差异，home-empty 与 sidebar-drawer 基本 0 差，看不到形状或配色变化。**OK**（头像矩阵由 `R1c/frozen` 负责，不在本次截图范围内）。
- 官方品牌图标（Bot 名前的厂商图标）：所有图里没有差异块落在品牌图标上。**OK**
- 产品名“Crane”：顶栏一致。**OK**

## SPEC §六 H

- 没有新增的溢出、遮挡、多余滚动条、错位、模糊，也没有暗色下看不见的元素，因为除上面四类外，其余像素与 R0 完全相同。
- R0 index.md 里记录的既有问题（抽屉压在模态后、窄屏标签换行、模态里命令芯片被挤压等）依旧存在。它们不是本轮引入的，也不在本轮范围内。**OK**
- 没有新增嵌套卡片或副标题。**OK**

## 问题清单

- blocker：无
- should-fix：无
- nit：
  1. **未覆盖**：唯一预期的变化（StreamingMessage 表格圆角 11→12px，`--radius-code`）在截图集里没有画面，本次无法用截图验证。建议补一个带 Markdown 表格和代码块的会话场景（亮/暗，1280 和 420），并加入 `tools/screens`，以后的轮次就能覆盖到。
  2. 在 vps-1440-dark、vps-768-dark、subscription-280-dark 三处，变体在 r1c 中 3/3 复现。理由如上，判为渲染抖动；如需排除，按上面的办法交替重拍。
  3. 截图集本身不稳定：相对时间文字、头像待机帧、随机预览头像都会变。建议拍摄时冻结时钟、固定预览种子、暂停待机动画，这样像素中性的轮次能做到真正的 0 差。
