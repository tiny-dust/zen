# 用便宜模型执行「无脑操作」是否划算：可行性调研

访问日期：2026-12-03 · 范围：仓库已安装 AI SDK 7、官方最新文档、公开资料

## 结论先行

1. **技术可行，但「每步换模型」不是免费的**：AI SDK 7 的 `prepareStep` 支持按步覆盖 `model`、`tools`、`messages`。但切换模型会让 prompt 缓存失效（Anthropic 模型级缓存、OpenAI 按模型/前缀命中），重付一次全量输入价格。[1][2][4][5]
2. **最省钱的不是「换便宜模型继续推理」，而是「不推理」**：当路径、补丁、命令、参数都已确定时，直接调用工具属于确定性执行，不需要任何模型 token。这一层的节省是整轮费用，且没有缓存损失。[1]
3. **值得交给 A 模型的是「低成本但仍需理解」的批量活**：日志归纳、批量提取、机械改写、格式化。它们可以只给必要上下文（切片而不是整段历史），避免把主会话全量上下文喂给另一个模型。[4][6]
4. **判断权必须留在 P**：补丁冲突、测试失败归因、目标不明确、超出批准范围，都必须回到贵模型；否则省下的 token 会用重试和错误修复还回去。[3][6]
5. **跨供应商换模要额外谨慎**：消息格式、工具调用结构、缓存语义都不同，切换点需要显式适配，否则会静默丢上下文或工具结果。[2][4]

## 三条路线对比

| 路线 | 实现方式 | 省在哪里 | 风险 |
|---|---|---|---|
| A. P 规划 → A 接管整轮 | 一轮请求用 A 模型跑完 | 单轮成本最低 | 判断力下降；返工成本高；缓存全失效 |
| B. P 按任务调用受限 A | 子 Agent + 小模型 + 少量上下文 | 主会话上下文不膨胀，缓存基本保住 | 需要拆分得当；子 Agent 也要工具权限隔离 |
| C. 程序直接执行确定性步骤 | 计划里给出结构化指令，代码校验后直接调工具 | **零模型 token** | 只适用于已确定参数的步骤 |

**推荐组合：C 为主，B 为辅，A 仅用于低风险整段任务。** 也就是「P 判断 → 程序执行确定步骤 → A 处理需要一点理解的批量活 → 异常回 P」。

## 工程落点（本仓库）

- AI SDK 已在用 `ToolLoopAgent`，`stopWhen: isStepCount(1)` 由外层逐步驱动，因此**可以在步边界决定下一步用哪个模型**，不必改造整个循环。[1]
- 已有 P/A 阶段选择（`resolvePhaseModel`）与专家子 Agent 链路（`MultiAgentOrchestrator`），路线 B 可以直接复用，不需要新抽象。
- 路线 C 需要一份「结构化执行指令」：命令、目标文件、补丁片段、预期结果。这与现有的权限校验/审批层可以对接，但**必须先有审批归属**才能落地。

## 尚缺的证据

- 没有做真实供应商付费实测：总费用、完成率、重试率、耗时四项指标都缺。
- 缓存命中率的实际数值依赖供应商实现，公开资料只给出折扣区间，不构成精确预算。

## 来源

[1] AI SDK · Loop Control（`prepareStep` 可按步改 model/tools/messages）｜https://ai-sdk.dev/docs/agents/loop-control｜2026-12-03
[2] Vercel · AI SDK 7 发布说明（每步性能统计）｜https://vercel.com/blog/ai-sdk-7｜2026-12-03
[3] Vercel AI SDK Agent Patterns: stopWhen / prepareStep（换模型、改工具集）｜https://callsphere.ai/blog/vw3g-vercel-ai-sdk-v5-agent-patterns-stopwhen-preparestep｜2026-12-03
[4] OpenAI · Prompt caching 指南（模型/工具/设置变化导致无法复用）｜https://developers.openai.com/api/docs/guides/prompt-caching｜2026-12-03
[5] Prompt Caching Guide 2026: Why Switching Models Mid-Session Wastes Money｜https://cldnavi.com/en/blog/prompt-caching-model-switch-guide-2026/｜2026-12-03
[6] Don't Break the Cache: An Evaluation of Prompt Caching｜https://arxiv.org/html/2601.06007v2｜2026-12-03
