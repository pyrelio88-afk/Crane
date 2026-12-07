# 省 token：缓存与固定前缀

Crane 让每个角色都是独立的 Agent。角色本身不会让模型变聪明；能做的是让每个角色**带得少、带得稳、能命中缓存**。本页列出现在生效的做法，以及怎么验证。

## 已生效

| 做法 | 在哪 | 效果 |
| --- | --- | --- |
| Anthropic 缓存断点 | `src/providers/anthropic.ts` `withCache` | 工具列表、系统提示、最新用户块各一个 ephemeral 断点（≤4）。工具循环里重复读的前缀按缓存价计。厂商配置 `promptCache: false` 可关。 |
| OpenAI 缓存键 | `src/providers/openai.ts` `promptCacheKey` | 系统提示 + 工具名的哈希作为 `prompt_cache_key`，同一角色落同一缓存。默认只对 api.openai.com 开；其他网关设 `promptCacheKey: true`。 |
| 工具顺序固定 | `src/accounts.ts` `stableTools` | 按名字排序、去重，参数 schema 逐层按键排序，说明文字统一换行与行尾空白（`tidyText`）：MCP / 技能拼出来的顺序或换行不同也不破坏前缀。 |
| 过长工具输出落盘 | `src/context.ts` `spillOutput` | 超过 16k 字符只留头尾，全文存盘，按需 `read_output`。 |
| 固定提示大小可见 | `Agent.promptTokens()` | 角色卡悬停显示「固定提示约 N token：人设 · 工具」，前缀太大的角色一眼可见。 |

## 怎么验证

- 界面：号池 → Token 消耗账本，KPI 的「缓存命中」「缓存写入」，表格每行的「命中」，以及每日柱悬停的当天命中率。
- 角色卡悬停：「固定提示约 N token」，越小每回合越省。
- 命令行：`crane usage`，合计行的 `cached N (x% of input)`。
- 同一个角色连续几轮后命中率应明显上升；某个角色一直是 0%，多半是前缀里有每次都变的内容，或那家厂商不支持缓存。

## 不做的事

- 不改写较早的历史消息来省 token：改了前缀，缓存就全部失效，往往更贵。
- 不对未知网关默认发 `prompt_cache_key`：有的兼容网关会拒绝不认识的字段。
