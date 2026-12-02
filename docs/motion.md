# 角色动效（per-role motion）

每个角色的头像都会随它正在做的事轻轻动起来。动效只是辅助：状态永远同时以文字给出。

## 状态（7 态）
`idle` 待命 · `thinking` 正在思考 · `streaming` 正在书写 · `tool` 正在调用工具 · `approval` 等待你的批准 · `done` 已完成 · `error` 出错了。
来源：直播事件（`motionStateForEvent`）、会话行状态（`motionStateForRow`）、角色汇总（`roleMotionState`）、群组轮次（`roomMotionStates`）。未知状态一律按 `idle`。

## 预设（web/logic.js `MOTION_PRESETS`，服务端 `MOTION_PRESET_IDS` 与之一致）
| 预设 | 内置角色 | 特点 |
| --- | --- | --- |
| 鹤羽轻展 feather | companion | 工具调用时展羽，完成时落印 |
| 墨晕扩散 ink | designer | 思考、书写、工具都是墨晕细环 |
| 笔锋书写 brush | coder | 书写与工具时笔锋微倾 |
| 印章落下 seal | guard | 待命静止，完成时印章落下 |
| 卷轴徐展 scroll | writer | 书写时横向徐展 |
| 视频导演 director | video-director | 胶片细环缓转 |
| 静 still | — | 全部静止 |

每个内置角色的默认预设互不相同（review 检查）。角色可在编辑器里改选预设，或在「逐态自定义」里按状态覆盖关键帧（`motionStates`，11 个关键帧，见 `MOTION_KEYS`）。导入导出：Crane 卡（JSON）、Markdown front matter（`motion:`）、SillyTavern 卡（`data.extensions.crane.motion`）都保留。

## 约束
- 只动 `transform` 与 `opacity`；颜色只来自 theme.css 令牌（细环用 `--m-ring` 取 `--shiqing`/`--zhe`/`--ok`/`--err`）。
- `prefers-reduced-motion`、设置「角色动效 · 关闭」（`html[data-motion="off"]`）：全部静止，非 idle 状态细环常亮。
- 设置「精简」或弱设备（≤2 核 / ≤2 GB / Save-Data）：`html[data-motion-tier="lite"]`，只动细环。
- 隐藏标签页：`html[data-hidden]` 暂停全部动画。
- idle 呼吸只在单个头像（首页问候、编辑器预览）循环；同一列表最多 `MOTION_LIVE_MAX`（3）个头像持续动，其余静止亮环（`data-mcalm`）。
- `done` 2.4 s、`error` 6 s 后自动回落到 `idle`；同态重复设置不重启关键帧；细环透明度 .32 s 过渡。

## 无障碍
- 对话中状态变化写入 `#motionLive`（`role=status`、`aria-live=polite`），只在真正变化时播报。
- 侧栏行有文字标签，角色列表与角色卡写出「正在思考」等文字，编辑器预览旁有文字说明；预览状态芯片是可用方向键操作的单选组。

## 检查
`npm run review` 的「Every role has motion」覆盖：内置角色都有且各不相同的预设、每个预设 7 态齐全、所有关键帧存在且只动 transform/opacity、reduced-motion / 开关 / lite / 隐藏暂停规则存在、idle 无限动画只限单头像。

## Bot 模式中的形象（R17）
Bot 侧栏、对话头栏（80–112px）、空状态英雄头像和检查器默认使用官方「创建新 Bot」那种平面色块形象：13 种实心形状 + 11 种取样配色 + 两只白色胶囊眼睛。造型切换时预览会倾斜一下；改颜色只换填充。这是自研 Canvas 绘制，依据用户提供的屏幕录制逐帧对照，不引入 grokMotionEngine，也不是 R16 的鹤宝网格。自定义上传头像仍优先显示。`prefers-reduced-motion` 与动效关闭时停在静止的直立胶囊眼。
