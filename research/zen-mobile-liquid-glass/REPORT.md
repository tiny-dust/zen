# Zen 手机端布局与液态玻璃材质（调研报告）

> 取证文件：`findings/F1.md`（导航、安全区、滚动）、`findings/F2.md`（玻璃材质代价）
> 访问日期：2026-12-01

## 结论

1. **底部导航是正确的一级入口形态**，Apple 与 Android 都要求明确的选中态与 ≥44–48pt/dp 的触控目标；「4 个一级入口」在两端限制内，不需要改成抽屉或汉堡菜单 [1][3][4]。
2. **安全区必须靠 `viewport-fit=cover` + `env(safe-area-inset-*)`**，本地 `apps/ui/mobile/index.html:5` 已带该属性，写入 `padding-bottom` 是可行做法；不要用固定 px 兜底覆盖安全区 [5][6]。
3. **玻璃只能是操作层材质**：`backdrop-filter` 每个元素都会把背后内容压成屏幕空间缓冲区，Chromium 上还会生成独立渲染表面，所以适合「固定条 / 浮层」，不适合铺满长列表 [9][10]。
4. **边缘折射不能当契约**：`backdrop-filter: url(#…)` 仍是无工作组共识的 FPWD，`CSS.supports` 会返回 true 但效果不可靠，只能作为可开关增强 [8][9]。
5. **降级必须写成加法式**：`prefers-reduced-transparency` 仅 Chrome/Edge 119+，`forced-colors` 在 Android 几乎恒为 `none`，所以默认实色、玻璃叠加在 `no-preference` 分支里 [7][11]。
6. **对比度只能靠 tint 密度解决**：WCAG 2.2 SC 1.4.3 要求正文 ≥ 4.5:1，玻璃背后内容等价于背景图，调文字透明度不是合规手段 [12]。

## 分主题论据

### 导航与安全区

- Apple HIG 的 tab bar 规则给出「选中态 + 徽标承载数量」「避免过多一级入口」；iPadOS 的自定义上限不直接迁移到手机，本方案取 4 个入口 [1]。
- Android 无障碍指南要求触控目标 48dp；Android 15 起强制 edge-to-edge，View 层与 Web 层都需要自己处理 insets [3][4]。
- 关键坑：`viewport-fit=cover` 缺失时 `env(safe-area-inset-*)` 取不到有效值；Chrome 也明确建议安全区用 `env()` 而不是写死 padding [5][6]。
- 键盘：Capacitor 提供 keyboard 事件，Android 侧由 `adjustResize` 与 IME inset 决定可视区；输入框必须留在可视区内 [13]。

### 滚动与列表

- Apple HIG 明确要求避免「同方向的滚动视图嵌套滚动视图」；Chrome 的 overscroll 说明也指出滚动链会让内层滚到边界后带动外层 [2][14]。
- 因此手机端只保留**一层滚动容器**（会话列表或消息流），工作区切换放在顶部而不是再嵌一个可滚动列表。

### 玻璃材质

- `backdrop-filter` 的合成代价与元素面积成正比，Chromium 会为其建立额外 render surface [9][10]。
- `backdrop-filter: url(#…)` 只影响 `backdrop-filter` 内的位移图，规范仍是 FPWD；Chromium 解析通过≠可靠绘制 [8]。
- 父级 `opacity < 1` 或 `will-change: opacity/transform` 会形成 backdrop root，让玻璃失效——玻璃容器不要套动效层 [8]。
- `forced-colors` 会强制改写 `background-color` / `box-shadow`，玻璃在强制配色下必须退成实色边框 [11]。

## 实施对照（本次已落地）

| 项 | 落地位置 | 结果 |
| --- | --- | --- |
| 玻璃 token（明/暗、边缘、内光、降级） | `apps/ui/src/remote/glass.css` | 深色走 `--glass-alpha: .42`，`prefers-reduced-transparency` / `forced-colors` 退实色 |
| 顶栏玻璃 | `apps/ui/src/remote/RemoteApp.vue` `.remote-header` | 60px 高、下圆角、贴滚动内容 |
| 底栏玻璃胶囊 | `apps/ui/src/remote/RemoteTabBar.vue` | 悬浮胶囊、安全区 padding、选中态玻璃高亮 |
| 输入框玻璃 | `RemoteApp.vue` `.remote-composer` | `remote-glass--strong`，内容层保持实色 |
| 列表留白 | `.remote-sessions / .remote-inbox / .remote-settings` | 底部 `104px + safe-area`，浮层不遮内容 |

## 专项提示词（交实现 Agent）

> 你是 Zen Android 的资深产品设计师与 Vue 实现工程师。目标：让用户单手在手机上继续桌面对话、切换模型与工具、回答 Agent 问询。不要照搬桌面布局，也不要把整页做成玻璃。
>
> **范围**：只改 `apps/ui/src/remote/` 与 `apps/ui/src/remote/glass.css`。不改协议、不改 `apps/desktop`、`apps/relay`、不改配对与权限行为。
>
> **信息架构**：保留「公共区｜工作区｜问询｜设置」四个底部入口；问询角标与本会话问询卡取同一待答集合；会话列表只有一层滚动，工作区选择放顶部，不要嵌第二个同向滚动容器。
>
> **会话页**：消息正文与代码块保持实色，保证长文可读；输入区是操作层，可玻璃，但必须始终可见可点，键盘弹起时不遮挡发送与问询操作。技能、MCP、模型的 chip 放在输入框上方一行，可横滑，选中项可见可移除。
>
> **材质**：玻璃只用于顶栏、底栏、输入壳三层。数值全部写进 `apps/ui/src/remote/glass.css` 的 token，组件只引用 `remote-glass` / `remote-glass--strong`，不得在组件里写 rgba 或 hex。不要启用 `backdrop-filter: url()` 折射；默认 `blur()` 即可。`prefers-reduced-transparency`、`forced-colors`、缺少 `backdrop-filter` 时才允许退化为同色不透明表面，退化为**加法式**（默认实色，玻璃是增强）。
>
> **硬约束**：正文对比度 ≥ 4.5:1；触控目标 ≥ 48px；不新增依赖；不新增第二套按钮体系，一律用 `components/ui` 原语；不改布局以外的交互文案。
>
> **验收**：小屏（360×740）、键盘弹起、长 Markdown（含代码块）、跨会话待答、深浅主题、减少透明度开关各跑一遍；`pnpm --filter @zen/ui exec vitest run src/remote` 与 `pnpm --filter @zen/ui typecheck` 必须通过。

## 来源

[1] Apple HIG · Tab bars｜https://developer.apple.com/design/human-interface-guidelines/tab-bars/
[2] Apple HIG · Scroll views｜https://developer.apple.com/design/human-interface-guidelines/scroll-views/
[3] Android · Accessibility｜https://developer.android.com/guide/topics/ui/accessibility/apps
[4] Android 15 behavior changes（edge-to-edge）｜https://developer.android.com/about/versions/15/behavior-changes-15
[5] MDN · viewport meta｜https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/meta/name/viewport
[6] Chrome · Edge-to-edge CSS｜https://developer.chrome.com/docs/css-ui/edge-to-edge
[7] caniuse · prefers-reduced-transparency｜https://caniuse.com/wf-prefers-reduced-transparency
[8] Filter Effects 2（backdrop-filter / BackdropRoot）｜https://drafts.csswg.org/filter-effects-2/
[9] MDN · backdrop-filter｜https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/backdrop-filter
[10] Chromium render_surface_impl.cc｜https://chromium.googlesource.com/chromium/src/+/main/cc/layers/render_surface_impl.cc
[11] MDN · forced-colors｜https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@media/forced-colors
[12] WCAG 2.2 · Contrast minimum｜https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html
[13] Capacitor · Keyboard API｜https://capacitorjs.com/docs/apis/keyboard
[14] Chrome · overscroll-behavior｜https://developer.chrome.com/blog/overscroll-behavior
