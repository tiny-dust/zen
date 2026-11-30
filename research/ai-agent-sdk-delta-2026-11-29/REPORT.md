# Zen：AI / Agent / AI SDK 增量调研与候选更新（2026-11-29）

本报告是 `research/ai-agent-sdk-update-2026-11/REPORT.md`（访问截止 2026-11-19）的增量，只写新增、变化和上一轮遗留项的现状。第 1—8 节是确认范围之前写的调研结论；确认后已落地 A、C、D、E 四项并完成 B 的静态核查，结果见第 9 节。

## 结论先行

1. **本轮最值得先查的是一个上一轮没发现的兼容风险：新一代 Claude 会拒绝「思考块之前的历史被改过」的请求，而 Zen 的工具结果清理和摘要压缩正是改历史的操作。** 官方约定是确定的，Zen 是否真的触发尚未实测；已安装的 SDK 里有现成的应对选项。[3][6]
2. **仍然不需要为了「版本新」升级 AI SDK。** `ai` 从 7.0.169 到 7.0.184 的记录已逐条读过：落在 Zen 使用路径上的只有审批回放入参、OpenAI Responses 大事件、GPT-6.2 声明三条，都不是 Zen 当前会触发的已知故障。[6][7]
3. **图片输入的弃用写法可以立刻迁移，两行改动、不依赖升级。** 告警的唯一来源已定位；另一处 `type: "image"` 是直连 Anthropic 的原始报文，不需要动。[6]
4. **模型目录落后了一批：** `claude-fable-5-2`、`claude-haiku-5-5`、`claude-sonnet-5-5`、`claude-opus-5-5`、`gpt-6.2-astra` / `gpt-6.2-sol`、`gemini-4-*` 都不在种子目录里；`gemini-2.5-pro` / `gemini-2.5-flash` 自 2026-12-01 起会被官方转到别的模型。[3][4][5]
5. **上一轮遗留的三项（MCP 单请求取消、摘要与修复请求计量、工具定义成本测量）都仍未实现，改动点已精确定位。** MCP 取消的规范约定已读到原文，但 Zen 的 HTTP 路径所声明的旧版本规范还没读，实现前要补。[1][2]

## 1. 范围与可信边界

| 字段 | 口径 |
| --- | --- |
| 访问日 | 2026-11-29；发布日期只写原文读到的 |
| 证据 | 9 个外部来源（5 个官方网页 + 4 个 npm 包内的 `CHANGELOG.md`）、本地源码与已安装 SDK 产物、两条基线测试 |
| 预算偏差 | 立项时定的是 3 个子 agent、8 个来源。实际 3 个子 agent 中 2 个因供应商接口报错（`cache_control: Extra inputs are not permitted`）中断：F2 在中断前已写完文件；F1 没有产出，由主 agent 直接读它已下载的变更记录补上，来源因此多出 1 个。没有做独立复核，只由主 agent 对关键结论做了本地交叉核对（见第 5 节） |
| 没有做的 | 没有发真实模型请求；没有改代码、装依赖、升级或做 Git 操作；Windows / Linux 未实测 |

## 2. 与上一轮相比，新增或变化了什么

| 主题 | 上一轮 | 本轮 |
| --- | --- | --- |
| AI SDK 版本 | latest 7.0.177，未读逐版本记录 | latest 7.0.184；7.0.170—7.0.184 及三个 provider 包的记录已逐条读过，见 `findings/F1.md` [6][7][8][9] |
| 新模型 | 明确没做 | 读了三家官方发布记录：Anthropic 5.2 / 5.5 系、OpenAI GPT-6.1 / 6.2、Gemini 4 系；2026-11-19 之后没有读到新的通用编码模型 [3][4][5] |
| 思考块与历史改写 | 未涉及 | 新发现：前缀检查，`claude-fable-5-2` 对所有账号强制 [3] |
| MCP 取消 | 只说「发取消不保证远端停止」 | 读到规范原文：方法名 `notifications/cancelled`，参数 `requestId` 与可选 `reason`；新旧版本在「谁能发」「HTTP 怎么取消」上不一致 [1][2] |
| 按需加载工具定义 | 只有 Anthropic 一家 | Gemini 也推出了（预览），Anthropic 另有「对话中途改工具不破坏缓存」的 beta；都绑定各家自己的接口 [3][5] |
| 图片 part 告警 | 「先定位来源」 | 已定位，迁移写法已在本地 SDK 产物里核实 |
| 计量 | 摘要与修复请求未计量 | 另发现子 Agent 的用量也不入库，缺口比上一轮估计的大 |

## 3. 候选更新

每项的现状证据、改动点和测试位置见 `findings/F3.md`；这里只给判断。

| 编号 | 候选 | 为什么值得做 | 风险与前提 | 规模 |
| --- | --- | --- | --- | --- |
| A | 图片 part 迁移 | 消除弃用告警；SDK 将来移除旧写法时图片输入不会失效 | 低。必须用「data URL 字符串 + `mediaType: "image"`」；照抄弃用提示里的带标签写法并塞入 data URL 会被 SDK 直接抛错。已落库的旧会话回放时告警仍在，功能不受影响 | `packages/agent-core/src/agent-session.ts` 2 行；现有测试可直接回归 |
| B | 思考块前缀检查：先验证，再决定是否修 | 若成立，用新 Claude 的长会话在第一次清理或压缩后会直接 400，是本轮影响最大的一条 | **是否触发是推断，未实测。** 验证需要用 `claude-fable-5-2` 或 `claude-haiku-5-5` 发真实请求（会产生费用）。修法是在 adaptive 思考选项里加 `blockBinding: { prefixMismatchBehavior: "drop_block" }`；SDK 会随之自动加一个 beta 请求头，第三方网关是否接受未知 | 修复本身约 1 个文件数行 + 测试；验证需要你提供可用的供应商配置 |
| C | 模型目录补新 ID | 新模型不在目录时，能力靠名字猜，实测 `claude-haiku-5-5`、`claude-fable-5-2` 会被猜成不支持推理和视觉 | 低。有出处可直接填的只有：`claude-fable-5-2`、`claude-haiku-5-5`、`claude-opus-5-5` 为 1M 上下文 / 128k 输出，`gemini-4-neon` 为 1M 上下文。其余模型的窗口和档位要先读各自的模型页。`gemini-2.5-pro` / `gemini-2.5-flash` 建议标注弃用 | `apps/desktop/src/main/model-catalog-west.ts`、`model-catalog-openai.ts` 及其测试 |
| D | 摘要与修复请求计量 | 看清压缩和入参修复的真实开销 | 低到中。必须给用量事件加来源字段，否则界面上的上下文占用和气泡用量会被摘要请求的数字顶掉。子 Agent 用量不入库是否一并处理需要你定 | 5—7 个文件，跨 3—4 个包，不需要数据库迁移 |
| E | MCP 单请求取消 | 取消运行后不再留下挂起的请求和最长 30 秒的等待 | 中。HTTP 发包失败目前会拒绝同一连接上的全部挂起请求，不先改这里，取消一个会连带杀掉其他；旧 SSE 协议只能靠通知；远端不保证停止。实现前要补读 `2025-03-26` 规范的取消与传输章节 | 6 个产品文件 + 5—6 个测试文件，跨 3 个包 |
| F | AI SDK 同批升级到 7.0.184 | 拿到审批回放入参修复、Responses 大事件修复、GPT-6.2 声明 | 中。四个包要同批升，还要同步改 `pnpm-workspace.yaml` 的放行名单；升级后要跑全量测试并用真实供应商各验一次。没有读到必须升级的理由 | 3 个清单文件 + 锁文件 |
| G | 工具定义成本测量 | 为以后是否做工具筛选提供数据 | 很低，但本身不带来用户可见的改进。另发现 MCP 工具除了进工具表，还在系统提示里重复列了一遍 | 1—3 个文件 |

### 建议的首批

**A + C（只填有出处的部分）+ B 的验证。** A 和 C 风险低、互不依赖、不需要真实请求就能测；B 先验证再决定要不要改，因为修法会给请求多加一个 beta 头，不该在没确认问题存在时默认打开。D 和 E 各自独立，适合作为第二批；F 和 G 没有紧迫性。

## 4. 仍然不建议做的

| 项目 | 原因 |
| --- | --- |
| 换 Agent 框架、接入各家的托管 Agent 或服务端会话 | 上一轮结论不变；本轮读到的新机制（Anthropic 消息线程与按需压缩、OpenAI 托管 Agents、Gemini 工具检索）都绑定单一厂商接口，且多为 beta 或预览 [3][4][5] |
| 现在就做按需暴露工具 | 多了两家的佐证，但都不是跨厂商通用的参数；仍应先做 G 的测量 |
| 捎带升级 `@ai-sdk/vue`、`@ai-sdk/mcp` | 变更记录没读；`@ai-sdk/mcp` 在 Zen 里装了但没用到，升级不会改善自建传输 |

## 5. 主 agent 做过的交叉核对

| 核对项 | 结果 |
| --- | --- |
| npm latest 与已安装版本 | 直接读 `https://registry.npmjs.org/<包>/latest` 与各包已安装的 `package.json`：`ai` 7.0.184 对 7.0.169，`@ai-sdk/anthropic` 4.0.111 对 4.0.102，`@ai-sdk/openai` 4.0.125 对 4.0.114，`@ai-sdk/openai-compatible` 3.0.96 对 3.0.90 |
| 已安装的 Anthropic provider 是否认识新模型 | 在产物里检索：认识 `claude-fable-5-2`、`claude-haiku-5-5`、`claude-sonnet-5-5`、`claude-opus-5-5`，不认识 `claude-mythos-5-2`。所以用这几个新模型不需要升级 |
| 已安装的 SDK 是否有前缀检查的应对选项 | 有：`node_modules/.pnpm/@ai-sdk+anthropic@4.0.102_zod@4.6.2/node_modules/@ai-sdk/anthropic/dist/index.js:1372-1375`，写入请求在 `:4583`，加 beta 头在 `:4741` |
| Zen 是否处理了思考块 | 在 `packages/agent-core/src/agent-session.ts`、`context-overflow.ts`、`model-history.ts` 里没有检索到剥离思考块或设置 `blockBinding` 的代码；模型返回的消息在 `agent-session.ts:1414-1416` 原样进入历史，工具结果清理在 `:1489-1494` 改写较早消息 |
| 种子目录里最新的模型 ID | `apps/desktop/src/main/model-catalog-west.ts` 最新为 `claude-fable-5-1`、`claude-opus-5`、`claude-sonnet-5`、`gemini-2.5-*`；`model-catalog-openai.ts` 最新为 `gpt-6-astra` |
| 基线测试（F3 实跑，主 agent 未重跑） | agent-core 27 个文件、392 个测试全过；mcp-client 4 个文件、49 个测试全过 |

## 6. 未决问题

| 问题 | 影响与处理 |
| --- | --- |
| Zen 在新 Claude 上清理或压缩后是否真的 400 | 决定候选 B 要不要修。需要真实请求验证；另一个不花钱的间接办法是查 AI SDK 回放历史时是否带上思考块及其签名，本轮没查 |
| `2024-11-05`、`2025-03-26` 两个 MCP 规范版本的取消与传输章节 | 这是 Zen 的 HTTP 路径实际声明的版本，决定 HTTP 取消时要不要补发通知。做候选 E 之前补读 |
| 各新模型的上下文窗口、输出上限、推理档位 | 发布记录里只写明了少数几个；其余要读各自的模型页才能填进目录 |
| GPT-6.1 / 6.2「工具调用只能走 Responses API」对兼容接法的影响 | 官方说法确定；第三方网关是否同样限制未知。Zen 对 Claude 已有「自动改走原生协议」的先例，可参照，但未列入本轮候选 |
| 各版本的发布日期 | 变更记录不含日期，本轮没查 npm 的时间字段；不影响结论 |
| 上一轮引用的两篇 Anthropic 工程文章是否有后续 | 没复查 |
| 审批回放入参修复是否与 Zen 有关 | 取决于 Zen 的工具 schema 是否会就地改写入参，未核查 |

## 7. 产出文件

| 文件 | 用途 |
| --- | --- |
| `research/ai-agent-sdk-delta-2026-11-29/brief.md` | 范围、子问题、预算 |
| `research/ai-agent-sdk-delta-2026-11-29/findings/F1.md` | AI SDK 逐版本变更与升级判断 |
| `research/ai-agent-sdk-delta-2026-11-29/findings/F2.md` | 模型、Agent 实践、MCP 规范的官方原文证据 |
| `research/ai-agent-sdk-delta-2026-11-29/findings/F3.md` | Zen 源码现状、改动点、测试位置、基线 |
| `research/ai-agent-sdk-delta-2026-11-29/REPORT.md` | 本报告 |

## 8. 来源

访问日均为 2026-11-29。

| 编号 | 标题｜URL |
| --- | --- |
| [1] | MCP 规范 2026-07-28 Cancellation｜https://modelcontextprotocol.io/specification/2026-07-28/basic/utilities/cancellation |
| [2] | MCP 规范仓库 2025-06-18 schema｜https://raw.githubusercontent.com/modelcontextprotocol/modelcontextprotocol/main/schema/2025-06-18/schema.ts |
| [3] | Claude Platform release notes｜https://platform.claude.com/docs/en/release-notes/overview |
| [4] | OpenAI API Changelog｜https://developers.openai.com/api/docs/changelog.md |
| [5] | Gemini API Release notes｜https://ai.google.dev/gemini-api/docs/changelog.md.txt |
| [6] | npm 包 `ai@7.0.184` 内 CHANGELOG｜https://registry.npmjs.org/ai/-/ai-7.0.184.tgz |
| [7] | npm 包 `@ai-sdk/openai@4.0.125` 内 CHANGELOG｜https://registry.npmjs.org/@ai-sdk/openai/-/openai-4.0.125.tgz |
| [8] | npm 包 `@ai-sdk/anthropic@4.0.111` 内 CHANGELOG｜https://registry.npmjs.org/@ai-sdk/anthropic/-/anthropic-4.0.111.tgz |
| [9] | npm 包 `@ai-sdk/openai-compatible@3.0.96` 内 CHANGELOG｜https://registry.npmjs.org/@ai-sdk/openai-compatible/-/openai-compatible-3.0.96.tgz |

## 9. 已落地的更新与自测（2026-11-30）

用户确认的范围是 A、B（只做静态核查）、C、D、E；没有升级依赖，没有做 Git 操作。

| 项 | 结果 | 详情 |
| --- | --- | --- |
| A 图片输入新写法 | 已改。弃用告警从 1 条变为 0 条 | `packages/agent-core/src/agent-session.ts` |
| B 思考块前缀检查 | 只做了静态核查，没有改代码。前提条件全部存在，但没有用真实请求复现 | `findings/F4.md` |
| C 模型目录 | 新增 4 个条目，2 个 Gemini 条目显示名加弃用后缀。**只对目录表为空的安装生效** | `findings/F6.md` |
| D 摘要与修复请求计量 | 已改。用量事件加了来源字段；带来源的事件进累计和账本，不覆盖界面的上下文占用与气泡用量 | `findings/F3.md` 第 2 节 |
| E MCP 单请求取消 | 已改。取消信号贯通到发包处；三种传输都发取消通知，HTTP 另外中止该请求自己的连接 | `findings/F5.md` |

### 自测结果

主 agent 在全部改动完成后重跑：

| 命令范围 | 结果 |
| --- | --- |
| `@zen/mcp-client` 测试 | 4 个文件、62 个测试通过（改动前 49） |
| `@zen/agent-core` 测试 | 27 个文件、398 个测试通过（改动前 392） |
| `@zen/shared` 测试 | 8 个文件、123 个测试通过 |
| `@zen/desktop` 全量测试 | 82 个文件、893 个通过、6 个跳过（跳过项是原有的，本次没有新增跳过） |
| `@zen/ui` 的 `src/stores` 测试 | 37 个文件、315 个测试通过 |
| 五个包的类型检查 | `shared`、`mcp-client`、`agent-core`、`desktop`、`ui` 均无报错 |

### 没有验证的

| 项目 | 说明 |
| --- | --- |
| 真实供应商与真实 MCP 服务 | 全部用打桩的网络请求测试，没有发真实模型请求，也没有连真实 MCP 服务 |
| Windows / Linux | 只在 macOS 跑过；改动里没有平台分支 |
| `@zen/ui` 全量测试 | 只跑了 `src/stores`；工作区里另有与本次无关的未提交界面改动 |
| 图片迁移后的缓存命中 | 读代码推断请求内容不变，没有用真实供应商确认 |

### 落地后需要知道的行为变化与遗留

| 项目 | 说明 |
| --- | --- |
| 目标（goal）用量会多计 | 目标的 token 累计现在包含摘要与修复请求，同一任务会比以前更快达到预算 |
| 用量明细多了两种来源 | `usage_events.source` 除 `api` 外会出现 `summary`、`repair`；聚合表口径不变，次数会增加 |
| 子 Agent 的用量仍不入账本 | 既有缺口，本次没有处理 |
| 取消提示是写死的中文 | 「MCP tools/call 已取消」没有走国际化，英文界面也显示中文 |
| 握手期间取消不会立即生效 | 首次调用卡在连接握手时，要等握手结束（最长 30 秒） |
| 超时后不通知服务端 | 没有改；旧版规范没有要求 |
| HTTP 取消通知失败被忽略 | 这是子 agent 在原设计之外加的处理：否则服务端拒收通知会连带拒绝同一连接上的其他请求 |
| `2024-11-05` 传输章节没读 | 该版本「要发通知」只有取消章节作依据 |
| 目录兜底匹配 | 未收录的 `claude-*` / `gemini-*` 会落到同厂商某一条已有条目上，是既有行为，没有改，详见 `findings/F6.md` |
