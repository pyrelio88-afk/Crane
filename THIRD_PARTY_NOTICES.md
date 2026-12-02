# 第三方资源与许可

Crane 本体以 MIT 许可发布（见 `LICENSE`）。下面这些第三方资源随仓库一起分发，各自保留原有许可。

## Reicon

界面操作图标使用 [Reicon](https://reicon.dev/) 的 Outline 版本（`reicon-react` 1.2.6）。原生选择器和 CSS 控件使用相同的 Outline 矢量路径。

```
MIT License

Copyright (c) 2025 REICON

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## BotArk

Hermes 会话协议适配、DS Bot 配置和 BotArk 房间迁移参考并改编自 [BotArk v0.14.1](https://github.com/qybaihe/botark/tree/29dc4582a9d58ca68c4419d459897353e69823fb)。

```
MIT License

Copyright (c) 2026 BotHub contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## BotArk（R17.5 Bot 模式界面结构）

R17.5 的 Bot 模式左右侧栏参考并改编了 [BotArk](https://github.com/qybaihe/botark/tree/0994e49046d88b1b59b4002fccfc737cb85a20d6) `src/renderer` 中的布局与样式思路（MIT，版权同上：Copyright (c) 2026 BotHub contributors）。没有复制源码文件，组件均在 Crane 内重写：

| BotArk 文件 | Crane 中的对应 |
|---|---|
| `src/renderer/src/components/layout/AppShell.tsx`（收起后的头像栏、侧栏 / 主区 / 检查器三区） | `ui/src/modes/bot/BotRosterSidebar.tsx` 的 `BotRosterRail`、`ui/src/styles/modes.css` |
| `src/renderer/src/components/sidebar/BotList.tsx`、`BotListItem.tsx`（置顶磁贴、分组可折叠） | `BotRosterSidebar.tsx` 的 `botTile` 与分组样式 |
| `src/renderer/src/rooms/RoomAvatarCluster.tsx`、`RoomSidebarList.tsx` | `BotRosterSidebar.tsx` 的 `RoomAvatarCluster` 与房间行 |
| `src/renderer/src/components/info/InfoPanel.tsx`、`info/Section.tsx`（身份头部、分段控件、分区卡片） | `ui/src/modes/bot/BotWorkbench.tsx` 的头部、`crane-bot-tabs`、`crane-inspector-section` 卡片 |
| `src/renderer/src/styles/globals.css`（canvas / main / ink 分层、状态色语义） | `modes.css` 的 Bot 作用域变量（色值为 Crane 自定，未照搬） |

未使用 `src/adapters/`、`src/main/`、任何协议文档、`grokMotionEngine.js`，也没有从 `app.asar` 中提取任何内容。Bot 表情（R17 面孔形状与眼睛逻辑）保持不变。

## T3 Code（R17.5 Code 模式侧栏结构）

R17.5 的 Code 模式左侧项目 / 线程树与右侧标签栏参考了 [pingdotgg/t3code](https://github.com/pingdotgg/t3code/tree/dca3ab2025c15cfa5907757229be894cbc04cd80)（MIT）。没有复制源码文件（原文件依赖 Effect、base-ui、TanStack Router），结构与交互在 Crane 中重写：

| t3code 文件 | Crane 中的对应 |
|---|---|
| `apps/web/src/components/sidebar/SidebarProjectFolderHeader.tsx`、`sidebar/SidebarThreadRow.tsx` | `ui/src/modes/agent/ProjectSidebar.tsx` 的项目头与 28px 线程行 |
| `apps/web/src/components/Sidebar.logic.ts` `resolveThreadStatusPill`、`ConnectionStatusDot.tsx`（状态胶囊、运行中脉冲点） | 线程状态点与「运行中 / 待审批 / 失败」胶囊 |
| `apps/web/src/components/threadSidebarWidth.ts`（宽度上下限思路） | `ui/src/lib/layout.ts` 的 `PANE_LIMITS` |
| `apps/web/src/components/RightPanelTabs.tsx`、`RightPanelSheet.tsx`（右栏标签、窄屏抽屉） | `ui/src/modes/agent/AgentWorkbench.tsx` 的 `crane-code-tabs` |

```
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

Claude Code 桌面版（Anthropic）只作为公开截图与官方文档层面的交互参考（会话侧栏按项目分组、按状态区分、右侧 Changes / Terminal 面板），没有使用其任何代码或素材。

## BotArk 与 T3 Code（R17.6 左右栏信息架构重建）

R17.6 依据源码与官方文档重建了两种模式的左右栏信息架构，仍然**没有复制任何源码文件**，所有组件在 Crane 内重写：

| 参考来源（MIT） | Crane 中的对应 |
|---|---|
| BotArk `components/sidebar/Sidebar.tsx`、`BotList.tsx`、`rooms/RoomSidebarList.tsx`（圆形头部按钮、置顶大磁贴、自定义分组行 + 最后一条消息、群聊行、底栏「设置与账号」） | `ui/src/modes/bot/BotRosterSidebar.tsx` |
| BotArk 中栏顶栏（会话下拉、Bot 胶囊、「返回原生对话」与「独立隔离会话」第二行） | `ui/src/modes/bot/BotStage.tsx`（原生页面 ⇄ 对话视图，按 Bot 记忆） |
| BotArk `components/info/InfoPanel.tsx`、`Section.tsx`、`AccountList.tsx`、`platformInspector.ts`、`rooms/RoomInspectorPanel.tsx`（按平台变化的分段标签、可折叠分区、额度进度条、房间调度） | `ui/src/modes/bot/BotWorkbench.tsx`、`InspectorSection.tsx`、`inspector-model.ts` |
| BotArk `components/ui/Avatar.tsx`、`ArkGlyphs.tsx`、`Status.tsx`（动态头像的视觉思路：纯色形体、眨眼、呼吸、跟随指针、状态点） | `ui/src/components/CraneBotAvatar.tsx`：Crane 自有 SVG + CSS / requestAnimationFrame 实现；**未使用、未复制 `grokMotionEngine.js`，未从 `app.asar` 提取任何内容**；R17 表情状态机未改动 |
| t3code `apps/web/src/components/Sidebar.tsx`、`sidebar/SidebarThreadRow.tsx`、`SidebarProjectFolderHeader.tsx`、`ConnectionStatusDot.tsx`（按项目分组、状态 / 环境筛选、分支胶囊、未发送草稿标记、归档） | `ui/src/modes/agent/ProjectSidebar.tsx` |
| t3code `RightPanelTabs.tsx`、`RightPanelSheet.tsx`、`DiffPanel.tsx`、`BranchToolbar.tsx`、`GitActionsControl.tsx`（可关闭工具标签与右键菜单、窄屏抽屉、分支 / 环境工具条、Git 操作） | `ui/src/modes/agent/CodeChrome.tsx` |

Claude Code 桌面版（Anthropic）的会话详情卡片（环境 / 上下文 / 改动 / 计划 / 任务 / 子代理 / 连接器）只参考了 https://code.claude.com/docs/en/desktop 的公开文档描述，没有使用其代码或素材。BotArk 与 T3 Code 的 MIT 许可全文见本文件上方对应章节。

## OpenDyslexic（易读字体）

`web/fonts/` 下的三款字体来自 [antijingoist/opendyslexic](https://github.com/antijingoist/opendyslexic)：

| 文件 | 字重 / 样式 |
|---|---|
| `web/fonts/OpenDyslexic-Regular.woff2` | 400 / normal |
| `web/fonts/OpenDyslexic-Bold.woff2` | 700 / normal |
| `web/fonts/OpenDyslexic-Italic.woff2` | 400 / italic |

Copyright © Abbott Vision / Abelardo Gonzalez。以 **SIL Open Font License 1.1** 授权：

- 可以自由使用、研究、修改、再分发（含商用、含随软件打包）；
- 修改后的字体若对外分发，必须同样以 OFL 1.1 发布，且不得使用保留字体名（Reserved Font Name）；
- 不得单独销售字体文件本身。

完整许可见下节，或 <https://scripts.sil.org/OFL>。

> 说明：上游另有 `OpenDyslexicMono` 等变体，其许可为 CC BY 3.0 + Bitstream Vera 的组合，与 OFL 1.1 不同，因此**没有**随 Crane 分发。需要时请自行从上游获取并遵守其许可。

### SIL Open Font License 1.1

```
Copyright (c) 2003-2019, SIL International (https://www.sil.org/)
with Reserved Font Names "OpenDyslexic".

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
https://scripts.sil.org/OFL

-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply to any
document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may include
source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting, or
substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical writer or
other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining a
copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components, in
Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or in
the appropriate machine-readable metadata fields within text or binary
files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the
corresponding Copyright Holder. This restriction only applies to the
primary font name as presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any Modified
Version, except to acknowledge the contribution(s) of the Copyright
Holder(s) and the Author(s) or with their explicit written permission.

5) The Font Software, modified or unmodified, in part or in whole, must be
distributed entirely under this license, and must not be distributed under
any other license. The requirement for fonts to remain under this license
does not apply to any document created using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are not
met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM OTHER
DEALINGS IN THE FONT SOFTWARE.
```

## Source Serif 4 (web/fonts/SourceSerif4-latin-wght.woff2)

Latin subset of Source Serif 4 Variable, © 2014–2023 Adobe (http://www.adobe.com/), with Reserved Font Name
"Source". Licensed under the SIL Open Font License, Version 1.1 (the same licence text reproduced above for
OpenDyslexic). Packaged by Fontsource (@fontsource-variable/source-serif-4 5.3.1).

## Brand icons (assets/brand-icons/, web/brand-icons.js)

Provider and plugin marks come from **@lobehub/icons** (MIT, © 2023 LobeHub, https://github.com/lobehub/lobe-icons),
as collected in **yetone/magpie** `internal/gui/assets/icons` (MIT, © 2026 yetone, https://github.com/yetone/magpie).
Four marks published only as bitmaps (aigocode, gpustack, mlx-serve, zcode) were taken from magpie and scaled to
64 px. `scripts/build-brand-icons.mjs` only normalises the SVG markup (removes titles and sizes, sets monochrome
marks to `currentColor`).

```
MIT License — Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction, including without
limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:
The above copyright notice and this permission notice shall be included in all copies or substantial portions of
the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.
```

The logos themselves are trademarks of their respective owners and are shown only to identify each provider.

## xterm.js

Code 终端的输出使用 xterm.js 与 FitAddon，两者均采用 MIT 许可。

### @xterm/xterm

~~~text
Copyright (c) 2017-2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)
Copyright (c) 2014-2016, SourceLair Private Company (https://www.sourcelair.com)
Copyright (c) 2012-2013, Christopher Jeffrey (https://github.com/chjj/)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

~~~

### @xterm/addon-fit

~~~text
Copyright (c) 2019, The xterm.js authors (https://github.com/xtermjs/xterm.js)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

~~~
