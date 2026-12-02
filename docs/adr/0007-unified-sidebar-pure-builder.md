---
status: accepted
date: 2026-11-30
deciders: 用户（侧栏结构与顺序，2026-11-30 13:21–14:15，见 `/workspace/crane/decisions/user-decisions.md`）；Orchestrator（待 R2a 复审确认）；提出：Builder（R2a，TASKS R2-03 P0+P1）
---

# 0007 统一侧栏：纯函数拼合三份存储 + 共享分区 / 行组件；Bot 是与项目 / 群聊 / 最近同样式的第一个分区；不改存储、不引入依赖

## 背景与问题

R2a 之前左栏是两份列表上下拼接：Code 列表（`modes/agent/ProjectSidebar.tsx`，项目 / 会话 / 筛选 / 已归档）与 Bot 列表（`modes/bot/BotRosterSidebar.tsx`，大头像 Bot 行 + 群聊），经 `lib/nav-slots.ts` 的 portal 插进 `UnifiedShell`。用户在 2026-11-30 连续给出决定（P-01 细化）：

- 13:21 / 13:24–13:26：同一外壳，侧栏按 ChatGPT 的方式组织——「项目」（项目内放 Code 会话与 Bot 对话）+ 独立的「群聊」+「最近」；只借结构，不复制其视觉、文案、品牌。
- 13:49：界面上完全不分 Code / Bot，侧栏行统一为「对话」，按头像区分对象；**存储层仍分开**。
- 14:05 / 14:06 / 14:15：Bot 的位置与样式（见下节「决定的演变」）。

约束：存储键与磁盘格式不改名（硬规则）；毛绒头像与品牌图标为冻结资产（❄ 只用不改）；图标只用 reicon-react 经 `components/Icons.tsx`；UI 以 `/workspace/crane/mock/` 原型为目标；spec §五 依赖策略（按总复杂度 = 代码量 + 概念数 + 依赖数 + 迁移成本选最低）。

## 考虑的方案

| | ① 在两份旧列表上改样式 | ② 纯函数拼合 + 新侧栏组件（选中） | ③ 合并存储：服务端统一“对话”表 |
| --- | --- | --- | --- |
| 形态 | `ProjectSidebar` 与 `BotRosterSidebar` 各自调整分区和行样式，继续 portal 拼接 | `features/sidebar/model.ts` 的 `buildSidebar()`（纯函数）把 Code 会话、Bot 对话、群聊、项目拼成 Bot / 项目 / 群聊 / 最近；两个 workspace 经 `sources.ts`（zustand）发布只读快照与行操作；一个 `SidebarSection` + 一个 `SidebarRow` 供四个分区共用 | 新建服务端对话索引，迁移 Code 会话、Bot 会话、群聊三种记录 |
| 代码量 | 两个大文件（695 + 1841 行）各改一遍，行组件两份 | 新增 `features/sidebar/` 约 720 行（含 CSS 64）、`src/filing.ts` 23 行、`modes/bot/sidebar-actions.ts` 30 行；服务端只加可选字段 | 新存储 + 迁移脚本 + 三套读写改造，数千行 |
| 概念数 | Code / Bot 两套行、两套折叠、两套搜索仍在；“项目里放 Bot 对话”跨两个列表做不到 | 1 个列表模型（`SidebarEntry`，按 `kind + id` 指回来源，不合并记录）+ 1 种行 + 1 种区头 | 新增“对话”实体与迁移状态 |
| 依赖数 | 0 | 0 | 0（但需数据迁移） |
| 迁移成本 | 低，但无法满足 13:49「界面不分 Code / Bot」 | 中：外壳挂载新列表；旧列表只保留对话框、已归档 / 延后、Bot 管理，P4 删除；折叠状态沿用旧键 | 高，且违反“存储层仍分开”的用户决定 |

① 无法把 Bot 对话放进项目、也做不到“一种行”；③ 与 13:49 的决定（存储分开）冲突且成本最高。**选 ②（最简）。**

## 决定的演变（2026-11-30，以最后一次为准）

| 时间 | 用户原话 | 含义 | R2a 中的落地 |
| --- | --- | --- | --- |
| 14:05 | 「bot应该在项目上面吧」 | 顺序：新对话 / 搜索 → Bot → 项目 → 群聊 → 最近 | `0b135db`（14:05 之前开工）的初版是「项目 → 群聊 → 最近 → Bot 库」，Bot 只在底部管理区；顺序调整与 14:06 一并落在 `885efb3` |
| 14:06 | 「就是像orca一样」「单独给一排」 | Bot 在顶部单独一排**横向头像条**，点头像进对话，末尾「+」添加 | `885efb3`：横向毛绒头像条（状态点、roving tabindex、「+」），Bot 自己的对话不再进「最近」 |
| 14:15 | 「也跟项目群聊最近一样」「加个bot」 | **取代横向头像条**：Bot 做成与项目 / 群聊 / 最近同样式的分区（区头 Bot + 折叠 + 「+」），位于项目之上 | `bbf7a3f`：Bot 成为第一个分区，复用同一区头与行组件；「+」= 添加 Bot；管理列表改名「Bot 库」（折叠，在底部） |

最终结构：**Bot → 项目 → 群聊 → 最近**，四个分区同一区头、同一行；底部「Bot 库」（管理，默认折叠）与旧 Code 列表的残余（已归档 / 延后），二者在 P2 / P4 拆除。

## 决策

- **列表模型**（`model.ts`，纯函数，不持久化、不合并记录）：Bot 每个一行（置顶优先，其余按名册顺序）；项目按活动排序，内含其 Code 会话与 Bot 对话按时间混排；群聊单列；其余未归项目（或项目已删除）的对话进「最近」。Bot 自己的对话已在 Bot 分区有一行，只有被归入项目时才在项目里再出现一次。搜索在同一函数内过滤（`normalizeSearch` 与旧 Code 列表共用）。
- **数据来源**（`sources.ts`）：Code / Bot workspace 继续各自加载与拥有数据，只发布只读快照和自己能执行的行操作（置顶 / 移到项目 / 重命名 / 归档）；侧栏从不写任何一方的存储。depcruise 新规则 `ui-sidebar-no-modes`：`features/sidebar/` 不得 import `modes/`、`stream/`、`components/UnifiedShell.tsx`（arch-gate 测试固定）。
- **归档字段**（服务端）：Bot 会话与群聊增加**可选** `projectId` / `pinned`，群聊另有 `forkedFrom`（P3 写入）；校验器只有一份 `src/filing.ts` `applyFiling`，`bots.ts` / `rooms.ts` 共用。`projectId: null` / `pinned: false` 删除字段，从未用过这些字段的旧记录保持逐字节不变。Code 会话按工作目录归项目，菜单不提供“移到项目”。
- **折叠状态**沿用旧键（硬规则：不改名）：`crane_shell_collapsed`（`bot` = Bot、`code` = 项目、`room` = 群聊、`loose` = 最近（原「会话」）、新值 `library` = Bot 库），`crane_code_collapsed_projects` 原样读写。
- **行**：头像 / 官方图标 · 标题 · 状态点或相对时间 ·「…」菜单；毛绒头像在列表中静止（`still`，不为每行跑 idle 循环）。图标只经 `Icons.tsx`（新增 reicon `Library`）。
- **包体**：头像引擎（`CraneBotAvatar` + idleEngine + 内联 plush webp）与品牌解析器原本只在两个 workspace chunk 里；侧栏若静态 import 它们，首屏 `index-*.js` 由 66.42 kB 涨到 222.86 kB（gzip 23.37 → 111.19）。改为 `React.lazy` 按需加载（`RowFaces.tsx`），占位 `.crane-sb-hold` 与真实头像 / 图标同尺寸（20 / 14 / 16 / 12 px，圆形或圆角），行高不变；行菜单 `RowMenu` 首次打开时加载。结果 **78.78 kB（gzip 27.44）**；比 r1i 多出的 12.4 kB（gzip +4.1）是侧栏本身（`UnifiedSidebar` / `SidebarRow` / `model` / `SidebarSection` / `ui-state` / `sources` 等，source map 逐模块核对）。冻结资产文件未改动。无新依赖。

## 后果

- 好处：界面上只有“对话”一种行，四个分区一种区头；Code / Bot 存储与 HTTP 契约不变（只加可选字段）；侧栏可单测（纯函数 + 结构化输入，不依赖 workspace）。
- 过渡期代价（TASKS R2-03 P2–P4）：旧 `ProjectSidebar` 仍挂在外壳里提供对话框与已归档 / 延后，旧 `BotRosterSidebar` 作为「Bot 库」宿主；`AgentModeWorkspace` 为两边共用的处理器 +9 行（棘轮已记录，P4 回落）；旧 Code 列表的会话筛选已在复审修复轮恢复到新列表（`features/sidebar/filter.ts` / `SidebarFilter.tsx`，键 `crane_code_session_filter_v1` 与取值不改，新旧列表同值）；Code 行在合成数据下回落为通用图标（P2 按会话的 agent 解析官方图标）。
- 筛选语义（复审 2 S-1）：**状态筛选对所有行生效**（Code 会话、Bot 对话、群聊都按注意力状态筛，这是对旧语义的扩展：旧筛选只作用于 Code 列表，界面不再分 Code / Bot）；**环境筛选只作用于有环境的对象，即 Code 会话**，Bot 对话与群聊不受影响（旧筛选从不碰 Bot 列表，旧版存下的 `env` 升级后不能清空 Bot / 群聊区）。筛选或搜索时，没有结果的分区折叠为只剩区头。
- 有意视觉变化见 `/workspace/crane/shots/R2a/DIFF.md`（8 张左栏不同、6 张一致，主区无变化），与 mock 的差距逐条列在同一文件。
- arch：`raised` 新增 1 条（bots.ts +18、rooms.ts +7、server.ts +3、AgentModeWorkspace +9，逐项写明原因），同批 ProjectSidebar 706→695、BotRosterSidebar 1845→1841 下降。
- 测试：`test/r2a-sidebar-filing.test.ts`（4）、`test/arch-gate.test.ts` +1、`ui/src/__tests__/r2a-unified-sidebar.test.tsx`（18）、`r2a-sidebar-lazy-leads.test.tsx`（2）。
