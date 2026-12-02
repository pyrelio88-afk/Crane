# Crane 0.10.1 — Linux 轮交接（2026-12-03）

上一份规格：同目录 `NEXT_AGENT_PROMPT.md`（未改动，仍是总规格）。本文件记录 Linux 轮做了什么、怎么验证的、还剩什么，尤其哪些必须在 Windows 上复核。

## 0. 边界（继续遵守）
- 这一轮在 Linux（Debian 13 aarch64，Node 22，Electron 45.3.3，xvfb）完成。**没有删除、没有改动任何 Windows 专属代码**（win32 分支、.ps1、NSIS、DPAPI、缩放逻辑、Crane.exe 相关）。
- Windows 缩放 100/125/150%、`Crane.exe` 打包与实机由 Windows agent 完成。
- 改动文件清单（相对上传 ZIP `Crane_20261202_232422`）：仓库根 `CHANGES_LINUX_ROUND.txt`（M=修改，A=新增，无删除）。

## 1. 六项 gate（合并后最终一轮，Linux）
见交付消息中的精确退出码；命令：`npm run build:ui`、`npm run typecheck`、`npm run lint`（含 arch 棘轮）、`npm run test:core`、`npm run test:ui`、`cd ui && npx tsc -p . --noEmit`。
- arch 基线已用 `npm run arch:update` 下调（只下降：knip 未使用导出 136→129，CraneBotAvatar 706→666 行等），无任何上限被调高。
- 已知负载敏感：2 核机器上 `timeline-sync` 的 Ctrl+J 用例和 `bot-mode` 的「Add Bot 表单内联校验」偶发 5s 超时，单跑通过。

## 2. 本轮完成（Linux 已验证）
1. **算力舱账号计数**：桌面登录窗口不再凭平台 cookie 自动判定「已登录」，改为让用户「确认已登录 / 没有登录」；`/status`、`/import` 成功后广播 `bot_accounts_updated`。测试：`test/r2-bot-account-count.test.ts`、`ui/src/__tests__/r2-bot-account-count.test.tsx`。
2. **Magpie 残留**：只剩拒绝守卫、一次性导入、`magpie://import`、用量去重；`src/cli.ts`、`src/runtimes/catalog.ts` 两处「Magpie 作为运行时/同步」旧文案已删。`QuotaStore.refresh/wait` 因测试依赖保留，只改注释。
3. **终端（Electron 实机，xvfb）**：修复两处真 bug——焦点在只读终端输出时打字被吞（现转到底部命令输入框）；焦点在终端时 Ctrl+J 关不掉面板（Ctrl/⌘ 组合键交还页面）。新模块 `ui/src/modes/agent/terminal-keys.ts` + `terminal-keys.test.ts`。实机通过：Ctrl+J 开关、Ctrl+` 重开且 shell 可用、新建第二终端可执行、Ctrl+B、Ctrl+Shift+P。
4. **Bot 流程**（报告 botflows）：「去配置」原本可用；群聊成员缺模型/Key/登录失效/已归档时，错误行点名 Bot + 缺什么 + 「去配置」或「恢复 Bot」；重命名服务端拒绝空白/超长(400)/重名(409，忽略大小写)，检查器里可就地改名（点名称或 F2）。新 `src/bot-fields.ts`（已登记 layers.cjs 与 MAP.md）。
5. **侧栏精简**（用户 12-03 新方向，参考 Orca / OpenBot 的思路，未抄品牌）：只剩 Bot → 项目（会话嵌套）→ 群聊 → 会话（无项目的会话）四段；任何条目不再出现两次；空段隐藏（Bot 除外）；去掉「最近」，改为筛选里的「未读」「运行中」，「已归档」「延后」也进筛选；Bot 库并入 Bot 段末行；区头为小号灰字、无图标、无分隔线；「+」是唯一新建入口（新建会话/添加 Bot/新建群聊/添加项目）。新建会话弹窗去掉灰色说明框。
6. **图标与菜单**：全部 UI 图标来自 reicon-react 1.2.6 Outline，统一 16px 同线宽（工具栏原 18px 变小一点，属有意）；子菜单开/关延迟与安全三角原有，修了 5 个 bug（三角内停留永不关闭、同级两个子菜单同时打开、路过的子菜单提前打开、键盘打开后不响应鼠标、触屏抬指关闭）。`Submenu.tsx`/`menu-core.ts` 拆出。
7. **头像**：≤24px 只画一个头部标记（皇冠放大或帽子），25–40px 照旧；黑色身体在亮色下的冠/帽/蝴蝶结看得见了；「单翼」标签改「右单翼」（存储 id 不变）。冻结矩阵新增 `avatar-small`，`baseline.linux-arm64.json` 已重生成。暗色下黑色显示为白色是有意设计，保留。
8. **隔离审计**（报告 audit）：修 5 处真实泄漏——API Key 的 1:1 代理此前根本没生效（请求走真实 IP），新 `src/net/proxied-fetch.ts`，代理挂了返回 503 不直连；一号一 IP 检查可被 scheme 绕过；代理被拒的登录留下半成品账号；两个 CLI 实例可共用同一配置目录（现 409）；主 `~/.claude/settings.json` 带凭据时被硬链接进每个隔离 profile。

## 3. 待办（按优先级）
1. 仍直连的出口：插件账号、ChatGPT 登录 token 刷新/JWKS/模型列表、号池「测试 Key」与模型列表探测（`server.ts` vault.test）。改法：调用方从 `vault.expand` 取槽位代理传 `proxyUrl`。
2. 产品决定：Key 多于代理时多出来的 Key 现在仍直连，是否改 fail-closed（会停用部分现有 Key）。
3. 产品决定：「+」菜单现在 4 项（多了「添加项目」），规格写 3 项。
4. `modes/bot/BotRosterSidebar.tsx` 嵌入模式下删掉已不显示的列表与「新建分组/配置分组」按钮（目前是 CSS 临时隐藏）；「Bot 形象」「移动到分组」在侧栏不可达（形象可从检查器进入）。
5. 侧栏行内改名：空白名被当成取消，重名/超长只在 toast 提示——需要 `actions.rename` 返回成败并保持编辑态。
6. Bot 级代理不与其他 Bot / 账号代理做一号一 IP 比对（`bots.ts setProxyUrl`）。
7. 已硬链接了带凭据 settings.json 的旧 profile 需要一次性迁移（改用户磁盘状态，需确认）。
8. 外观弹窗 26px 配饰块里「尾羽」与「无配饰」看起来一样。
9. 文案残留：默认会话标题仍是「新线程」、设置项仍叫「Code 算力舱」、顶栏「← 新线程」胶囊。
10. 群聊发送前不提示成员缺配置；订阅 CLI 未登录没有统一错误码；Code 角色成员失败仍是旧通用文案。
11. 冻结矩阵 brand-icons 4 张图与提交的基线不一致（base 上就如此），未改。
12. 根 `package.json` 名为 `crane`（npm 已被占用）且无 `"private": true`。
13. 未做：280–1024 各宽度逐一截图；规格第 5 项里其余「去嵌套框」的全局排查只做了 shell 范围。

## 4. 必须在 Windows 复核
- 缩放 100/125/150%：16px 图标清晰度、侧栏小号区头与 Bot 行对齐、检查器改名输入框与错误提示换行、群聊错误条按钮换行、头像 `avatar-small` 细描边（眼镜约 0.75px）。
- 冻结基线：`matrix.json` 已变，Windows 上需重新生成本机 baseline。
- Electron 实机：终端键位（Ctrl+J/Ctrl+`/打字转输入框）、F2/Enter/Esc 改名是否被全局快捷键抢走、子菜单斜移手感、触屏笔记本子菜单。
- `src/fs/profile-dir.ts`（路径比较逐字搬移）：复跑 `profiles-isolation`、`provider-instances`；`C:\X` 与 `c:\x` 的不区分大小写比较。
- `proxiedFetch` 经 HTTP/SOCKS5 代理访问真实 https 上游实测一次。
- `Crane.exe` 打包与启动。

## 5. 复现环境（Linux）
- Electron：`xvfb-run -a -s "-screen 0 1440x900x24" desktop/electron/node_modules/electron/dist/electron --no-sandbox desktop/electron`，环境变量 `CRANE_HOME=<临时目录>`、`CRANE_DESKTOP_GPU=off`；就绪文本「设置与算力舱」（核心固定端口 7788）。
- 预览：`CRANE_PREVIEW_PORT=<port> node --experimental-strip-types scripts/ui-server.ts`（临时 home + 本地假模型）。
