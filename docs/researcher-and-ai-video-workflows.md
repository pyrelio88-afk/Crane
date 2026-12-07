# 研究员审查与 AI 视频制作工作流研究 / 实施状态

**更新记录 · 2026-11-18 · 状态：已落地 InkoAI 12 工具 AI 视频工作流、Zotero 本地连接器与 Claude Science 五元组 Provenance、Guard `.crane-quarantine` 可恢复隔离区、角色继承与会话分叉；桌面端安装包与完整测试通过验证**

本文件区分设计参考与 Crane 已落地实现：
1. **视频制作工作流（12 个 `video_*` 工具 + `src/video-media.ts` + InkoAI NLE Studio）**：已实现 `video_project`、`video_plan`、`video_autopilot`、`video_generate_image`、`video_edit_image`、`video_generate_clip`、`video_generate_audio`、`video_job_status`、`video_edit`、`video_optimize`、`video_review`、`video_export`；支持一句话自动规划、角色一致性锚点、多镜头装配、SRT/WebVTT 字幕、人声+BGM 闪避混音、EBU R128 `-16 LUFS` 响度均衡、`+faststart` 优化、强制人工审阅与多产物导出；`roles/video-director.json` 按需求刻意留空角色卡/头像（`"tags": ["video", "card-placeholder"]`）。
2. **学者（Researcher / Writer）与可复现 Provenance**：除了 `evidence_add` / `evidence_list` / `evidence_check` 哈希引文账本外，已新增只读本地 Zotero Desktop 回环连接器与 `.bib`/`.csl.json` 检索工具 `zotero_search`，以及导出五元组（消息、工作区代码哈希、执行日志、去敏环境、evidence 完整性复核）的 `provenance_export`。
3. **守卫（Guard）与可恢复隔离区**：在只读 `workspace_scan` 和受控 `system_health` 基础上，新增受 `write` 审批门禁保护的 `workspace_quarantine`（`scan` / `quarantine` / `list` / `restore`），将研发残余移入 `.crane-quarantine/<batchId>` 并以 SHA-256 校验原位恢复；绝不做删除或进攻性破甲操作。
4. **Magpie 用量无损导入 & 多号池调度兼容**：支持一次性无损导入本机 Magpie `usage.jsonl`（手动触发，可增量/全量，成本按 Crane 价格表计算，不调用 magpie CLI、不定时同步）；新增 `hark2api`、`muse-local`、`new-api` 预设、`weight`/`cheap`/`expiring` 策略、`rateWindows` 时段折扣、BotHub 1:1 固定代理池、New API `modelMap` + 连续失败自动禁用与 CC Switch 隔离 CLI 导入脚本。

## 决策摘要

1. **研究员机制：沿用 Crane 已有的安全边界，补足独立审查和可复现 artifact。** 可借鉴 Claude Science 的 provenance + background reviewer 模式，但不声称能取得或复用 Claude Science 的私有 Skills/MCP。研究产物应留下可复查来源、原始输入、代码、运行环境、版本和检查过程。独立审查器对逐项主张检查证据、反证、过期和不确定性；证据摘录/哈希本身不等于语义证明。
2. **视频流程：以 OpenMotion 当前公开的可编辑项目/MCP/Studio/模型网关/渲染验证架构作为主要参考；不直接 vendoring 或复制整仓。** 将它作为可选、版本锁定、独立评估的接口对象；Node 运行时、渲染工具链、assets/template/模型授权分别审计。可并行考察更轻的自有项目格式，不把项目绑定在单个 Agent 或 MCP 命名上。
3. **已接入的官方后端候选：Alibaba DashScope Wan。** Crane 自有 Node adapter 使用 `wan2.6-t2i` / `wan2.6-image` 异步图片任务及 `wan2.7-t2v` / `wan2.7-i2v` 视频任务，通过角色自己的 `qwen-cn` 或 `qwen-intl` DashScope API-key preset 解析密钥；不会将 key 返回给模型或移动端。新增 fake-provider 测试覆盖任务持久化、图生视频、媒体下载、审核/审批和导出。未发生真实付费调用，具体区域、模型可用性、定价、输出权利和 API payload 仍须对真实账户验收。Crane 未把官方 SDK 源码 vendoring 进来。
4. **无限画布与时间线必须是两种界面、共享一个版本化项目。** Excalidraw 是当前最合适的 MIT 策划/分镜白板起点；它不提供多轨剪辑。时间线要由独立的媒体/渲染引擎负责。最终可迁移数据格式归 Crane 所有。
5. **不使用独立 Magpie，也不把 Magpie 作为视频/客户端/账号池缺口的依赖方案。** 目前仓库中的 ChatGPT 有 Crane 原生、按官方公开流程实现的 SIWC 登录；旧的 `src/subscriptions.ts` Magpie CLI 订阅桥已删除，Crane 不再调用外部 `magpie` 可执行文件，Magpie 只支持一次性直接导入。其余订阅应改为 Crane 内按供应商拆分的官方授权/请求适配器。未经供应商公开授权的协议、CLI client id 或私有 token 不应仿冒；逐家核实允许的 OAuth/API、能力、额度接口后实现并测试。不能在 README 宣称所有订阅服务均已原生支持。
6. **当前有首个 Crane 自有视频角色，但不是完整剪辑工作站。** `roles/video-director.json` 覆盖研究/知识工具、分镜、生成、任务轮询、审核与发布交接；`web/video.html` 提供配对设备可用的本地项目预览/人工批准页。真实 provider/手机预览验收、编辑 timeline 与实际 multi-clip render 仍是后续工作。角色卡要求对付费生成先取得用户确认，不会把生成结果冒称为已发布。

## 研究员：Skills、MCP 与审查机制

### Claude Science 能借鉴什么

Claude Science 官方介绍强调：本机研究和分析环境、领域技能、与获授权数据系统连接、可追溯/可复现的版本化产物，以及在结果展示前运行的后台 reviewer。artifact 中包括代码、环境与说明，reviewer 用来标记无法追溯到证据的主张。官方生命科学资料也列出 Benchling、10x Genomics、PubMed、Synapse、ToolUniverse 等连接例子。

这些是产品能力与流程模式，不是可直接移植的内部实现。产品页并未公开足够的 Claude Science 内部 skills/MCP 代码、review 模型或运行接口。不要从描述推断我们能访问其内部组件，也不要把已列出的第三方 MCP 服务都当作 Crane 已集成。

参考：
- [Claude Science 产品介绍](https://claude.com/product/claude-science)
- [Claude Science 使用说明](https://support.claude.com/en/articles/16563838-get-started-with-claude-science)
- [Claude for Life Sciences 连接器说明](https://support.claude.com/en/articles/12614768-getting-started-with-claude-for-life-sciences)

### Crane 当前可复用的机制与边界

Crane 已有若干有价值的基础：

- `src/skills.ts`：Agent Skills 渐进披露；角色/全局 skills 分层扫描；记录 SHA-256，内容变化会标记；`allowed-tools` 只能收窄、不能授予权限。
- `src/mcp.ts`：MCP server 工具默认 `ask`；工具注解默认不可信；工具描述变化可通过 pin/hash 阻断并要求用户重新批准。角色 `network.mode=none` 时 MCP 被禁用。
- `src/tools/evidence.ts`：证据台账记录来源、取回时间、内容和摘录 hash；本地文件可重读比对，URL 证据不会在 check 时静默重抓。工具明确声明不做事实正确性、语义蕴含或 NLI 判定。
- `src/tools/delegate.ts` 与引擎委派：可让独立角色在隔离会话中执行聚焦子任务；但“第二个模型读一遍”不自动成为可靠审查，必须有固定检查清单、结构化结果与缺陷关闭记录。
- 影子 Git 检查点与事件日志：可作为产物修订与工具调用历史的基础，但还需把研究输入/环境/来源 manifest 固定绑定到一个 artifact 版本。

MCP 客户端目前不实现 resources/prompts/OAuth 等能力（README 当前也将其列为未支持）。OpenMotion 把指南作为 MCP resources 暴露的做法不能直接假定在 Crane 中可用；可先通过经审查、锁定 hash 的本地 Agent Skill/参考文件交付，MCP resources 支持应作为独立功能设计和测试。

### 推荐的研究 artifact 和 reviewer 契约

研究产物不要只有最终 Markdown。建议每个 artifact 版本保留：

```text
artifact/
  report.md                 # 面向人的结论；每个事实主张带稳定 evidence id
  claims.json               # claim / evidence refs / 状态 / reviewer disposition
  evidence.json             # 来源 URI、时间、内容哈希、摘录、抓取器/格式版本
  inputs/                   # 用户给的文件指纹或受控副本（按隐私设置）
  code/                     # 生成数据、图表、统计结论的脚本和参数
  environment.lock          # runtime / package / model / prompt / tool manifest
  run.jsonl                 # tool/action、时间、结果、退出码和产物 hash
  review.json               # reviewer 版本、逐项检查、未解决问题、批准状态
  manifest.json             # artifact schema version、上游版本、文件 hashes
```

所有 token、API key、OAuth token、浏览器 cookie、敏感 URL 参数必须排除。私有数据可以只记录内容指纹和本机相对路径，不要求复制到 artifact。公开输出需明确哪些文件会被导出。

Reviewer 建议分为以下互补层，而不是一个“AI 自我检查”按钮：

1. **确定性校验**：JSON Schema、来源链接/文件可达性、引用摘录精确匹配、代码退出码、数据单位/范围、图表和导出文件完整性。明确哪些已通过、哪些不支持自动验证。
2. **主张—证据覆盖审查**：逐条检查 claim 是否有匹配的一手/权威来源、来源是否支持同一范围/时间/群体，是否依赖过期、二手或互相复制来源；标为 supported / partial / conflicting / unsupported / stale / not checked，不只给总分。
3. **独立批判复核**：新上下文/不同角色阅读报告、来源和检查清单，找反例、混淆变量、因果过度推断、错误单位、遗漏限制、选择性引用、与用户问题偏离。尽可能不把原作者的“自评”作为证明。
4. **缺陷闭环**：每项发现绑定 claim/evidence id，用户或主研究角色决定修订/保留/驳回并写理由；修订后对受影响项重跑检查，原审查记录保留。高风险结论仍需人工专业审核。
5. **呈现门**：存在关键 unsupported/conflicting 项、脚本失败、输入与产物 hash 不一致、敏感数据意外进入输出时，阻断“已验证/最终”标签；允许导出草稿，但必须把状态说清楚。

Crane `evidence_check` 现在做的是**引用存在性/精确摘录**与本地源内容变化核对，不做 claim entailment 或事实正确性。未来 reviewer 不能把它包装成语义“验证通过”。语义模型审查也应作为发现风险的辅助信号，而非真理判定器。

## AI 视频创作：目标端到端流程

### 用户体验的完整闭环

1. **项目简报**：目标平台、受众、时长、画幅、语气、品牌约束、禁用素材、目标动作、预算与版权/授权要求。检出缺项时先澄清。
2. **资料和事实研究**：收集并标记可引用事实、允许使用的素材来源、品牌资产和参考视频；事实句与展示素材分别登记权利/证据。
3. **创意提案**：给出多个故事方向、成本/时间估算、可用生成模型与限制。用户批准一个方向后才进入付费生成。
4. **脚本/分镜/镜头表**：将旁白与画面拆成 scene/shot，含时长、构图、动作、对白、来源、生成提示词、镜头衔接、字幕、安全区和连续性参考。无限画布呈现 story flow；时间线用精确帧/时码编辑。
5. **素材制作**：文生图、图生图、图生视频、文生视频、用户素材镜头、语音/配乐/音效、字幕；每项产生候选而非覆盖原资产。提示词、模型、provider、seed/参数、耗时、费用、输入引用和输出 hash 都绑定 generation job。
6. **素材筛选/一致性**：按场景接触表预览候选，用户逐镜头选用；角色/场景/产品有可复用 reference pack，记录角色、镜头、服装/道具、光线、画面风格，发现跨镜头偏差。
7. **可编辑剪辑**：时间线含主视频、叠加、字幕、旁白、音乐/音效轨；保持原始素材和非破坏编辑，剪辑/裁切/转场/混音/色彩/速度/关键帧能单独改动。画布批注/镜头卡与时间线片段以稳定 scene/shot id 相连。
8. **预览与审查**：播放器支持任意时间预览、逐帧/波形/字幕；审查画面跳黑/闪烁/遮挡/不一致、标题安全区、品牌文字、事实主张、字幕时间/可读性、对白清晰度、响度/峰值、节奏/时长。模型审查为辅助，不自动取代人眼和听觉。
9. **用户批准**：脚本/分镜/素材/粗剪/最终导出按项目权限做显式 gate；模型调用或批量替换需提供成本预估、差异和回滚点。
10. **导出/追溯**：导出可编辑项目源、媒体和授权/来源清单、字幕 SRT/VTT、音轨/混音、预览 MP4 与最终 MP4；校验编码、分辨率、帧率、时长、音轨、字幕和文件 hash；输出 manifest 指向精确时间线和所有依赖版本。

### 推荐的项目数据边界

- Crane Core owns project identity, permissions, project version, provenance manifest, approval state, provider secrets, and job lifecycle.
- Editor/runtime adapter owns its own editable composition/timeline document. Keep its schema behind a `VideoEditorAdapter`; do not make the editor's internal state the only source of truth.
- Media assets are immutable, content-addressed files with metadata and original/derived relation. A generated candidate becomes timeline media only after explicit selection.
- Generation jobs are idempotent/resumable records: provider, model, request fingerprint, input asset hashes, estimated/settled cost, remote job id, status and output hashes. Never silently resubmit a paid request if outcome is unknown.
- Storyboard canvas and timeline share project/scene/shot IDs and revisions, but are different editor surfaces. Canvas is for spatial ideation and comments; timeline is for time, tracks, frame accuracy, audio and render.
- Export is reproducible against a frozen project version. If source assets or composition change, it is a new render, not a mutation of previous output.

### Model/media interfaces

Use provider adapters with explicit capability declarations rather than a generic “AI” boolean:

```text
image: text-to-image | image-edit | inpaint | outpaint | control/reference
video: text-to-video | image-to-video | first/last-frame | reference-video
speech: TTS | voice-clone (separately consent-gated) | transcription | alignment
sound: music | effects | separation | mix/master
render: HTML/motion graphics | footage edit | subtitles | proxy/transcode
```

Each adapter has credential scope, data residency, input limits, price estimate, timeout/cancel/resume semantics, model terms, output rights info and failure modes. Local ComfyUI can be an opt-in provider endpoint, not a required static link: its queue/job/history API and custom nodes vary, model/node weights have separate licenses, and the ComfyUI application is GPL-3.0. Keep it isolated from Crane's permissive-licensed core unless legal and product review approves a distribution model.

## 开源项目成熟度、接口与许可证

**核验方法**：2026-11-17 通过官方 GitHub README/LICENSE/API 文档检查仓库说明与当前公开接口。除明确写出的文件/接口外，没有在本环境完整 clone、build、run、导出或做端到端验收；README 宣传与自述的“支持”不等于 Crane 已验证的生产能力。项目活跃度会变，实施时必须锁定 release/commit 并复核。

| 项目 | 已核实的仓库事实 / 可借鉴接口 | 现实限制 / 许可 | Crane 建议 |
|---|---|---|---|
| [OpenMotion](https://github.com/nexu-io/openmotion) | Apache-2.0；README 描述本地 Node/TS 服务、React Studio、Motion.md、Skills、MCP、HTML/CSS/JS/GSAP 可编辑项目、素材/版本、BYOK 图像/视频/音乐/TTS provider gateway、Chromium/Puppeteer + FFmpeg/FFprobe 渲染与导出校验。当前公开 MCP 契约文档描述 16 个名称（含兼容别名）：模板查找/查看、项目 CRUD/编辑/预览、媒体生成/导入、资产、打包/管理、导出/版本恢复/取消等；同一 Studio 与 Agent 工具操作同一项目版本，写操作带 revision 检查，导出冻结启动时版本。五个核心 skill 入口覆盖导演、制作、模板改编、参考复刻、模板复用。 | 主 README 要求 Node 26.11.1，并需 Chromium 与 FFmpeg；与 Crane 的 Node >=22.6 不同，应 sidecar 或测试具体兼容版本，不能无缝假设共享 runtime。2026-11-17 的 MCP 契约文档描述的候选包 `0.6.3` 标注尚未发布；README 里公开工具数和 alias 说明版本化，会变化。当前查看的是 main 而非锁定 release；第三方依赖、模板、字体、媒体、模型及 provider 各自有许可证。README 标记的 publishing/平台反馈/知识回流为 Coming，不能算现有功能。未运行验收。 | **主参考 / 首选评估对象**，但先对固定 commit 做安装、双向编辑、媒体生成、断线恢复、成本/取消、预览、渲染校验和 Windows/macOS/Linux 评测；接口以锁定版注册表/manifest 为准。不要复制整个仓库，也不宣称已集成。 |
| [OpenCut-app/OpenCut](https://github.com/OpenCut-app/OpenCut) | MIT；官方 README 明确主仓库正在从头重写。公开列出 Editor API、插件、桌面/移动/浏览器、MCP、headless automation 为“What's coming”。 | 不能把路线图当现有接口。经典版在 [opencut-classic](https://github.com/OpenCut-app/opencut-classic)，官方称已归档、不再维护。 | 暂不依赖重写版；等 API/MCP/headless 在可固定版本中真实可用并通过集成测试再评估。 |
| [clawnify/OpenCut](https://github.com/clawnify/OpenCut) | 与 OpenCut-app 项目不同；MIT app + Apache-2.0 HyperFrames。当前 README/agent.md 给出 composition、assets、renders REST API，以及 footage EDL 项目 API（`/api/projects`, `/autocut`, `/export`, `/api/exports`）；可读 HTML composition 与 timeline，EDL 是 JSON，validation 返回 JSON Pointer。 | 当前说明素材上传到 Media library，部署为 Clawnify app，渲染由 Clawnify managed render service 执行；“无本地工具链”以其托管 render service 为前提，不满足直接自托管渲染。仓库无 releases，README 与编辑内容截至 2026-11-17 仍在快速变化（MIT LICENSE 在当天才增加）；未独立验证可脱离 Clawnify 部署。 | 可作为**API/EDL schema 参考**；不当成熟自托管底座。将来若做 adapter，先证明可在本机/VPS 无 Clawnify 账户完成保存/预览/导出，且明确网络与资产外传行为。 |
| [Excalidraw](https://github.com/excalidraw/excalidraw) | MIT；成熟可嵌 React 白板和 JSON scene，几何图形、箭头、手绘线、图像、缩放/撤销、PNG/SVG 导出，已有大量真实产品集成。 | 通用无限白板，不是 timeline、视频合成器或版本化项目管理。Excalidraw scene JSON 与媒体/镜头数据需要 Crane 自己组织、保存和迁移。 | **首选策划/分镜画布候选**；用 adapter + 自有 scene metadata，试做素材卡片、shot id、评论、项目版本保存/恢复和媒体引用；不要把它包装成剪辑器。 |
| [BlockSuite](https://github.com/toeverything/blocksuite) | MPL-2.0；Web Components 编辑器框架，`EdgelessEditor` + `PageEditor`，基于 Yjs 的协作/时间旅行基础设施；可组合自定义 blocks。 | 官方 README 自述仍处 early stage、组件和扩展能力持续调整；与单一白板相比是较完整的文档/协作框架，整合面较大。MPL-2.0 有文件级 copyleft 与通知要求，接入前逐文件审查。 | 作为未来需要文档+白板+多人协作时的候选；当前不优先于 Excalidraw 的小步试点。 |
| [tldraw](https://github.com/tldraw/tldraw/blob/main/LICENSE.md) | 功能完整的无限画布 SDK。 | 当前官方 License 禁止未获授权的 production use，并含 license-key/telemetry 技术条款；不是 OSI 开源许可，需取得相应商业许可。 | 不作为 Crane 开源底座默认方案，除非明确获得并预算商业许可。 |
| [OpenMontage](https://github.com/OpenMontageInc/OpenMontage)（原仓库地址有 `calesthio/OpenMontage`，现需按官方跳转的 canonical 仓库核对） | 当前官方 README 描述 pipeline manifest + skills + 工具、JSON checkpoints/decision logs、分阶段人工批准、Backlot storyboard、生成素材审批、pre-compose 门和渲染后 ffprobe/frame/audio/subtitle 检查；可学习“审批是状态机而不是 prompt 建议”。 | AGPL-3.0（网络运行修改版本有源代码提供义务）。官方 README 的工具数/技能数属于项目自述且快速变化；自审也不等于客观艺术质量证明。没有在此处构建或运行。 | 借鉴质量门、阶段 checkpoint、费用/生成记录和人工 gate 的结构，不直接合并 AGPL 源码到 Crane。若将来要使用，做独立 sidecar / 进程边界及律师审核。 |
| [ComfyUI](https://github.com/Comfy-Org/ComfyUI) | GPL-3.0；自托管节点式生成 UI/API，可用于图像、视频、音频 workflow，用户可在本机或自有 GPU 服务运行。 | 核心软件是 GPL-3.0；custom nodes、模型/权重、LoRA、workflow、插件各自许可证不同。节点 API/自定义节点兼容性需按具体版本测试。 | 作为用户**可选外部生成后端**，由 Crane 的 provider adapter 调用明确允许的 HTTP API；不内置依赖，不随软件默认安装，不把模型权重纳入 Crane。 |
| [Vanta](https://github.com/itsjwill/vanta) | README 声明 MIT，基于 Remotion，号称组合多项目的视频生成/剪辑/音频能力。 | 仓库 README 有“integrations”与未来 stub 的混合描述，宣传数量不能证明具体功能可端到端运行；Remotion 自身在当前 `LICENSE.md` 对不同规模营利组织另有公司许可门槛。所组合依赖/模型/权重需逐项核对。未构建。 | 不作为主工作流；可单项查代码/接口，不能据 README 将其描述为商业可用且全功能的免费套件。 |

### 关于 OpenMotion 的版本锁定要求

截至 2026-11-17，主 README 在更新，具体 MCP tool alias/count 由 version/manifest 决定。至少应在集成前固定 Git commit 或 release tag，读取 MCP `tools/list`、工具 schema、项目 revision/cancel/export 状态机与 package manifests；写一个独立 contract test suite 覆盖每项真实接口。不能硬编码“工具数量”，也不能从技能文件数推断工具能力。

任何第三方模板或媒体都必须额外审查许可。OpenMotion 应用本身 Apache-2.0 不会自动给素材库、字体、生成模型或第三方 API 输出许可。

## 无限画布与剪辑时间线的组合建议

建议视觉结构是：

```text
Project (Crane-owned identity/version/provenance)
  ├── Brief + references + brand/safety rules
  ├── Storyboard canvas (Excalidraw candidate)
  │     └── cards reference stable sceneId/shotId and media hashes
  ├── Timeline document (VideoEditorAdapter; OpenMotion or a Crane-owned schema)
  │     └── tracks/clips/audio/subtitles/transitions/parameters
  ├── Asset registry (immutable originals + derived variants)
  ├── Generation jobs (provider/model/prompt/input hashes/cost/status)
  ├── Approvals/review findings/checkpoints
  └── Exports (manifest + media + captions + source + verification report)
```

画布/时间线任何编辑都应写入同一个 project version graph，而不是靠拷贝 prompt/手工文件名同步；UI 的 canvas node 需要明确镜头 ID，timeline clip 需要指回同一个镜头和媒体版本。画布评论可以定位 scene/shot 或区间 `[start,end)`，时间线错误定位可以反向高亮画布对应卡。

## 实施顺序建议（不创建角色卡）

1. **先定数据契约**：`VideoProject`/asset/generation job/approval/review/export manifest schema 与迁移策略；定清楚机密字段和导出排除项。
2. **竖切片工作台**：导入一张参考图 + 一段用户视频/音频，创建 storyboard、手工 EDL/时间线，预览、字幕、导出 MP4 + manifest；全部不调用付费模型。
3. **画布与保存**：嵌 Excalidraw 做 canvas prototype，验证本机和 VPS、JSON 保存/恢复、素材链接、长画布性能、移动端触控；保持时间线单独实现/适配。
4. **渲染适配器**：先集成一个可本地或用户自有 VPS 安装、可许可的渲染后端；开发时间线合同测试及 media fixture，跑完整 render/probe。OpenMotion 先单独 POC，不直接并入。
5. **生成适配器**：先接用户显式配置的一个文本/图像 provider、一个视频 provider、一个 TTS/转录 provider；提供 dry-run/费用估算、审批、取消/续跑、不可重试提醒。逐 provider 核实官方 endpoint、API key/OAuth scope、数据留存、输出权利与费率。
6. **审查和质量门**：确定性校验 + 单独 reviewer + 人工 gate；回归样例要包含坏字幕、黑帧、静音/削波、时长/画幅错、素材越权、来源不明和模型错误。
7. **安全和发行**：所有文件操作局限于用户授权项目目录；不执行用户素材中的脚本；对 HTML 渲染隔离/禁网，MCP 和 provider 工具最小权限；VPS 生成访问通过用户自己的 HTTPS/VPN，不要求 Crane 云账户/中继。
8. **最后再考虑角色卡**：只有稳定流程、工具、评测集和稳定导出后才给用户创建角色模板。当前明确不做。

## 仓库当前实施边界（已核实）

- **AI 视频工作室（InkoAI 闭环）**：已实现 12 个 `video_*` 工具与 `src/video-media.ts` 媒体管线（一句话策划、角色锚点、异步 Wan 生成、多轨自动装配、SRT/WebVTT 字幕、人声+BGM 闪避混音、`-16 LUFS` 响度均衡、`+faststart` 优化、强制人工审阅与五文件导出包）。测试环境的无 FFmpeg 场景走纯 TS 回退渲染，有 `ffmpeg` 时启用完整 H.264/AAC 转码与滤波。
- **视频角色卡留空**：`roles/video-director.json` 刻意留空头像与人设卡文本（`"tags": ["video", "card-placeholder"]`），不预制审美角色卡模板；流程约束由 `src/engine.ts` 动态注入。
- **学者与守卫增强**：`writer` 新增只读回环 `zotero_search`（127.0.0.1:23119 + `.bib`/`.csl.json`）及五元组 `provenance_export`；`guard` 新增需 `write` 审批的 `workspace_quarantine`（`.crane-quarantine` + SHA-256 `restore`）。
- **外部前提**：真实付费生成仍依赖用户自己的 DashScope/号池 Key；本地没有独立 `ffmpeg`/`zotero` 进程时自动降级到纯 TS 兜底与工作区 `.bib` 解析。

## 核验来源

- [Claude Science](https://claude.com/product/claude-science) · [官方使用文档](https://support.claude.com/en/articles/16563838-get-started-with-claude-science)
- [OpenMotion README](https://github.com/nexu-io/openmotion/blob/main/README.md) · [公开 MCP 工具契约](https://github.com/nexu-io/openmotion/blob/main/docs/mcp-phase1-tools.md)（官方文档页面显示 2026-11-17 更新，文内候选包版本尚未发布）· [许可证](https://github.com/nexu-io/openmotion/blob/main/LICENSE)
- [OpenCut-app/OpenCut](https://github.com/OpenCut-app/OpenCut) · [归档 classic](https://github.com/OpenCut-app/opencut-classic)
- [clawnify/OpenCut README/agent contract](https://github.com/clawnify/OpenCut/blob/main/agent.md) · [许可证](https://github.com/clawnify/OpenCut/blob/main/LICENSE)
- [Excalidraw](https://github.com/excalidraw/excalidraw) · [MIT](https://github.com/excalidraw/excalidraw/blob/master/LICENSE)
- [BlockSuite](https://github.com/toeverything/blocksuite) · [MPL-2.0](https://github.com/toeverything/blocksuite/blob/main/LICENSE)
- [tldraw 当前 LICENSE](https://github.com/tldraw/tldraw/blob/main/LICENSE.md)
- [OpenMontage canonical repo](https://github.com/OpenMontageInc/OpenMontage) · [AGPL-3.0](https://github.com/OpenMontageInc/OpenMontage/blob/main/LICENSE)
- [ComfyUI](https://github.com/Comfy-Org/ComfyUI) · [GPL-3.0](https://github.com/Comfy-Org/ComfyUI/blob/master/LICENSE)
- [Alibaba DashScope official Node.js SDK](https://github.com/dashscope/dashscope-sdk-nodejs) · [official Python SDK](https://github.com/dashscope/dashscope-sdk-python) (Wan 2.7 text-to-video example, async job API; both repositories declare Apache-2.0). Reviewed as protocol/product research only; no source code copied.
- [Vanta README](https://github.com/itsjwill/vanta) · [Remotion license](https://github.com/remotion-dev/remotion/blob/main/LICENSE.md)
