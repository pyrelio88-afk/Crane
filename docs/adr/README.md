# 架构决策记录（ADR）

格式：[MADR](https://adr.github.io/madr/)。文件名 `NNNN-短横线标题.md`，编号递增、不复用。

规则（spec §五 依赖策略、§七 第 3 步）
- 每个任务的方案比较（2–3 个方案、按“总复杂度”= 代码量 + 概念数 + 依赖数 + 迁移成本选最低）写成一条 ADR。
- 每引入一个依赖（Radix primitives、cmdk、sonner、react-resizable-panels、dependency-cruiser、knip、madge、xterm 插件等）必须一条 ADR：替换了哪些旧实现、包体增量（KB）、同批删除的代码。
- 状态：proposed → accepted / rejected / deprecated / superseded by NNNN。
- 被取代的 ADR 不删除，只改状态并链接新 ADR。

| 编号 | 标题 | 状态 |
| --- | --- | --- |
| 0000 | 记录架构决策 | accepted |
| 0001 | 依赖方向规则用 dependency-cruiser | accepted |
| 0002 | 循环依赖用 madge、死代码用 knip | accepted |
| 0003 | 冻结资产截图测试用 Playwright（仅开发门禁） | accepted |
| 0004 | arch 门禁接入 npm run lint；test:frozen 为单独的第七项 | accepted |
| 0005 | Button / IconButton 原语：轻量组件 + variant 映射，不引入 Radix Slot | accepted |
| 0006 | 注意力枚举 + StatusDot / Badge / Skeleton / EmptyState：轻量组件 + 每原语一个 CSS 文件；不建 ScrollArea，不引入依赖 | accepted |
| 0007 | 统一侧栏：纯函数拼合三份存储 + 共享分区 / 行组件；Bot 分区同样式在项目之上；不改存储、不引入依赖 | accepted |
| 0008 | 服务端边界 I：纯类型下沉到叶子 src/types/* + 窄端口；src 分层由 dependency-cruiser 强制；原子写与产品 UA 各归一处；对外契约测试先行 | accepted |
| 0009 | 浮层原语（Popover / Menu+Submenu / Dialog / Sheet + 层栈）：自写，不引入 Radix（三件 +107.4 kB min / +35.0 kB gzip） | proposed |
| 0010 | 原生 Bot 回合的终态与模型上下文：会话日志写剔出上下文标记、清空写截断标记、转写按 requestId 记行 | accepted |
