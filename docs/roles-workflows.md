# 各角色工作流与客观门禁

每个角色是独立的 Agent。下面是本批落地的积木（都是纯函数，有测试），以及每个角色该怎么用。依据见「Crane 各角色 Agent 优化方案」文档。

## 所有角色共用

| 积木 | 文件 | 作用 |
| --- | --- | --- |
| compactOutput | src/context.ts | 工具输出交给模型前去颜色码、进度条、重复行，pytest / node test / git / npm / tsc 专用过滤，结果永不变长 |
| spillOutput | src/context.ts | 按 UTF-8 字节限长；失败输出只留错误窗口加末尾 12 行；截断标出省略的行号和取回方法 |
| extractConstraints / droppedConstraints | src/context.ts | 用户的硬性要求原话保留，压缩后逐字重注入，并统计摘要丢了几条 |
| SUMMARY_SYSTEM | src/context.ts | 压缩摘要按四个小节：进度与决策、约束与偏好、未完成与下一步、关键数据 |
| workspaceSnapshot | src/context.ts | 会话开始 ≤1.5KB 工作区速览，放首条用户消息，不破坏缓存 |
| driftScore | src/roles/drift.ts | 身份漂移探针：中文作答、不用 emoji、必须 / 禁止提到的词 |
| rankByCache | src/usage.ts | 按实测缓存命中率给模型排序 |

## 视频导演（src/roles/video.ts）

脚本 → `validateShots` 校验分镜 → 锁参考图 → 生成配音 → `alignDurations` 按配音时长改镜头时长 → `estimateVideoCost` 估费（超上限停下问）→ 关键帧 → 图生视频 → 合成 → `qaReport` 成片质检 + `subtitleIssues` 字幕检查 → 交付。

## 设计师（src/roles/design.ts）

按 DESIGN.md / tokens.css 出稿 → `tokenLint` 查硬编码颜色和尺寸 → `contrastRatio` / `contrastOk` 查对比度（正文 ≥4.5，大字 ≥3）→ 两个视口截图 → 用户选方向。

## 研究员（src/roles/research.ts）

`parseReferences` 抽 DOI / arXiv → 查库后用 `citationVerdict` 判通过 / 警告 / 失败 → `uncitedClaims` 查结论性句子是否带引用（未引用 >10% 失败）→ `numberConflicts` / `sharesSumOk` 查数字一致。

## 程序员（src/roles/coder.ts）

编辑后跑项目适用的 lint / 类型 / 测试 → 失败按 `shouldRetryFix` 最多修 3 轮、原地打转即停 → `stopGate` 适用项全过且退出码真实才算完成 → `testOnlyChange` 拦「只改测试就变绿」。

带预加载参数的独立 Node 测试（如 `node --import=./setup.mjs --test docs/content.mjs`）按实际退出码记入测试。只编辑普通 `README.md` 后，若 `npm test` 已通过、聚合脚本只是它的无钩子别名，别名本身不再额外要求 lint 和类型检查。有独立配置、明确要求、其他写入或不确定时，仍按原门禁处理。

## 已接入实际运行（R440–R469）

| 接入点 | 怎么生效 |
| --- | --- |
| 角色检查工具 | `src/tools/roles.ts`：video_check_shots / video_align_durations / video_estimate_cost / video_qa / video_subtitle_check，design_token_lint / design_contrast，research_refs / research_lookup / research_claims。只读（research_lookup 联网），路径限定工作区。`*` 不含它们，角色在 tools 里点名才加载 |
| 内置角色 | 码匠 `gate: "coder"`；设计师、视频导演、写作角色各自带上对应检查工具（roles/*.json） |
| 收工门禁 | `gate: "coder"` 的角色：运行时记录 bash 里的 lint / 类型 / 测试命令与退出码，`npm run review` 一次算三项；任何写入后旧结果作废；想结束时不全过就把问题交回继续修，最多 3 次、原地打转即停；只改测试就变绿要说明；通过时记一条状态 |
| 工作区速览 | 会话第一条用户消息记录时采集（git、两层目录、脚本，≤1.5KB），只拼进给模型的内容，不进系统提示 |
| 漂移探针 | 每次最终回复按角色 `identity` 规则（默认中文、无 emoji）打分，不过记状态 |
