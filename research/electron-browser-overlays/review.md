# Electron 浏览器弹层调研：独立复核

**结论（2026-11-30）**：五个子问题均有发现覆盖，可以支持“保留 `WebContentsView`、按交互语义或几何压制、不开截图硬依赖、不改开窗策略”的方向。没有发现基础 API 契约互相冲突，但有两处不能直接写成产品事实：**`setVisible(false)` 只承诺不绘制，不承诺焦点或输入隔离；WAI 的模态 Dialog 规则不能套给所有菜单，反过来也不能假定 Zen 所有菜单都是非模态。** 目标版本确认是 **Electron `44.3.0`**，不是“访问当天最新版本”。本轮没有运行 Zen 或跨平台复现。

## 五问覆盖

| 子问题 | 发现 | 复核判定 |
| --- | --- | --- |
| #1 宿主 DOM 能否盖过原生视图 | F1-1～F1-4、F3-1 | **覆盖，可信度高。** 目标 tag 的 Electron 嵌入指南明示 `WebContentsView` 不在 DOM；宿主 CSS / Teleport / HTML top layer 不能跨越原生视图层级。限定为“原生视图在前且几何重叠”，不把第三方案例当作版本证据。 |
| #2 隐藏、截图及限制 | F1-5～F1-11、F2-3 | **覆盖，运行结果未证。** `getVisible()` 不是最终像素、`setVisible()` 不是焦点锁；截图是异步单帧。`stayHidden` 的公开说明谈隐藏窗口/页面可见性语义，不足以保证 `View.setVisible(false)` 时一定能拿到有效新帧。延迟、空帧、输入、辅助技术都应分项验收。 |
| #3 局部几何与模态隔离 | F2-1～F2-3 和 Zen 现状 | **覆盖，存在语义与实现缺口。** WAI APG 支持真正模态 Dialog 的背景隔离；矩形正面积交集是 Zen 对非模态的策略，不是 WAI 规则。必须补查菜单组件的实际 `modal` 模式、产品期望和原生视图输入；不能只看 `role`、`aria-modal` 或卡片大小。 |
| #4 替代方案代价 | F3-1～F3-6 | **覆盖，适合做方向判断。** `webview` 进入 DOM 不代表其访客可按宿主 DOM 管理输入；iframe 同时受宿主与目标限制；OSR 的绘制帧不包含完整输入与无障碍能力。没有 Zen 性能或能力对等数据，不给定量结论、不升格为迁移方案。 |
| #5 网页弹窗与宿主弹层边界 | F2-4～F2-5 和两条 handler | **覆盖。** 站内 DOM 弹层、脚本提示和请求开新窗口是不同机制；guest 对 `window.open` 返回 `deny` 同时另行导航当前视图，与宿主 HTTP(S)/外部 URI 路由并不矛盾。保持策略不变；未审计 URL 安全性，也未验证脚本提示的平台行为。 |

## 冲突与证据时效

| 涉及发现 | 独立复核结果与报告措辞 |
| --- | --- |
| F1/F2/F3 版本口径 | `apps/desktop/package.json:109` 与 `pnpm-lock.yaml:267`–`:268` 均固定 `44.3.0`，[上游正式 release](https://github.com/electron/electron/releases/tag/v44.3.0)及目标 tag 的 `View`、Web Embeds 正文可读取。版本化官方文档可作契约；`latest`、MDN、W3C `main` 是滚动资料，访问日期不是发布日期，也不是 Zen 实测日期。无需引用另一个调研目录中的“当前最新版”说法；如报告给测试结果，另记运行时 `process.versions.electron`。 |
| F1-5 / F1-6 / F2-3 | 复核 [目标 `View` 文档](https://raw.githubusercontent.com/electron/electron/v44.3.0/docs/api/view.md)，文字只说 `hidden from display`；[上游 #54321](https://github.com/electron/electron/issues/54321) 记录的是 `44.4.5` 和 `45.0.0-alpha.11`，Linux X11/Xvfb，且使用 sandbox。它证明该组合可出现“隐藏却获焦”，不是 `44.3.0` 或 Zen 的复现。Issue 关闭不等于修复；`focusOnNavigation: false` 也改变可见时的导航焦点，不能当成默认方案。 |
| F1-2 / F1-7 / F1-8 | 不是契约冲突：已挂载子视图重排与 detach/re-attach 是不同路径。公开 issue 的 macOS `44.3.0` 阴性结果不可外推 Linux；[官方 v44.7.1 发布说明](https://github.com/electron/electron/releases/tag/v44.7.1)确实列出 #54798 的 Linux 重挂修复，不能把回移 PR 当作 `44.3.0` 已获修复的证据，也不能把重挂缺陷归咎于 `setVisible`。 |
| F2-1 / F2-2 与实际菜单 | [W3C Modal Dialog Pattern](https://raw.githubusercontent.com/w3c/aria-practices/main/content/patterns/dialog-modal/dialog-modal-pattern.html)的背景 inert 和 Dialog Tab 规则不等于 [Menu Pattern](https://raw.githubusercontent.com/w3c/aria-practices/main/content/patterns/menubar/menu-and-menubar-pattern.html)；后者用方向键在项目间移动，Tab/Shift+Tab 离开并关菜单。另一方面，已读锁定的 Reka UI `2.10.4` 本地包：`DropdownMenuRoot`、`ContextMenuRoot` 默认 `modal: true`，`MenuRootContentModal` 限制宿主 DOM 的外部指针、滚动与焦点。Zen 的 `apps/ui/src/components/ui/dropdown-menu/DropdownMenu.vue` 转发根属性，`apps/ui/src/components/ui/dropdown-menu/DropdownMenuContent.vue` 走交集 guard；`apps/ui/src/composables/useBrowserOverlayAutoGuard.ts:20`–`:29` 也不是按 Reka 根的 `modal` prop 判定。**因此报告宜写“已确认非模态的弹层按交集；对确有窗口范围隔离要求的弹层按语义”，不要写“所有菜单都按交集”或“所有菜单当作模态 Dialog”。** 默认菜单与 guest 是否存在交互范围不一致尚待实测。 |
| F2 当前代码与触发信号 | `apps/ui/src/composables/useBrowserOverlayAutoGuard.ts:65`–`:80` 已观察匹配弹层/Popper 的内联 `style` 并监听 `transitionend`；不能写成“完全不观察 style”或“wrapper transform 必然漏检”。仍可能漏掉非候选祖先 `style`、单纯 `class`、组件仅位移等；先用实际浮层复现。对这类变动，静态结论需以撰写报告时的检出代码为准。 |
| F1-4 / F1-10 / F1-11；F3 性能推论 | F1-4 第三方 Vue 案例未钉版本且混用名词；F1-11 是 2022 年旧版 Windows 特定时序，正文支持“挂起”测试点，但不代表当前 API 行为；F1-10 `latest` 可说明编码 API，不支持延迟数字。F3-5/6 支持 OSR 的成本类型与输入能力边界，不支持声称所有平台相同或必然更慢。 |

## 一轮可执行补查

| 优先级 | 对应发现 | 可执行 query / 取证方式 | 要补出的结论或验收 |
| --- | --- | --- | --- |
| P0 | F1-5／F1-6、F2-3 | `repo:electron/electron "focusOnNavigation" "ReadyToCommitNavigation"`，对照 `v44.3.0` 的 `docs/api/structures/web-preferences.md`、`shell/browser/api/electron_api_web_contents.cc` 与 #54321；固定实际运行版本后，在 Zen 用本地 HTTP 页面比较 guest 原先有/无焦点、隐藏后主帧导航、宿主已打开模态三种路径。 | 记录 host/guest `focus`/`blur`、`isFocused()`、宿主 `document.hasFocus()`、Tab/Esc、鼠标/滚轮与关闭后归还；macOS、Windows、Linux（可用时分 X11/Wayland）。静态源码能解释路径，不能代替目标平台实测。 |
| P0 | F2-1～F2-3 | `site:w3.org/WAI/ARIA/apg "Menu and Menubar Pattern" "move focus out"`；`site:reka-ui.com "Dropdown Menu" "modal"`；本地核对锁定包的 `DropdownMenuRoot` / `ContextMenuRoot` / `MenuRootContentModal` 和调用点是否覆写 `modal`，再分别开默认菜单、显式非模态菜单与真正模态 Dialog，故意让内容不与 guest 相交。 | 区分视觉遮挡与隔离；点击或滚动 guest 是应通过、应屏蔽还是应只关闭菜单，由组件模式与产品意图决定并写清。不要靠菜单角色猜测，更不要把菜单 Tab 行为改成 Dialog 循环。 |
| P1 | F1-7／F1-8 | `repo:electron/electron "WebContentsView" "#54798" "44.7.1"`，直接用 v44.7.1 release 核验；只有方案涉及重挂时，才比较 Linux `44.3.0` 与 `44.7.1` 上的原位重排和重挂。 | 记录最少“发布说明已确认该回移进入 44.7.1”；没有现场复现就保留 Linux `44.3.0` 的运行结果未验证，不把重挂测试当成隐藏的前置条件。 |
| P1 | F2-2、F2 的几何验证 | `site:developer.mozilla.org getBoundingClientRect ResizeObserver transform viewport`；在现有 guard 上观察贴边/正面积交集、Popper 翻转、仅位置变化、宿主缩放和分数 DPI，比较 DOM 矩形与实际 native bounds。 | 确认何时无谓隐藏、漏盖或闪烁；验证叠层计数与按最新布局恢复。不把 CI DOM 测试视为原生输入验收。 |
| P1（仅保留视觉底图时） | F1-9～F1-11 | `repo:electron/electron "capturePage" "stayHidden" "WebContentsView"`；若无近版可比证据，直接在 `44.3.0` A/B 纯隐藏与隐藏前单次截图，加入未首绘、导航、缩放、空图和迟到帧。 | 记录有效帧、时延、编码/IPC 与内存，失败降级、弹层不等待截图；没做原型则不要报数字。 |
| P2（回归边界） | F2-4／F2-5、F3-1～F3-6 | `repo:electron/electron "setWindowOpenHandler" "target=_blank"`；用受控页分开触发 DOM Dialog、脚本提示、`window.open()`、`_blank`、宿主弹层。只有另立嵌入或实时合成需求，才补搜 `Electron 44.3.0 offscreen paint sendInputEvent focus shared texture` 并测 iframe / OSR。 | 确认路由保持、没有额外窗口；不将脚本提示的平台差异归入宿主 guard 缺陷，也不为本修复做替代架构 PoC。 |

## 汇总约束

| 项目 | 建议 |
| --- | --- |
| 来源预算 | 三份 findings 已列约 20 个不同公开 URL（按相同地址去重），不能整表搬进 ≤15 源的报告。优先引用目标版本官方文档、W3C 两种模式、关键 issue/正式 release 与必要的 MDN 页面；先删第三方 Vue 轶事、旧截图 issue、非必要的 `NativeImage latest` 和重复 API 佐证，再按最终主张裁剪。若采用本复核新核到的 W3C Menu 或 v44.7.1 release，由主会话先追加到对应 findings 后再引用。 |
| 保留为未决 | `44.3.0` 在三平台的焦点与原生输入实际归属、默认 Reka 菜单的产品隔离要求、几何边缘与首帧、PiP 是否需要跨窗口拦截；截图性能只在选用截图方案时验证。 |
