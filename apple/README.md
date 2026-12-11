# Crane 原生 Apple 客户端（开发中，分支 feat/native-apple）

Windows / Linux 继续用 `desktop/tauri/`；这里是 macOS 与 iPhone 的原生客户端。Core（`src/`）不改，原生端只走 Core 现有的本机 HTTP API 与 SSE 事件流（Core 没有 WebSocket）。

当前阶段只有与界面框架无关的部分；界面框架（AppKit/UIKit、SwiftUI 或混用）尚未选定，所以还没有 App 工程。

## CraneKit（Swift Package，macOS 13+ / iOS 16+）

| 模块 | 内容 |
|---|---|
| Transport | `CoreClient`（HTTP JSON、Bearer 令牌、不发 Origin）、`SSEParser`（与 `ui/src/lib/api.ts` 的 SSE 解析同规则）、`EventBus`（`/api/events`，1 s ×1.6 ≤10 s 退避重连） |
| Models | 会话列表、角色、会话事件、号池（用途二选一、创建后锁定）、设置（revision 乐观锁）、连接、设备 |
| Timeline | `Timeline`（事件 → 行；流式只改最后一行）、`TimelineSync`（150 条一页，epoch / cursor_reset，与 `syncSessionTimeline` 同约定） |
| Auth | `Pairing`（`/api/pair`；校验码与 `src/auth.ts` 的 `pairCheckCode` 同算法）、`PairLink`（`crane://pair?server=&code=&cert256=` 与 `#pair=` 两种）、`TokenStore`（钥匙串 / 内存） |
| Host | 仅 macOS：`CoreProcess` 按 Tauri 版约定拉起 Core（一次性 `CRANE_DESKTOP_SECRET` → 轮询 `state/desktop.json` 与 `/api/ping` → `/api/desktop/bootstrap` → 桌面令牌只留内存；`/api/shutdown` 优雅退出） |
| Onboarding | 首次引导三步（与 `ui/src/features/onboarding/first-run.ts` 同规则）、本机配置导入 |

## 测试

```
cd apple/CraneKit
swift test                                   # 单测
CRANE_CORE_ROOT=$(git rev-parse --show-toplevel) swift test   # 加上对真实 Core 的集成测试（需要 Node 22）
```

集成测试在临时 `CRANE_HOME` 里拉起 Core，用 `e2e/fake-model.mjs` 本地假模型（合成 Key），覆盖握手、号池用途锁定、流式一轮、分页重读、设置冲突、手机配对与事件总线。CI：`.github/workflows/apple.yml`（macOS 用打包后的 `core-dist/cli.mjs`，另在 iOS 模拟器与 Linux 上跑单测）。
