# 角色之间的对话 · Roles talking to each other

Roles in Crane can talk to each other, not only to you. There are three ways, from lightest to most structured.

## 1. In a group: replies go back and forth

- `@名字` (or the role id) addresses a member; `@所有人` / `@all` addresses everyone. With no mention, the member who spoke last answers.
- A member whose reply mentions a teammate who has not spoken yet brings it in. A reply that **opens** by addressing someone who already spoke (its first `@mention`) asks that member back, so two roles can settle a question between themselves.
- Every line records who it is addressed to. The UI shows it beside the speaker: **程序员 → 学者**, **学者 → 你**. A member reads lines addressed to it marked `（对你）`.
- A member with nothing to add replies `(pass)` and stays silent (one quiet line instead of a message).
- A group turn ends when nobody new is named, after 3 rounds or 10 replies, or when a guardrail fires (below). When it ends early, a stop line in the transcript says why.

## 2. ask_role: one role asks another

A role with the `ask_role` tool can ask another role a question and get the answer back inside its own turn:

```
ask_role(role: "writer" | "文书", message: "这段摘要里的样本量是多少？")
```

- It can reach the roles in its `delegates` list and its teammates in any group. With nobody to reach, the tool is not offered.
- The two roles share a **standing private thread** (the asked role's conversation `rr-<asker>`). Every question between them lands there and both remember earlier exchanges. It is listed in the sidebar as **私聊 程序员 → 设计师** and opens like any conversation; the `ask_role` line in the asker's transcript has a button to open it.
- Approvals work as everywhere else: the call itself is approved like `task` (exec permission), and the asked role's own tools ask in the private thread, where you can see what is being asked.
- Asking back a role that is asking you, asking yourself, or asking an outsider is refused with a reason, so two roles cannot wait on each other.

- If the asked role is still answering an earlier message in that thread, the new question **queues** behind it instead of being refused. The asker's step shows **排队中 / Queued** until the answer arrives; stopping the asker drops the queued question.

`task` is still there for one-off subtasks in a fresh session; `ask_role` is for conversation.

## 3. 讨论 / 辩论: a structured discussion

In a group, press **讨论** in the header (also in the `+` menu and in Ctrl K):

| Setting | Choices |
|---|---|
| Members | two or more of the group's members (default: all) |
| Topic | up to 2000 characters |
| At most | 4 / 8 / 12 / 20 turns (API: 2–40) |
| Stop when | the turns run out · everyone writes `【同意】` · someone writes `【结论】…` |
| Token cap | none / 20k / 50k / 100k |

Members take turns, each answering the previous speaker; a member named with `@` speaks next. Replies stream as usual.

While it runs, the header shows **讨论中 · 第 3/8 轮 · 学者正在说 · 1.2k tokens** with pause / resume and stop:

- **Interject**: type in the composer. Everyone reads it; `@名字` gives that member the word next.
- **Pause** waits for the current speaker to finish (*等学者说完就暂停*), then holds.
- **Stop** ends it now and cancels the reply in progress.

## Guardrails

Every way of talking is bounded, and every stop leaves a line saying why.

| Stop | When |
|---|---|
| 到了轮数上限 | the discussion used its turns |
| 用量到了上限 | the discussion's tokens (summed from each reply's usage) reached the cap |
| 花费到了上限 | `costCap` (API) reached — only when `prices.json` knows the model |
| 内容在重复 | a reply is nearly the same as an earlier one (character-bigram similarity ≥ 0.88; short replies like “好的” only count when the same member repeats them) |
| 两位在来回打转 | the last four replies alternate between two members and each repeats itself (≥ 0.6) |
| 大家都表示同意 / 给出了结论 | the chosen stop condition was met |
| 一整轮没人有新的补充 | a whole round of `(pass)` |
| 这一轮回复数到了上限 | a group turn hit 3 rounds / 10 replies with a handover still pending |

`ask_role` is bounded by the delegation depth and the per-turn delegation budget shared with `task`.

## In chat apps

A channel (see [channels.md](channels.md)) can be bound to a group instead of a role (`room:<group id>`; Settings → 频道 lists groups). Each member's reply is its own streamed message headed `【码匠 → 文书】`; a discussion posts `【讨论】题目` when it starts and its stop line when it ends; messages from the chat during a discussion are interjections, and during an ordinary group turn they wait and go in when the turn ends. Approvals inside members' turns arrive as buttons naming the member.

## API

| Method | Path | Body / result |
|---|---|---|
| POST | `/api/rooms/:id/messages` | `{text}` → `{entry, targets, interjected?}` (an interjection while a discussion runs) |
| POST | `/api/rooms/:id/discussion` | `{members?, topic, maxTurns?, stop?: "turns" \| "agree" \| "concluded", tokenCap?, costCap?}` |
| GET | `/api/rooms/:id/discussion` | the running or last discussion, or `null` |
| POST | `/api/rooms/:id/discussion/pause` · `/resume` · `/stop` | 409 when there is nothing to act on |
| GET | `/api/rooms/:id/events` | SSE: `entry` (with `to`, `kind: "topic" \| "stop"`, `reason`), `speaking {role, to}`, `member`, `pass`, `round`, `discussion` |

Tests run on fake model providers: `test/rooms.test.ts`, `test/room-talk.test.ts`, `test/ask-role.test.ts`, `test/discussion.test.ts`, `test/channels-room.test.ts`, `test/roles-talk-web.test.ts`.
