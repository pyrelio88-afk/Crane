# 端到端测试（e2e）

真实运行：打包后的 Core（`core-dist/cli.mjs`，临时 `CRANE_HOME`，合成占位 Key）+ 构建后的 UI + Playwright 无头 Chromium。
模型是本地假模型（`fake-model.mjs`），不出网、不消耗额度。

    npm run build:ui
    npx playwright install chromium     # 只需一次；Linux CI 用 --with-deps
    npm run test:e2e

截图与性能指标写到 `e2e/.out/`（可用 `E2E_OUT` 改目录），CI 里作为 artifact 上传。
`metrics.json` 记录：Core 监听耗时、首屏耗时、FCP、长对话打开耗时、「显示更早」位移、滚动掉帧与长任务、JS 堆、DOM 节点数、Core RSS（仅 Linux）。
