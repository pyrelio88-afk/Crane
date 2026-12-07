# 频道 · IM channels

Bind a Crane role — or a group — to a bot in a chat app. Messages sent to the bot go into that role's conversation (`ch-<channel>-<chat>` in the sidebar, tagged with the platform); the reply streams back into the chat.

## How a reply looks in the chat

- **Edit in place (default).** The bot posts `…`, then edits the same message about once a second as the reply grows. Tool use and thinking show as one last line (`· 正在用 bash`). At the end the status line goes and the message is final.
- **Final reply only.** Nothing until the reply is done, then one message. Platforms that cannot edit (the generic webhook) always use this.
- Long replies are split at paragraph, line, sentence or word breaks below the platform limit (Telegram 4096, Discord 2000, 飞书 8000, webhook 3500). A code block cut in two is closed and reopened.
- A message that arrives while a reply is running is queued; the bot says so, and answers it next.
- Approvals arrive as buttons (允许一次 / 总是允许 / 拒绝). Only allowlisted people can press them. Answering in the web UI or on the phone also settles the buttons in the chat.

## Access

Nobody can talk to the role until they pair: Settings → 频道 → 配对 shows a 6-digit code (10 minutes, single use). DM it to the bot (`123456`, `/start 123456` or `/pair 123456`). Strangers get one short hint per 10 minutes in a DM and silence in groups. Remove people from the allowlist in the same block.

Tokens are stored in Crane's encrypted secret store (`secrets/channels.json`), never in `state/channels.json`, never sent back to the UI, and scrubbed from error messages.

## Platforms

| Platform | Token | Receives by | Notes |
|---|---|---|---|
| Telegram | Bot token from @BotFather | long polling (no public URL needed) | plain text, inline-keyboard approvals |
| Discord | Bot token; enable **Message Content Intent** | gateway | DMs, and @mentions in servers; replies never ping anyone |
| 飞书 / Lark | `App ID:App Secret:Verification Token` | event callback to the URL shown in the channel block | needs Crane reachable from the internet (reverse proxy / tunnel); turn **Encrypt Key** off; option `region: lark` for larksuite.com |
| Webhook | the URL replies are POSTed to | POST `{chatId, userId, userName?, text}` to the callback URL | formats: JSON, Slack, 企业微信, 钉钉; approvals by typing `批准 a1b2c3` / `总是 a1b2c3` / `拒绝 a1b2c3` |

The callback URL (`/api/hooks/channels/<id>/<key>`) is itself the credential; keep it private. A wrong key gets a plain 404.

Without a network the channel shows **离线 · 正在重试** and backs off; a rejected token stops with **出错** and the reason.

## Groups

Bind a channel to a group (`room:<id>`, listed under 群组 in the role picker) and its members answer in the chat, each reply its own streamed message headed `【码匠 → 文书】`. Discussions post their topic and stop line, and chat messages during a discussion are interjections. See [roles-talk.md](roles-talk.md).
