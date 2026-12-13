// src/ 分层（MAP §2.1，R8-02，ADR-0008）。.dependency-cruiser.cjs 据此生成 L0–L4 方向规则；
// test/r8-02-layers.test.ts 校验 src/ 下每个文件恰好归入一层（新文件必须先在这里与 MAP §2.1 归层）。
// 每层是一组锚定在仓库根的路径正则（目录用前缀，文件用 \.ts$ 结尾）。只许低层被高层依赖：Ln 不得 import L(n+1..4)。
const f = (p) => `^src/${p.replace(/\./g, "\\.")}$`;
const d = (p) => `^src/${p}/`;

/** @type {{ id: string; name: string; paths: string[] }[]} */
const LAYERS = [
  {
    id: "L0",
    name: "基础：纯类型/纯函数/安全与文件系统原语",
    paths: [
      f("types.ts"), d("types"), f("frontmatter.ts"), f("qr.js"), d("security"), f("execution-selection.ts"), f("room-talk.ts"),
      d("roles"), d("platform"), f("changelog.ts"), f("deploy.ts"), f("tls.ts"),
      d("fs"), f("version.ts"), f("filing.ts"),
      f("http-status.ts"), f("local-date.ts"), f("store-guard.ts"),
      f("vendor-error.ts"), f("model-match.ts"), f("context-window.ts"), f("reply-timeout.ts"), f("http-io.ts"), f("token-estimate.ts"),
      f("zhipu-quota.ts"), f("stable-tools.ts"), f("pool-purpose.ts"),
    ],
  },
  {
    id: "L1",
    name: "存储/领域",
    paths: [
      f("session.ts"), f("session-archive.ts"), f("session-recovery-index.ts"), f("memory.ts"), f("settings.ts"), f("vault.ts"), f("vault-file.ts"), f("vault-bots.ts"), f("vault-pins.ts"), f("bots.ts"), f("bot-accounts.ts"),
      f("bot-delivery.ts"), f("bot-compute.ts"), f("projects.ts"), f("role.ts"), f("role-cards.ts"), f("permissions.ts"), f("usage.ts"),
      f("quota-store.ts"), f("provider-instances.ts"), f("profiles.ts"), f("automations.ts"), f("snapshots.ts"), f("worktrees.ts"), f("worktree-create.ts"),
      f("auth.ts"), f("home-init.ts"), f("home-lease.ts"),
      f("pool-guard.ts"), f("pool-marks.ts"), f("pool-health.ts"),
      f("bot-turn.ts"), f("worktree-cwd-scope.ts"), f("bot-fields.ts"), f("turn-review.ts"), f("turn-review-model.ts"), f("thread-flags.ts"), f("room-migration.ts"), f("session-cache.ts"), f("room-files.ts"), f("room-cache.ts"),
      f("bot-cli-accounts.ts"), f("pool-purpose-migration.ts"), f("provider-instance-record.ts"), f("pool-registry.ts"),
    ],
  },
  {
    id: "L2",
    name: "执行：模型/工具/运行时/路由",
    paths: [
      d("providers"), d("runtimes"), d("tools"), f("accounts.ts"), f("routing.ts"), f("context.ts"), f("vision.ts"), f("mcp.ts"),
      f("skills.ts"), f("instructions.ts"), f("quota-aggregator.ts"), f("pty-host.ts"), d("net"), d("plugins"), f("ego.ts"),
      f("video.ts"), f("video-media.ts"), f("handoff.ts"), f("credentials.ts"), f("forge.ts"),
      f("pool-plugin-test.ts"),
      f("pool-reset.ts"), f("pool-rest.ts"), f("context-limits.ts"), f("mcp-stdio.ts"),
    ],
  },
  {
    id: "L3",
    name: "编排：角色、群聊、Bot 运行",
    paths: [
      f("engine.ts"), f("room-compute.ts"), f("rooms.ts"), f("room-mcp.ts"), f("hermes-bots.ts"), "^src/botark-[^/]*\\.ts$", f("bot-workspace-archive.ts"),
    ],
  },
  {
    id: "L4",
    name: "接口：HTTP/SSE、本地网关、IM 频道、CLI",
    paths: [f("server.ts"), f("bot-pool-routes.ts"), f("turn-review-route.ts"), f("local-config-import.ts"), f("pool-index-route.ts"), f("project-delete.ts"), f("project-trash.ts"), f("project-sessions.ts"), d("gateway"), d("channels"), f("cli.ts"), f("rooms-cli.ts"), f("archive-inspect.ts"), f("crash-guard.ts"), f("shutdown-signals.ts"), f("desktop-listener.ts")],
  },
];

/** 一层的全部路径合成一个正则串。 */
const layerPattern = (layer) => `(${layer.paths.join("|")})`;

module.exports = { LAYERS, layerPattern };
