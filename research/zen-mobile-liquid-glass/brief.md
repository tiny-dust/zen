# Zen 手机端布局与液态玻璃材质（Brief）

## 调研问题

Zen Android App（Capacitor + Vue，`apps/ui/src/remote/`）当前的四个 Tab 界面（公共区 / 工作区 / 问询 / 设置）应按什么信息层级与材质策略重构，才能既满足单手、移动端导航与键盘场景，又能让液态玻璃（Liquid Glass）只出现在合理的操作层表面？

## 子问题清单（可判定真伪）

1. Apple HIG 与 Material 3 都要求底部导航项具备明确的选中态与不少于 44–48pt/dp 的触控目标，且一级入口不超过 5 个。
2. 移动端安全区（safe-area-inset-*）必须同时处理状态栏、手势导航条与软键盘，否则输入框会被遮挡。
3. 主流移动 AI 客户端（ChatGPT / Claude / Gemini）把模型选择放在会话内输入区附近，而不是一级 Tab。
4. Android WebView 的 `backdrop-filter: blur()` 在滚动容器上会带来可测量的帧率下降，长列表应避免大面积玻璃。
5. `prefers-reduced-transparency` 与 `forced-colors` 在 Android WebView（Chromium）中可被检测，并应回退到不透明表面。
6. 玻璃表面上的正文对比度需要 ≥ 4.5:1（WCAG AA），低于该值必须提高 tint 密度而不是调整文字透明度。
7. `backdrop-filter: url(#…)`（边缘折射）仅 Chromium 支持，且在某些合成层上会失效或绘制异常。
8. 移动端会话列表应避免嵌套滚动容器，单列列表 + 顶部上下文切换优于双层列表。

## 预算档位

默认档：spawnAgent ≤ 5（含复核与补查），报告引用来源 ≤ 15。

## 产出要求

- 文件：`research/zen-mobile-liquid-glass/REPORT.md`（结论先行 + 分主题论据 + 来源清单）。
- 报告末尾附「给实现 Agent 的专项提示词」，可直接粘贴执行。
- 来源上限 15 条，不得抓取登录墙/付费墙。
