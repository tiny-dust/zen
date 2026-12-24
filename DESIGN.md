---
name: Vela
description: 极致精简、专注编程的 AI Agent 桌面端
colors:
  canvas: "#13161b"
  side: "#191d23"
  sunken: "#191d23"
  raise: "#282e38"
  popover: "#282e38"
  card: "#282e38"
  line: "#343b46"
  line-soft: "#282e37"
  text: "#f0f2f6"
  text-strong: "#f7f9fc"
  muted: "#c9cfd9"
  dim: "#969fad"
  composer-surface: "#20252d"
  send-ink: "#f0f2f6"
  send-ink-fg: "#13161b"
  accent: "#7887f5"
  accent-strong: "#96a1ff"
  accent-fg: "#101321"
  ok-green: "#6cc59a"
  warn-amber: "#e5b567"
  danger-soft: "#f29a8e"
  link-blue: "#94bfd3"
  canvas-light: "#faf9f6"
  side-light: "#f2f0eb"
  text-light: "#211d19"
  accent-light: "#9d3f29"
  legacy-ember: "#ff6a2b"
typography:
  display:
    fontFamily: "MiSans, system-ui, -apple-system, PingFang SC, Microsoft YaHei, sans-serif"
    fontSize: "22px"
    fontWeight: 600
    lineHeight: 1.4
  h1:
    fontFamily: "MiSans, system-ui, -apple-system, PingFang SC, Microsoft YaHei, sans-serif"
    fontSize: "18px"
    fontWeight: 600
    lineHeight: 1.35
  h2:
    fontFamily: "MiSans, system-ui, -apple-system, PingFang SC, Microsoft YaHei, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.35
  section:
    fontFamily: "MiSans, system-ui, -apple-system, PingFang SC, Microsoft YaHei, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.35
  subtitle:
    fontFamily: "MiSans, system-ui, -apple-system, PingFang SC, Microsoft YaHei, sans-serif"
    fontSize: "15px"
    fontWeight: 500
    lineHeight: 1.4
  title:
    fontFamily: "MiSans, system-ui, -apple-system, PingFang SC, Microsoft YaHei, sans-serif"
    fontSize: "14px"
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: "MiSans, system-ui, -apple-system, PingFang SC, Microsoft YaHei, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.55
  caption:
    fontFamily: "MiSans, system-ui, -apple-system, PingFang SC, Microsoft YaHei, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.45
  label:
    fontFamily: "MiSans, system-ui, -apple-system, PingFang SC, Microsoft YaHei, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.4
  micro:
    fontFamily: "MiSans, system-ui, -apple-system, PingFang SC, Microsoft YaHei, sans-serif"
    fontSize: "11px"
    fontWeight: 400
    lineHeight: 1.4
  mono:
    fontFamily: "Maple Mono, SF Mono, ui-monospace, Menlo, Consolas, monospace"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  hairline: "1px"
  window: "0px"
  xs: "6px"
  sm: "8px"
  md: "10px"
  lg: "14px"
  shell: "20px"
  pill: "999px"
components:
  button-primary:
    backgroundColor: "{colors.send-ink}"
    textColor: "{colors.send-ink-fg}"
    rounded: "{rounded.md}"
    height: "32px"
  button-send:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.accent-fg}"
    rounded: "50%"
    height: "32px"
    width: "32px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    height: "32px"
  button-destructive:
    backgroundColor: "{colors.danger-soft}"
    textColor: "{colors.canvas}"
    rounded: "{rounded.md}"
    height: "32px"
---

# Design System: Vela

## 1. Overview

**Creative North Star: "静默而有序的工作台" (The Quietly Ordered Workbench)**

Vela 的界面是一张克制的工作台面：中性表面承载一切，强调色只在真正需要引起注意的地方出现。它不表演智能、不装饰过程，把注意力让给代码、结果和下一步动作。

视觉语言取自 **nomi-ai**（MIT）：层级靠表面明度递进与 1px 发丝线建立，不靠大块颜色；圆角分 6 / 8 / 10 / 14 / 20 五档；正文 14px、次要 13px、标签 12px；控件高 20–40 六档，工具栏与对话头部统一 32px。深色是默认主题（nomi `graphite`），浅色走同一组 token（nomi `light`），不做单独设计。

它明确拒绝营销落地页式的英雄区、装饰性渐变、重复卡片网格、无意义动画，以及把工具调用渲染成命令/参数/说明的调试面板。状态不能只靠颜色：成功、失败、等待、修改必须同时有文字或图标表达。

**Key Characteristics:**

- 深色默认：画布 `#13161b`，侧栏 `#191d23`，抬升面 `#282e38`。
- 强调色随主题：深色靛蓝 `#7887f5`，浅色陶土红 `#9d3f29`；任屏占比 ≤10%。
- 暖橙 `#ff6a2b` 仅作为可选强调色（`data-accent-color="orange"`），不再默认。
- 消息区无气泡：助手内容裸 markdown 铺在背板上，用户消息右对齐弱气泡。
- 聚焦/选中只做颜色或 1px 边框变化，禁止粗圈描边。

## 2. Colors

语义变量是唯一来源（`apps/ui/src/styles.css`）；组件内禁止写死十六进制。

### Surfaces（深色 / 浅色）

| Token | 深色 | 浅色 | 用途 |
|---|---|---|---|
| `--color-bg` / `--color-panel` | `#13161b` | `#faf9f6` | 画布、工作区卡片 |
| `--color-side` | `#191d23` | `#f2f0eb` | 导航轨道、会话面板 |
| `--color-sunken` | `#191d23` | `#f7f5f1` | 下陷区 |
| `--color-raise` / `--color-set-card` | `#282e38` | `#ffffff` | 抬升卡、设置卡片 |
| `--color-popover` | `#282e38` | `#ffffff` | 浮层 |
| `--color-composer-surface` | `#20252d` | `#ffffff` | 输入壳 |
| `--color-line` / `--color-line-soft` | `#343b46` / `#282e37` | `#e5e0d7` / `#efebe4` | 发丝描边 |

### Text 与 Accent

| Token | 深色 | 浅色 |
|---|---|---|
| `--color-txt` | `#f0f2f6` | `#211d19` |
| `--color-mut` | `#c9cfd9` | `#625951` |
| `--color-dim` | `#969fad` | `#685e55` |
| `--color-accent` | `#7887f5` | `#9d3f29` |
| `--color-accent-fg` | `#101321` | `#ffffff` |
| `--agent-success` | `#6cc59a` | `#24684c` |
| `--agent-approval` | `#e5b567` | `#7c4a00` |
| `--agent-danger` | `#f29a8e` | `#a33130` |

### Named Rules

**The One Accent Rule.** 强调色只标记「当前可执行的主动作」与状态强调，任屏占比 ≤10%。铺底色、装饰、标记非交互信息都是错的。

**The Theme-Paired Accent Rule.** 强调色与主题成对：深色用 `#7887f5`，浅色用 `#9d3f29`，由 `:root[data-accent-color="nomi"]` 与 `:root.dark[...]` 分别给出，不写死单值。

**The State-by-Light Rule.** 表面层级靠明度递进 + 发丝线，不靠颜色块。需要颜色才能看出是卡片，说明层级设计失败。

## 3. Typography

**Body Font:** MiSans（fallback: system-ui, -apple-system, PingFang SC, Microsoft YaHei）
**Label/Mono Font:** Maple Mono（fallback: SF Mono, ui-monospace, Menlo, Consolas）

单一无衬线家族承担全部 UI 文字，靠字重与字号建立层级；等宽仅用于代码、模型 ID、路径、设备码。

| 层级 | 字号 / 字重 | 用途 |
|---|---|---|
| Display | 22 / 600 | 页面级主标题 |
| H1 / H2 / Section | 18 / 16 / 16，600 | markdown 标题、卡片标题 |
| Subtitle | 15 / 500 | 弹窗标题、节标题 |
| Title | 14 / 600 | 栏头、会话名 |
| Body | 14 / 400，行高 1.55 | 正文、消息 |
| Caption | 13 / 400 | 辅助说明、字段标签、工具步骤 |
| Label | 12 / 400 | 计数、时间戳、微标签 |
| Micro | 11 / 400 | 微型徽标、快捷键提示 |
| Mono | 13 / 400 | 代码、ID、路径 |

**The One Family Rule.** 不引入第二个 sans 家族；层级靠字重字号，不靠换字体。

## 4. Elevation

静态表面无阴影，靠明度递进；阴影只给浮层：

- `--shadow-composer`：输入壳
- `--shadow-menu`：菜单、下拉
- `--shadow-pop`：弹窗、浮层
- `--shadow-tip`：tooltip

**The Flat-By-Default Rule.** 表面静止时是平的；阴影是状态响应，不是默认装饰。

## 5. Layout

| 区域 | 尺寸 |
|---|---|
| 标题栏 | 44px，横跨整窗，`-webkit-app-region: drag` |
| 导航轨道 | 70px，常驻；会话面板收起后入口仍可达 |
| 会话面板 | 默认 260px（左栏总宽 330，范围 250–490） |
| 聊天内容列 | 768px（消息、附件、审批卡、输入框共用） |
| 信息列 | 350px，窗口 ≥1644px 才显示 |
| 右栏 | 最小 240px，默认窗口 50% 且不超过 480px，拖动上限 75% |
| 底部终端 | 默认收起，展开 42vh（≤360px） |

**空会话**：欢迎区与输入框作为一整块在对话列垂直居中；发送后消息立即出现，回到「滚动区 + 底部输入框」。

**对话阅读**　每条助手回复用一行可展开的摘要收纳已有思考记录与普通工具，默认收起，展开后按执行顺序查看细节。正文保持开放。问答、子任务派发和团队讨论保留在对话中，回答入口仍在输入区。圆桌中央呈现议题与轮次，周围标明成员和状态，点击历史轮次查看详情。窄栏优先保证文字、操作可读。

**服务管理**　启动、停止和重启在原操作附近提供进度和结果。需要决定时明确显示目标和影响，失败提供原因和可重试入口。运行状态以真实实例为准。

**管理与检查**　设置导航接替会话列表，正文在剩余空间内居中。管理页采用标题、操作、分组列表和行内详情，MCP 的工具清单首次打开收起。右栏按面板实际宽度重排，优先露出状态与主操作。服务按仓库路径嵌套，运行标识沿父级汇总，明确区分托管与外部进程及日志来源。

## 6. Components

### Buttons

- 圆角 `--radius-md`（10px）；高度走 `--control-h-*`：默认 32，`sm` 28，`xs` 24，`icon` 与默认同档。
- Primary：反色 `--color-send` 底 + `--color-send-fg` 字。发送按钮用 `--color-accent` 圆形，空输入为禁用灰。
- Hover 降一档透明度；键盘聚焦只做 1px 边框色变化；图标按钮 hover 只变图标色。

### Inputs

- 圆角 `--radius-md`，高度 32，底色 `--color-input-bg`，描边 `--color-input-border`。
- 聚焦仅边框色变化；错误用 `aria-invalid` 描边 + 文案。

### Cards / Overlays

- 卡片 `--radius-lg`（14px）+ `--color-set-card`，静止无阴影。
- 弹窗 `--radius-lg` + `--shadow-pop`；菜单/下拉 `--radius-md` + `--shadow-menu`。

### Signature Component: Chat Composer

`--color-composer-surface` 壳面 + `--shadow-composer` + 发送强调圆钮；下方居中「内容由 AI 生成，请注意核实」。这是唯一允许大面积出现强调色的地方。

## 7. Do's and Don'ts

### Do

- 用语义变量取色，用 `--radius-*`、`--control-h-*`、`--font-size-*` 取尺度。
- 同排控件同档；同一变体在不同屏幕长得一样。
- 状态用文字 + 图标 + 结构共同表达。
- 聚焦只做 1px 边框或底色一档变化。
- 助手消息裸铺在背板上（无气泡、无头像、无角色标签）。

### Don't

- 用营销式英雄区、装饰渐变、重复卡片网格、无意义动画。
- 把工具调用渲染成只有命令/参数的调试面板，隐藏真实结果或 diff。
- 用 `border-left/right > 1px` 做彩色侧边条。
- 用 `background-clip: text` 渐变文字。
- 给静止卡片同时加 1px 描边和 ≥16px 模糊大阴影。
- 在组件里写死十六进制色值。
- 引入第二个 sans 字体家族。
- 把暖橙 `#ff6a2b` 当默认强调色（它只是可选主题）。

## 交付与验收

<!-- design-atlas:v1 -->
- 受众与任务：在桌面多窗格中持续读写的开发者；先判断当前会话状态、模型最终回复与真实文件/命令结果，再决定审批或继续。目标是在长路径、长命令和密集工具调用下仍能一眼分辨"结论"与"过程"。
- 场景推演：用户在同一会话里经历提问、计划、执行命令、改文件、委派子代理与验证。旧版 nomi/miMo 的圆角壳体、暖色强调与厚重卡片干扰阅读，且 Rust/Tauri 原生实现与 Electron 工作台分叉。本轮统一回 Electron 工作台，按 Codex 桌面式安静界面重做。
- 方案比较：A 为"Codex 平面工作台"：单色石墨表面、1px 发丝分隔、左侧 56px 图标轨 + 会话栏、中间无壳消息流、右侧独立工具面板，全部由 shadcn-vue 原语组合；B 为"卡片化仪表盘"：每个区域独立圆角卡片、强调色徽标和阴影。选择 A，因为长会话阅读时视觉噪声最低，消息、工具输出与文件差异共享同一平面，窄窗只需收起左右栏，不需要重排卡片；B 会把过程信息切成过多容器并挤压正文宽度。
- 方向：安静、紧凑、可核对的 Codex 风格开发者工作台。第一焦点是当前会话正文与真实结果，第二焦点是会话/项目切换与右栏工具；放弃大圆角壳体、装饰渐变、暖橙主强调、重阴影和双击卡片。
- 系统与主题：以 `apps/ui/src/workbench.css` 的 `[data-theme-style=codex]` 令牌为主：浅色画布/面板 #ffffff、侧栏 #f7f7f8、正文 #1a1a1a、发丝线 #e6e6e6；深色画布/面板 #1f1f1f、侧栏 #171717、正文 #ececec、发丝线 #343434；默认强调色收敛为墨色 `--color-txt-strong`，语义色仅用于成功/审批/错误。圆角 6/7/9/12，浮层仅保留轻阴影；保留 nomi/glass/neumorphic 作为可选主题但不作为默认。
- 排版与布局：系统中文与 MiSans 回退，代码 Maple Mono 回退等宽；UI 13px / 正文 14px / 辅助 12px / 标题 14–16px，等宽数字用于耗时、计数与行号。顶栏 44px，轨道 56px，会话栏 260px，右栏 240–480px，消息列上限 760px，左右栏可拖拽并在 1644px 以下收起信息列。窄窗 880px 自动收起右栏或左栏，保证消息列 ≥420px。
- 组件复用：全工作台统一使用 `apps/ui/src/components/ui` 的 shadcn-vue 原语：Button、Card、Badge/Tag、Collapsible、Separator、ScrollArea、Input、Textarea、Select、Dialog、DropdownMenu、Tabs、Tooltip、Kbd、Progress、Command、Popover。消息列表复用 Collapsible（过程阶段/工具行）、Card（文件差异、计划、上下文压缩、审批与问答）、Separator（消息与工具分组）、Tag（状态与文件类型）、Button（操作与跳转）；优先扩展现有原语变体与令牌，不再新增手写控件或第二套样式。
- 交互与可访问性：消息与工具行可键盘展开/收起，焦点使用 1px 边框或底色一档变化；运行中可停止并保留已生成内容；工具失败、拒绝、取消与审批中同时用文字和语义状态表达；长命令与路径保留可辨尾部并可打开文件；流式输出不打断用户上滚阅读；减少动态时取消滚动平滑与旋转动画。
- 体验目标：开发者能在一屏内分清用户提问、助手最终回复、折叠的过程阶段、工具调用与真实结果；能用 shadcn-vue 组件保持一致的操作反馈，不再在 Rust 原生端与 Electron 端维护两套 UI。
- 验收：在 1280×860 与 1024×820 检查会话空态、消息流、工具展开、文件 Diff、委派卡、上下文压缩与右栏标签；验证设置页与资源页的 Card/Button/Input/Select/Dialog 组合、键盘焦点与深浅主题；运行 `pnpm --filter @vela/ui typecheck`、全量单元测试与 `pnpm --filter @vela/ui build`。
- 决策记录：2026-12-24 用户明确要求"删除之前 rust 分支和相关产物、改动，基于 shadcn-vue 组件实现 UI 的重构，允许按 Codex 风格重做视觉定稿并落地"。删除 `codex/vela-rust-tauri` 分支、`apps/native`、`apps/ui/native`、`apps/ui/src/native`、`rust-toolchain.toml` 与 native 构建脚本，恢复 Electron 工作台为唯一实现；按 Codex 平面工作台方向与 shadcn-vue 原语统一重构全工作台与消息列表。影响全部 `apps/ui` 页面、主题令牌与聊天组件。2026-12-24 复核后按实际 Codex 令牌修正实测断言（标题栏浅色 #fff / 深色 #1f1f1f、消息列 760px），不改变视觉方向。
- 依据：ai-20「流式输出与停止」保留中断与已生成内容；ai-19「生成内容可追溯」让工具与产物可展开核对；component-22「工具面板与抽屉」保持右栏上下文；layout-06「视觉层级」以面积与明暗区分正文与过程；type-25「数字排版 · 等宽数字」稳定耗时与计数对齐。
- 实测：{"widths": [1024, 1280], "schemes": ["light", "dark"], "ready": "[data-testid=app-rail]", "styles": [{"width": 1024, "scheme": "light", "selector": "body", "property": "font-size", "equals": "14px"}, {"width": 1024, "scheme": "light", "selector": ".workbench-titlebar", "property": "background-color", "equals": "rgb(255, 255, 255)"}, {"width": 1024, "scheme": "light", "selector": "[data-testid=app-rail]", "property": "width", "equals": "56px"}, {"width": 1024, "scheme": "dark", "selector": "body", "property": "font-size", "equals": "14px"}, {"width": 1024, "scheme": "dark", "selector": ".workbench-titlebar", "property": "background-color", "equals": "rgb(31, 31, 31)"}, {"width": 1024, "scheme": "dark", "selector": "[data-testid=app-rail]", "property": "width", "equals": "56px"}, {"width": 1280, "scheme": "light", "selector": "body", "property": "font-size", "equals": "14px"}, {"width": 1280, "scheme": "light", "selector": ".workbench-titlebar", "property": "background-color", "equals": "rgb(255, 255, 255)"}, {"width": 1280, "scheme": "light", "selector": "[data-testid=app-rail]", "property": "width", "equals": "56px"}, {"width": 1280, "scheme": "dark", "selector": "body", "property": "font-size", "equals": "14px"}, {"width": 1280, "scheme": "dark", "selector": ".workbench-titlebar", "property": "background-color", "equals": "rgb(31, 31, 31)"}, {"width": 1280, "scheme": "dark", "selector": "[data-testid=app-rail]", "property": "width", "equals": "56px"}, {"width": 1280, "scheme": "light", "selector": ".chat-thread", "property": "max-width", "equals": "760px"}, {"width": 1280, "scheme": "dark", "selector": ".chat-thread", "property": "max-width", "equals": "760px"}], "steps": [{"action": "click", "selector": "[data-toggle-sessions]"}, {"action": "visible", "selector": "[data-testid=app-rail]", "inView": true}, {"action": "click", "selector": "[data-toggle-sessions]"}, {"action": "visible", "selector": "[data-testid=app-rail]", "inView": true}]}
<!-- /design-atlas:v1 -->
