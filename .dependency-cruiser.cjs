// 依赖方向规则（R1-02，ADR-0001）。由 `npm run arch`（scripts/arch-metrics.mjs --check）调用，
// 也可单独运行：npx depcruise --config .dependency-cruiser.cjs ui/src src
// 现存违规登记在 scripts/arch-baseline.json 的 dependencies.knownViolations，只许减少（MAP §3.2 V1–V7 已由 R1-12/R1-27/R1-28 清零，R1g 起为空）。
const { LAYERS, layerPattern } = require("./scripts/arch/layers.cjs");

const UI = "^ui/src/";
const GROUPS = ["gateway", "net", "platform", "providers", "channels"];
const ALL_LAYERS = `(${LAYERS.map(layerPattern).join("|")})`;

/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: "ui-lib-no-upward",
      comment: "lib/ 是底层工具：不得 import components/、modes/、stream/、store/（MAP §3.2）",
      severity: "error",
      from: { path: `${UI}lib/` },
      to: { path: `${UI}(components|modes|stream|store)/` },
    },
    {
      name: "ui-store-no-upward",
      comment: "store/ 不得 import components/、modes/、stream/",
      severity: "error",
      from: { path: `${UI}store/` },
      to: { path: `${UI}(components|modes|stream)/` },
    },
    {
      name: "ui-components-no-modes",
      comment: "components/ 位于 modes/ 之下，不得反向 import modes/",
      severity: "error",
      from: { path: `${UI}components/` },
      to: { path: `${UI}modes/` },
    },
    {
      name: "ui-features-no-modes",
      comment: "features/ ← modes/：features 不得 import modes/（目录尚未建立时为空规则）",
      severity: "error",
      from: { path: `${UI}features/` },
      to: { path: `${UI}modes/` },
    },
    {
      name: "ui-sidebar-no-modes",
      comment: "R2a（ADR-0007）：features/sidebar 只读 workspaces 发布的数据（sources.ts），不得 import modes/*、stream/，也不得回指外壳 components/UnifiedShell",
      severity: "error",
      from: { path: `${UI}features/sidebar/` },
      to: { path: `${UI}(modes/|stream/|components/UnifiedShell\\.tsx$)` },
    },
    {
      name: "ui-primitives-no-upward",
      comment: "components/ui/ 原语处于最底层：不得 import features/、modes/、stream/、store/",
      severity: "error",
      from: { path: `${UI}components/ui/` },
      to: { path: `${UI}(features|modes|stream|store)/` },
    },
    {
      name: "ui-primitives-no-components",
      comment: "components/ui/ 原语不得 import components/ 下的业务组件（只许 components/ui/ 内部互相 import；R1-15b，R1f 复审 N-5）。唯一例外：图标适配层 components/Icons.tsx（Dialog 关闭钮、Submenu 箭头；R2b-1，ADR-0009）",
      severity: "error",
      from: { path: `${UI}components/ui/` },
      to: { path: `${UI}components/`, pathNot: `${UI}components/(ui/|Icons\\.tsx$)` },
    },
    {
      name: "ui-agent-not-bot",
      comment: "modes/agent ↛ modes/bot（共享类型下沉到 lib/）",
      severity: "error",
      from: { path: `${UI}modes/agent/` },
      to: { path: `${UI}modes/bot/` },
    },
    {
      name: "ui-bot-not-agent",
      comment: "modes/bot ↛ modes/agent",
      severity: "error",
      from: { path: `${UI}modes/bot/` },
      to: { path: `${UI}modes/agent/` },
    },
    // stream/ ↛ components/。显式放行 A1 只有一条边：stream/StreamingMessage.tsx → components/Icons.tsx
    // （图标原语；R1 把 Icons 归入 components/ui/ 后，两条规则合回一条、例外删除）。
    {
      name: "ui-stream-no-components",
      comment: "stream/ ↛ components/（StreamingMessage.tsx 由下一条规则单独约束）",
      severity: "error",
      from: { path: `${UI}stream/`, pathNot: `${UI}stream/StreamingMessage\\.tsx$` },
      to: { path: `${UI}components/` },
    },
    {
      name: "ui-stream-no-components",
      comment: "stream/StreamingMessage.tsx ↛ components/，唯一例外 A1：components/Icons.tsx",
      severity: "error",
      from: { path: `${UI}stream/StreamingMessage\\.tsx$` },
      to: { path: `${UI}components/`, pathNot: `${UI}components/Icons\\.tsx$` },
    },
    // src：gateway、net、platform、providers、channels 之间不得出现循环（经任何中间模块都算）。
    ...GROUPS.map((g) => ({
      name: `src-no-cycle-${g}`,
      comment: `src/${g}/ 不得与 ${GROUPS.filter((o) => o !== g).join("/")} 形成循环`,
      severity: "error",
      from: { path: `^src/${g}/` },
      to: { circular: true, via: { path: `^src/(${GROUPS.filter((o) => o !== g).join("|")})/` } },
    })),
    // src 分层（MAP §2.1，R8-02，ADR-0008）：Ln 只许依赖 L0..Ln，不得 import 更高层。层定义在 scripts/arch/layers.cjs。
    ...LAYERS.slice(0, -1).map((layer, i) => ({
      name: `src-layer-${layer.id.toLowerCase()}-no-upward`,
      comment: `${layer.id}（${layer.name}）不得 import ${LAYERS.slice(i + 1).map((l) => l.id).join("/")}`,
      severity: "error",
      from: { path: layerPattern(layer) },
      to: { path: `(${LAYERS.slice(i + 1).map(layerPattern).join("|")})` },
    })),
    {
      name: "src-types-leaf-only",
      comment: "src/types/** 是叶子纯类型：只许 import src/types/** 自身（不得回指 src/types.ts 或任何实现模块；R8-01）",
      severity: "error",
      from: { path: "^src/types/" },
      to: { pathNot: "^src/types/" },
    },
    {
      name: "src-layer-unassigned",
      comment: "src/ 下每个文件都必须在 scripts/arch/layers.cjs 与 MAP §2.1 里归层",
      severity: "error",
      from: { path: "^src/", pathNot: ALL_LAYERS },
      to: {},
    },
    {
      name: "src-layer-unassigned-target",
      comment: "被依赖的 src/ 文件也必须已归层",
      severity: "error",
      from: { path: "^src/" },
      to: { path: "^src/", pathNot: ALL_LAYERS },
    },
  ],
  options: {
    doNotFollow: { path: "node_modules" },
    exclude: { path: ["node_modules", "(^|/)__tests__/", "\\.(test|spec)\\.[jt]sx?$", "^ui/src/generated/"] },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: { extensions: [".ts", ".tsx", ".mjs", ".js", ".cjs", ".json"] },
  },
};
