---
status: accepted
date: 2026-12-01
deciders: Orchestrator（RB2 评审 PASS-WITH-NITS 后接受，2026-12-02，评审 N-7）；提出：Builder（RB2，审计 BL-01 / BL-02 / BU-09）
---

# 0010 原生 Bot 回合的终态与模型上下文：会话日志写「剔出上下文」标记、清空写截断标记，不删文件；转写按 requestId 记行

## 背景与问题

原生 Bot（bot-api 直连）有两份记录：界面转写 `bots/<id>.json`（`BotRegistry`）与模型上下文 `bot-memory/<id>/sessions/<sid>.jsonl`（`SessionLog`，由 `ContextManager` 推导下一回合的 messages）。真实上游审计发现两者在非成功路径上分叉：

- BL-01：user 行在调用模型**之前**写进会话日志；停止或上游 5xx 后转写里没有这一回合，会话日志里却留着孤立 user 行，下一条消息把它重新执行一遍（群聊同样，被取消的请求出现两次）。
- BU-09：停止 / 500 后投递记录停在 `uncertain`，原生 Bot 的「重新核对」永远 uncertain（原生 Bot 没有远端可核对），无法重试；停止时已流出的部分回复不入库。SPEC §9 要求失败后可幂等重试。
- BL-02：「清空对话」只清转写，会话日志原样保留，清空后 Bot 仍能复述旧消息原文。

约束：数据格式只增可选字段（硬规则 4）；旧数据必须可读；不压行、不合并 import（硬规则 7）。

## 考虑的方案

| | A 标记（选中） | B 成功后再写 user | C 删除 / 轮换会话日志文件 |
| --- | --- | --- | --- |
| 停止 / 失败 | 回合结束写 `done{status: cancelled\|error, contextDropFrom: <本回合 user 事件 id>}`；`SessionLog.entries()` 跳过 `[contextDropFrom, done.id]` 区间 | user 改到成功后写；但工具步骤（agent 模式）的 assistant / tool_result 在回合中途就写，失败时仍孤立 | — |
| 崩溃留下的未结束回合 | 下一回合前 `closeOpenBotTurn`：有最终回复的（旧数据从没给 Bot 回合写过 done）补 `done{done}` 保留；没有的补 `done{interrupted, contextDropFrom}` 剔出 | 同样需要额外处理 | — |
| 清空对话 | 追加 `compaction{reset: true, keepFrom: 下一事件, summary: ""}`；`modelMessages` 遇 reset 不加摘要头 | 无关 | 删文件或改 sid：改 sid 要在两处推导里加状态；删文件丢掉审计/调试线索，且与正在运行的回合竞争 |
| 旧版本读新数据 | 不认识 `contextDropFrom` → 把剔出的回合当普通历史（退化为修前行为，不报错）；不认识 `reset` → 当作空摘要的压缩，旧消息同样不进上下文 | — | 旧版本读不到原上下文（可接受）但文件已没了 |
| 数据格式 | 只增两个可选字段 | 不变 | 不变 |

选 A：对 chat / agent / 订阅 CLI 三条分支一致，旧数据可读，Code 会话行为不变（字段只由 Bot 路径写入）。

## 决定

1. 新模块 `src/bot-turn.ts`：`botSessionId`（sid 推导一处，原来 engine 里两份相同表达式 + 清空时需要第三份）、`closeOpenBotTurn`、`settleBotTurn`、`resetBotContext`、`botCancelledError`、`botNotCommitted`。
2. `runStandaloneBotTurn`（bot-api 与订阅 CLI 分支）：开始前 `closeOpenBotTurn`；成功写 `done{done}` 与转写；**停止**写 `done{cancelled, contextDropFrom}`，转写写 user + 已流出部分（两行 `status: "cancelled"`，可选字段），抛 `AbortError{cancelled, partial}`；**失败**写 `done{error, contextDropFrom}`，转写不写；bot-api 分支给错误加 `notAccepted`（Crane 独占这段对话，回合未落账即未投递）。订阅 CLI 有自己的远端会话（`--resume`），失败仍按原 `definitelyNotAccepted` 判定。
3. 转写行 id 用 `requestId` / `requestId:reply`（与 UI 本地行 id 相同），`appendMessages` 已按 id 去重，重试同一 requestId 不会写两遍。
4. 服务端：停止 → 投递记录 `done` + 可选 `cancelled: true`，SSE 发 `done{status: "cancelled", text: 部分}`；`notAccepted` → `failed_not_accepted`（UI 已有「重试发送 / 放回输入框」）；原生 bot-api Bot 的「重新核对」在没有运行中的回合时按本地转写判定（有 `requestId` 行 → done，否则 failed_not_accepted），不再恒为 uncertain。
5. 清空对话：运行中返回 409；否则清转写并 `clearBotContext`（Hermes 远端会话不动）。
4a. （评审修复 S-1）bot-api 失败只在**本回合还没有工具调用 / 工具结果**时加 `notAccepted`（`botTurnRanTools`）；agent 模式已跑过工具步骤的回合失败后维持 `uncertain`，重新核对时 owned 转写的 uncertain 记录也保持 uncertain（SPEC §9：重试不重放工具步骤）。
4b. （评审修复 S-2）重新核对按 `requestId` 找不到转写行时，先退回原有 `matchPostBaselineReply`（RB2 之前的转写行 id 是随机 UUID），匹配到就 done；都没有才 failed_not_accepted（accepted/sending 的孤儿记录）。
6. 模型上下文只含已确认的回合：被停止的回合在界面上可见（标「已停止」），但不进模型上下文；从转写播种 / 远端网关拼历史时同样跳过 `status: "cancelled"` 行。

## 后果

- 正面：停止 / 失败不再被重放；500 后可幂等重试；停止的部分回复跨设备可见；清空即清模型上下文。
- 负面：被停止回合「看得见、模型看不见」是有意的不对称，界面以「已停止」标识。
- 网关参数（BL-06 / 评审 S-3、N-2）：Responses 线路写 `top_p`、`tool_choice`（`{type:"function", name}`）；Responses API 没有 stop，带 stop 的请求跳过 Responses 候选，全部是 Responses 时回 501（不发上游、不惩罚账号）。`/v1/messages` 在上游报出命中的 stop sequence 时返回 `stop_reason: "stop_sequence"` 与该序列（`ModelReply.stopSequence` 可选字段，Anthropic 上游提供）；OpenAI 上游 `finish_reason: "stop"` 不说明命中哪条，保持 `end_turn` + `null`。
- 未覆盖：删除 Bot 与删除派生会话时不改会话日志（id 不复用，风险低）；Hermes Bot 仍按远端判定；BC-09 投递记录残留不在本轮。
