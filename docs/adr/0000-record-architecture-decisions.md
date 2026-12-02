---
status: accepted
date: 2026-11-29
deciders: Orchestrator（R0）
---

# 0000 记录架构决策

## 背景与问题

Crane 的 UI 重构与架构降熵分多轮由不同 Builder 在全新上下文中实施，再由独立 Reviewer 审查。若决策只存在于对话或提交信息中，后续轮次无法知道“为什么这样做”，会重复争论或无意中推翻既有决定。

## 决策驱动

- 多 Agent 并行、每轮全新上下文。
- spec 要求：每个任务比较 2–3 个方案并选总复杂度最低者；每引入一个依赖都要书面说明替换内容与体积。
- Reviewer 需要可核对的依据（审查清单 C、E、A“新依赖都有 ADR”）。

## 考虑的方案

1. MADR 格式的 ADR，存放在 `docs/adr/`。
2. 只写在 `docs/architecture/PROGRESS.md`。
3. 只写在提交信息。

## 决策

选方案 1：使用 MADR，存放于 `docs/adr/NNNN-*.md`，索引在 `docs/adr/README.md`。

### 后果

- 好处：决策可检索、可被 Reviewer 引用；被取代时保留历史。
- 代价：每个决策多写一份文档。
- 约定：方案比较必须写“总复杂度”四项（代码量、概念数、依赖数、迁移成本）。

## 模板

```markdown
---
status: proposed | accepted | rejected | deprecated | superseded by NNNN
date: YYYY-MM-DD
deciders: …
---

# NNNN 标题

## 背景与问题
## 决策驱动
## 考虑的方案
1. …（代码量 / 概念数 / 依赖数 / 迁移成本）
2. …
3. …
## 决策
选 …，理由 …
### 后果
- 好处：…
- 代价：…
- 替换并删除的旧实现：file:line …
- 包体增量：… KB（gzip）
## 验证
- 门禁 / 截图 / 指标变化
```
