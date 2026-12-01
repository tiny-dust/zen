# Zen 内置浏览器与宿主弹层：Electron 44.3.0 调研

## 结论

1. **保留 `WebContentsView`。** 它不是宿主 DOM 的一部分；提高 Vue 弹层的 `z-index` 或把弹层 Teleport 到 `body`，都不能越过原生视图层级。[1][2]
2. **区分局部弹层与模态。** 非模态弹层按实际内容矩形判断遮挡，未重叠不隐藏网页；真正的宿主模态应隔离整个窗口的背景，不能用卡片是否碰到网页来决定。`role="dialog"` 本身不等于模态。[2][3][4]
3. **隐藏不是焦点保证。** `setVisible(false)` 只承诺不绘制。公开 Linux 案例发生在其他版本或采用移除/重挂方式，不能直接当成 Zen 当前版本的复现。[2][5][6]
4. **本轮不换架构、不加截图、不改变网页开窗策略。** 静态截图不是实时可交互的页面；iframe 会受站点嵌入政策限制；`webview` 官方不推荐，离屏渲染需要另行解决交互和合成。[7][8][9][10][11][12]

## 实施与取舍

| 场景 | 本轮处理 | 仍需验证 |
| --- | --- | --- |
| Zen 顶栏菜单、局部弹层 | 顶栏两个对应菜单改为非模态；判断使用实际弹层内容而非定位包装层。调整弹层位置、滚动或浏览器区域变化时重新计算。[2][4] | 目标屏幕缩放下，贴边、移动、动画和快速切换不闪烁。 |
| 浏览器设置、地址联想 | 复用组件级几何守卫，只在实际交叠时暂时压制原生视图；弹层消失后恢复。 | 页面不刷新、不丢滚动状态；关闭多个叠层后，只在最后一个压制来源释放时恢复。 |
| Zen 宿主模态 | 保留现有压制路径；不因卡片与网页分离而提前恢复。模态语义与焦点管理仍需分开验收。[2][3] | 网页输入框已聚焦时打开模态；验证鼠标、滚轮、Tab/Esc、关窗后焦点顺序。 |
| 网页自己的弹层或开新窗口 | 与 Zen 宿主弹层分开；既有窗口策略不变。[11][13] | 若站点弹窗仍异常，单独提供站点与操作步骤。 |

## 备选方案

| 方案 | 不在本轮采用的原因 |
| --- | --- |
| 隐藏时显示静态截图 | 需要捕获、编码和显示；可能过期、失败或显示敏感网页内容。若以后需要静态背景，应可降级并且不能阻塞开弹层。[7] |
| 迁移到 iframe 或 `webview` | iframe 无法保证开放网页的嵌入；`webview` 涉及跨进程事件、焦点和稳定性，不是替代 CSS 修补。[1][8][9] |
| 离屏渲染 | 改善合成控制，但需处理像素/纹理传输、输入、IME 和无障碍。只有确认需要实时跨层合成才值得独立评估。[7][10] |

## 未决问题

- 锁定版本下 macOS、Windows、Linux 的真实重绘、焦点归属和键盘输入仍需在 Electron 实机验证；DOM 回归测试不覆盖原生合成。
- 不把所有组件默认菜单视为非模态：本轮只明确调整相关顶栏菜单，其他入口仍需结合其语义验收。独立 PiP 的跨窗口模态策略不在本轮修改范围。
- 不依据新版本的公开个案推断锁定版本存在同一个 Electron 缺陷；升级可独立评估，不是本轮的必要条件。

## 来源（查阅 2026-11-30）

| 编号 | 来源 |
| --- | --- |
| [1] | [Electron 44.3.0 — Web Embeds](https://raw.githubusercontent.com/electron/electron/v44.3.0/docs/tutorial/web-embeds.md) |
| [2] | [Electron 44.3.0 — View](https://raw.githubusercontent.com/electron/electron/v44.3.0/docs/api/view.md) |
| [3] | [W3C WAI-ARIA APG — Modal Dialog](https://raw.githubusercontent.com/w3c/aria-practices/main/content/patterns/dialog-modal/dialog-modal-pattern.html) |
| [4] | [MDN — getBoundingClientRect](https://developer.mozilla.org/en-US/docs/Web/API/Element/getBoundingClientRect) |
| [5] | [Electron #54321 — 隐藏视图的导航焦点个案](https://github.com/electron/electron/issues/54321) |
| [6] | [Electron #54626 — 原生视图重挂的绘制个案](https://github.com/electron/electron/issues/54626) |
| [7] | [Electron 44.3.0 — WebContents](https://raw.githubusercontent.com/electron/electron/v44.3.0/docs/api/web-contents.md) |
| [8] | [MDN — CSP frame-ancestors](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy/frame-ancestors) |
| [9] | [Electron 44.3.0 — webview](https://raw.githubusercontent.com/electron/electron/v44.3.0/docs/api/webview-tag.md) |
| [10] | [Electron 44.3.0 — Offscreen Rendering](https://raw.githubusercontent.com/electron/electron/v44.3.0/docs/tutorial/offscreen-rendering.md) |
| [11] | [Electron 44.3.0 — Opening windows](https://raw.githubusercontent.com/electron/electron/v44.3.0/docs/api/window-open.md) |
| [12] | [MDN — X-Frame-Options](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/X-Frame-Options) |
| [13] | [MDN — HTMLDialogElement.showModal](https://developer.mozilla.org/en-US/docs/Web/API/HTMLDialogElement/showModal) |

逐条取证见 `findings/F1.md`、`findings/F2.md`、`findings/F3.md`；独立复核见 `review.md`。
