# Vela 任务运行框架设计

2026-12-25 · 设计提案 · 桌面端 macOS、Windows、Linux

**落地更新**　DeepSeek Super-agent 已改为默认本机运行，保留独立远端选项。下文原提案中涉及独立部署、GitHub 事件与服务模型的描述仅适用于远端。当前可用功能与限制见[运行框架使用说明](../../agent-frameworks.md)，远端部署见[DeepSeek Super-agent 接入说明](../../deepseek-super-agent.md)。本文保留完整产品设计与后续验收目标。

## 1. 产品决定

用户在发出任务前选一次「运行框架」，执行中能看到实际由谁运行、改了哪里、花了多少、如何停止。普通对话继续使用 Vela 当前的执行路径。切换框架不改变已有任务的执行者，不自动提高权限，也不要求用户重建模型配置。

**建议首批提供 Vela 内置、OpenAI Agents SDK、LangChain Deep Agents 和 DeepSeek Super-agent 四个选择。** 四个框架都可在本机启动。Super-agent 还可连接独立部署的官方研究原型。原有外部 CLI 继续可用。先交付能真实运行的适配器，再开放对应选项。

### 用同一个问题看出差别

以「排查登录偶发失败，修好后给出回归证据」为例。下表是 Vela 拟提供的默认行为，任务分工由 Vela 配置。

| 用户选择 | 任务怎样运行 | 用户看到的主要结果 | 主要代价 |
|---|---|---|---|
| **Vela 内置** | 同一会话复现、修改、验证，沿用已有计划与团队设置 | 改动、命令输出和测试结果 | 长历史需要压缩 |
| **OpenAI Agents SDK** | 主代理向只读的日志分析员和代码审查员取证，由主代理统一修改、复测 | 一份结论，可以展开两位专家的依据 | 分工和汇总增加调用 |
| **Deep Agents** | 按登录链路拆清单，隔离检索上下文，把长日志放进任务文件，按检查点继续 | 清单、可恢复的进度、文件与测试证据 | 检查点、子任务和上下文文件需要管理 |
| **DeepSeek Super-agent · 本地** | 使用官方核心管理请求、工单和追问，按需委派只读检索 | 工具记录、工单追问和回复、模型用量 | Vela 关闭时本地执行停止 |
| **DeepSeek Super-agent · 远端** | 提交到已连接仓库的服务，服务决定是否接单。关联的 PR 评审与 CI 后续事件继续交给原工单 | 接单状态、关联工单、远端分支或 PR、待处理项 | 独立部署、远端权限和持续运行成本 |

选型依据是主流生态、对编程工作的差异化价值、TypeScript 集成条件和可验证性。这里没有按市场份额排名。

- [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/guides/agents/) 提供主代理调用专家、交接和审批。首个模板使用主代理持有最终回复的模式。跨专家接管对话可留到后续版本。
- [Deep Agents JS](https://docs.langchain.com/oss/javascript/deepagents/overview) 已组合 LangChain、LangGraph、文件上下文和子代理。首版只出现一个 Deep Agents 选项。等有用户需要自定义状态图，再考虑独立的 LangGraph 模板入口。
- [DeepSeek Super-agent](https://github.com/deepseek-ai/dsh-superagent-prototype) 的价值是多任务持续协作。本机直接嵌入上游核心。仓库自动化留给独立的远端部署。
- [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) 和现有 Claude Code CLI 能力有重叠。待需要精细的 hooks、工具控制和会话管理时再引入。[Mastra](https://mastra.ai/docs/agents/overview) 作为另一套 TypeScript 候选，待有独立场景再接。[CrewAI](https://github.com/crewAIInc/crewAI) 的角色分工价值明确，额外的 Python 环境、升级和三端打包成本留待后续评估。

## 2. 用户怎样选择

### 聊天与创建任务共用一套选择逻辑

聊天输入区复用现有「团队」按钮的位置，将其扩为「运行框架」单选菜单。原有团队开关移入 Vela 内置的展开设置，保留会话值、键盘操作和“下轮生效”语义。模型、权限、发送和停止仍在原位置。任务中心的「执行者」仍区分通知与 Agent，只在 Agent 下显示同一选择器与相应参数。

下图示意字段关系，实际布局沿用 [Vela 定稿](../../../DESIGN.md) 末尾的 Atlas 决策。

```text
修复登录偶发失败，跑完测试后列出改动

＋   默认权限 ▾   Vela 内置 ▾                  当前模型 ▾   发送
                 ┌────────────────────────────────────┐
                 │ 运行框架                           │
                 │ ✓ Vela 内置           当前会话       │
                 │   OpenAI Agents SDK   专家分工       │
                 │   Deep Agents         长任务与恢复   │
                 │   DeepSeek Super-agent · 本地        │
                 │   DeepSeek Super-agent · 远端       › │
                 │ ────────────────────────────────── │
                 │   外部命令行                      › │
                 │   团队讨论                         关 │
                 └────────────────────────────────────┘
```

- **只保留一个执行入口。** 从 [ModelPicker](../../../apps/ui/src/components/chat/ModelPicker.vue) 迁出「外部 agent」选择和绑定信息，复用原有的 CLI 发现、续聊与解绑。旧入口若暂时保留，只跳转到同一菜单。模型菜单只展示当前框架实际支持的模型、阶段和推理选项。
- **状态就地说明。** 未连接可进入设置，返回保留输入和附件。已连接的远端显示服务名和仓库。服务托管模型时显示「由服务配置」，外部 CLI 自管时显示「由命令行配置」。不显示未生效的本地模型。无法满足只读、审批、预算或平台要求时说明原因，不代替用户换框架。
- **默认值与作用域。** 新建时按本次显式选择、来源会话可用选择、工作区默认、全局默认、Vela 内置依次初始化。远端服务必须显式绑定当前仓库。已保存任务使用自己的配置。失效、离线和被禁用均阻止新执行，保留草稿与原选择。
- **执行中切换。** 已运行、已入队的请求都带自己的选择快照。补充、插入、回答审批只发给原运行。切换仅影响下一个独立请求，按钮标明「下次使用」。队列项可在发送前显式修改。已执行的持久任务改框架通过「用其他框架重做」生成新尝试，保留旧会话、工作树和结果。原运行未停止时不能交叉覆盖。
- **跨框架继续。** 新框架首次接手时显示将带入的目标、用户确认的约束、文件引用、最近改动与验证摘要，可编辑或选择空白上下文。供应商私有历史、工具令牌、隐藏推理、原始检查点不跨框架复制。涉及远端时单独列出离开本机的内容。
- **窄栏与键盘。** 复用 [ChatComposer](../../../apps/ui/src/components/chat/ChatComposer.vue) 的紧凑状态，长名称收为图标与可读标签，菜单显示全名。保留单一选中标记、方向键、Enter 确认与 Esc 回焦。用文本说明等待授权、已断连和用量未知。设置页负责启用、连接和默认值，不在聊天里嵌入配置表。

### 三个需要真实反馈的时刻

| 时刻 | 界面示例 | 行为 |
|---|---|---|
| 首次远端运行 | 将把任务说明和选定文件发往研发服务的指定仓库。该服务可独立运行，可能创建分支和 PR。 | 展示服务身份、目标仓库、材料清单、获准动作及停止范围，明确确认后才发送 |
| 运行中 | Deep Agents · 已完成 2/4 项 · 等待批准执行测试 | 展开使用原有工具、审批、子任务和 Diff 组件。原位可拒绝或停止 |
| 远端断连 | 未确认停止。服务可能仍在运行。 | 保留工单号与最后同步时间，提供「重新查询」和「打开服务」，不自动重发任务 |

任务详情保留每次尝试的**实际框架与版本、实际模型或托管方、工作目录或远端仓库、用量完整性和产物**。工作树变化与远端 PR 分开展示。远端完成不会自动合并到本地。

## 3. 运行架构

只暴露一层用户选择。工程上区分由谁组织任务、哪个模型推理、工具在哪里执行。每次运行只允许一个主体负责分派、重试及结束判定，避免两个框架互相再包一层工具循环。

```mermaid
flowchart TD
    Chat["聊天与消息队列"] --> Resolve["主进程解析与预检"]
    Tasks["任务中心与自动化"] --> Resolve
    Resolve --> Snap["冻结本次选择、审批范围、预算与运行 ID"]
    Snap --> Local["本地会话进程"]
    Snap --> CLI["外部 CLI 子进程"]
    Snap --> Bridge["远端连接器"]
    Local --> BuiltIn["Vela AgentSession"]
    Local --> OpenAI["OpenAI Agents SDK"]
    Local --> Deep["Deep Agents / LangGraph"]
    BuiltIn --> Tools["宿主校验与工具代理"]
    OpenAI --> Tools
    Deep --> Tools
    Bridge --> DSH["独立部署的 DeepSeek Super-agent"]
    Tools --> Events["事件、用量、产物与恢复记录"]
    CLI --> Events
    DSH --> Events
    Events --> UI["会话与任务详情"]
```

### 复用边界与缺口

| 现有事实 | 设计落点 |
|---|---|
| [runAgentRequest](../../../apps/desktop/src/main/agent-runner.ts#L322) 目前以 runtimeCli 分流，已有运行 ID 和准备期隔离 | 原处增加统一预检与分派。内置和 CLI 保留原执行路径。新 SDK 按需载入独立会话进程，不进入 Vue 渲染层 |
| [会话进程设计](2026-12-09-agent-isolation-design.md) 已把 SQLite、系统权限、内嵌浏览器留在主进程 | 继续使用固定 RPC 和主进程单写入。子进程隔离故障，实际文件与命令权限另由宿主或受限环境实施 |
| [会话模式](../../../packages/shared/src/types/session-mode.ts) 管计划与交互，[阶段模型解析](../../../apps/desktop/src/main/agent-runner.ts#L925) 会覆盖请求模型 | 保留这两个概念。自管计划的框架不开第二次 P/A 编排，宿主强制的写入前计划批准仍生效 |
| [CLI 清单](../../../packages/shared/src/types/cli-runtime.ts) 有 9 项，只有 Claude、Codex 声明厂商原生续聊 | 发现、安装、权限映射、可停止、可续聊分别判断。保留旧绑定，能力未核实时不给后台执行权限 |
| [消息队列](../../../apps/ui/src/stores/chat-queue.ts#L32) 已快照正文、附件与元素标注，[聊天发送](../../../apps/ui/src/stores/chat.ts#L1499) 仍读取当前运行配置 | 入队时连同框架与模型一起快照。切换会话、编辑队列项、自动续发都保留原选择，旧队列项在首次派发前确认作用域 |
| [任务执行器](../../../apps/desktop/src/main/tasks/service.ts#L379) 复用锚会话和工作树，请求尚未传 executor.model，停止只寻找内置会话 | 任务与聊天共用配置解析、运行和停止接口。先修正任务配置传递，明确工作区，无来源的远端任务禁止回落公共区 |
| [TaskRuntime](../../../apps/desktop/src/main/tasks/runtime.ts#L641) 已有排队、尝试和代次，[任务计划](../../../packages/shared/src/utils/task-plan.ts#L14) 已有契约指纹 | 继续由它管理本地任务，不新建第二套调度队列。远端执行由服务管理，Vela 仅同步状态与验收 |
| [子代理事件](../../../packages/agent-core/src/agent-session.ts#L888) 的用量没有完整上报，[用量账本](../../../packages/shared/src/types/usage.ts) 没有价格 | 补齐子调用与角色归因后再开放预算声明。对历史缺失保留未知 |

### 运行契约

下表是拟新增的数据，名称用于说明职责。先做随应用发布、按需加载的适配器，暂不允许在设置里输入任意 npm 包名执行。

| 契约 | 持有者 | 关键字段与规则 |
|---|---|---|
| FrameworkDescriptor | 主进程注册表 | 稳定 ID、适配器版本、运行位置、是否自管模型、可用能力、不可用原因。按当前设备、账号、工作区、任务类型动态探测 |
| RunSelection | 草稿、会话偏好或任务执行器 | schemaVersion、frameworkId、可选 connectionId 或 cliId、模型引用或托管模式、任务模板、预算。用可辨联合类型排除同时指定远端与 CLI 等无效组合 |
| ResolvedRun | 主进程每次创建 | runId、sessionId、taskId/attemptId、框架与版本、各角色实际模型、策略版本、工作区与仓库、权限上限、预算、父运行、配置摘要。只记录凭证引用 |
| RunBinding | 按作用域存储 | 账号、工作区、实例、框架、会话、运行目录、原生会话或远端工单 ID、检查点引用、最后事件游标。切换账号或目录时不得串用 |
| RunEvent | 主进程规范化 | 复用 AgentStreamEvent，补充来源、事件唯一键、序号、角色、父调用和产物引用。工具执行、审批、用量与终态可去重 |

**入口处理顺序**

1. 渲染层只提交选择与任务内容。复用 preload 的可克隆数据转换。主进程重读可信配置，检查工作目录、版本、模型能力、账号、连接和授权。界面预览与真正启动共用解析器，启动时再次验证。
2. 保存任务时固定影响计划的实际模型与执行条件，加入 [任务契约指纹](../../../packages/shared/src/utils/task-plan.ts#L51)。改变框架、模板、执行模型、远端服务、仓库、写入范围或授权上限时，重新评估计划并作废受影响的批准。只读规划不能启动远端写入。原计划已满足要求时不再重复规划。
3. 队列出队时只验证快照，不按新默认重选。计划与执行可有不同模型，但两者均在确认时列清。已有 Vela 会话沿用 P/A 优先级，显式单模型任务不被全局阶段设置悄悄替换。权限在运行中收紧立即生效，冻结快照不能保留已撤销权利。
4. 适配器至少提供探测、启动、订阅事件和停止。回答、运行中补充、暂停、原生续聊、断点恢复、用量回传分别声明。区分“恢复聊天历史”“继续中断的执行”“重新运行”，界面只给出实际可用的动作。
5. 切换或停止按 runId 与代次定位真实运行。先请求协作取消，再按能力清理本次进程或查询指定工单。旧运行的迟到事件只入原运行审计记录。最终结果和账本持久化成功后才发出唯一终态，未核实的外部副作用进入待核对。

### 实际选择如何判定

| 用户操作 | 预检结果与下一步 |
|---|---|
| 在 Vela 打开团队讨论，再切到 OpenAI Agents SDK | 保留原团队偏好，隐藏不适用的开关。SDK 按自身专家模板执行，回到 Vela 仍按原偏好 |
| 用户选 Deep Agents，但当前模型缺少工具调用 | 保留框架选择，提示「请选择支持工具调用的模型」，提供过滤后的模型列表，暂不发送 |
| 默认权限下选已安装的 Codex CLI | 沿用[当前 CLI 权限检查](../../../apps/desktop/src/main/agent-runner.ts#L425)，解释不能满足逐项审批，允许返回选择。禁止自动提权 |
| 任务 A 在运行，用户把下一条新请求改到远端 | 任务 A 的补充和审批不转发。新请求独立确认发送内容和仓库，确认前不投递 |
| 项目未关联远端仓库，或要求服务端不支持的硬预算 | 禁用远端派发。允许连接仓库、选择其他框架或保存草稿，保持原授权 |

### 本地两个 SDK 怎样真正接入

| | OpenAI Agents SDK | Deep Agents JS |
|---|---|---|
| 谁执行循环 | SDK Runner，主代理调用只读专家工具，阶段性汇总 | Deep Agents 的图执行器，LangGraph 管理检查点 |
| 模型 | 先验证 OpenAI API Key 路径，后经官方 AI SDK 扩展逐项验证已有供应商 | 先验证一个支持工具调用的 LangChain ChatModel，配置来自宿主现有供应商引用 |
| 工具 | 显式注册 Vela 代理工具，专家默认只读，主代理按任务授权写入 | 自定义受控 backend。临时材料放线程空间，项目文件操作转宿主。禁止默认挂载真实主目录和任意命令执行 |
| 审批 | interruptions 映射已有审批卡，按 runId 与工具调用 ID 消费同一次批准 | interruptOn 触发受控中断，使用原 thread_id 和持久检查点恢复，恢复时避免重复执行中断前的写操作 |
| 恢复 | 保存加密或等效受保护的 RunState，校验框架版本、工具描述和用户后恢复 | 按工作区、会话、运行分隔检查点，由宿主提供持久存储，不能只用内存 Saver |
| 约束 | 默认关闭 SDK 的远端 tracing，禁止自动沿用其他产品的登录凭证 | 隔离长期记忆与子代理上下文，明确工具白名单，外部追踪与云存储默认关闭 |

Vela 当前 [agent-core](../../../packages/agent-core/package.json) 使用 AI SDK 7。[OpenAI 扩展依赖声明](https://github.com/openai/openai-agents-js/blob/main/packages/agents-extensions/package.json) 包含该主版本，只能证明版本范围有交集。上线前逐个验证流式工具参数、并发调用 ID、审批恢复、取消与 usage。Deep Agents 接受的是自身的模型接口，不能直接把 AI SDK 的模型对象传过去。

实现依据见 [OpenAI 审批恢复](https://openai.github.io/openai-agents-js/guides/human-in-the-loop/)、[模型适配](https://openai.github.io/openai-agents-js/extensions/ai-sdk/)、[追踪默认值](https://openai.github.io/openai-agents-js/guides/tracing/)、[Deep Agents 文件后端](https://docs.langchain.com/oss/javascript/deepagents/backends)、[审批中断](https://docs.langchain.com/oss/javascript/deepagents/human-in-the-loop) 和 [LangGraph 持久化](https://docs.langchain.com/oss/javascript/langgraph/persistence)。

## 4. DeepSeek Super-agent 专项接入

### 接入边界

**面向用户的名称为「DeepSeek Super-agent · 官方原型扩展」。** 拟使用真实的 dsh-superagent-prototype，固定经过验证的源码版本，在服务端增加 Vela 消息源和必要的回执扩展。Vela 自己实现的路由逻辑将来可单独叫「Vela 持续任务」，本期不另做一套。

普通 [DeepSeek Harness TypeScript SDK](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/client/README.md) 驱动会话。Super-agent 的工单评估、订阅、分派和回执运行在独立插件内。直接调用 session.run 无法创建这类工单。原型 [装配代码](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/app/runtime.ts#L125) 绑定 DshExecutor，首版不提供「让 Codex 充当官方 Worker」的选项。

### 从 Vela 提交到工单完成

```mermaid
sequenceDiagram
    participant U as 用户
    participant V as Vela 主进程
    participant B as 专用连接器与 Vela Source
    participant S as Super-agent
    U->>V: 确认仓库、材料、授权与运行方式
    V->>B: 提交稳定请求 ID 与已确认的任务
    B-->>V: 已收到，等待评估
    B->>S: 将来源事件转换为 Trigger
    alt 策略允许并接受
        S-->>B: 工单 ID 与授权范围
        B-->>V: 已接单，绑定远端工单
        S->>S: 调度 Worker，处理已订阅的更新
        S-->>B: 询问、结果或待评审产物
        B-->>V: 回传带序号的状态和引用
        V-->>U: 检查改动与证据，验收或继续
    else 忽略、拒绝或无法判定
        B-->>V: 返回真实决定或待核对
        V-->>U: 展示原因，保留输入
    end
```

1. **连接。** 一条连接固定服务身份、账号、仓库、可用动作与版本。首次验证服务健康、消息源是否就绪、仓库匹配、权限隔离、结果通道与单工单停止。服务不兼容时仅展示诊断。三端使用相同的认证连接器，原型部署在独立受控环境，不要求 Windows 用户安装 tmux。
2. **提交。** 按[官方新增 Source 手册](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/008-cookbook.md)开发 Vela Source。提交、事件订阅、任务关联与回执是**待实现的桥接协议**。原型[管理接口](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/src/app/api.ts)没有通用新建任务 API，不能靠模拟网页点击或往公开 Issue 发消息启动。
3. **关联。** 以连接、账号、仓库、来源线程和请求 ID 保存幂等映射。新任务先建本地跟踪记录，拿到远端接单事件再绑定 Ticket。聊天中启动时在原对话留一条可展开的任务引用，允许继续聊其他话题。用户在该任务下补充消息时走原线程，不复制任务。含糊的补充让用户选择目标。
4. **同步。** 服务端持有执行权。连接器适配 [Ticket 与 Assignment](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/001-domain.md) 的生命周期，持久化最后游标。断连后补拉并去重。服务端已接收而 Ticket 未知时只按原请求查询。丢失回执不得自动再发。远端等人回复、已准备评审和真正完成分开处理。
5. **停止。** 指定 Ticket 的 stop 只作用于该任务。全局 executor/pause 不用于单任务停止。尚未接单时须支持撤回或标记撤回意图，若稍后收到接单回执则继续停止并核对。断开连接或退出 Vela 不等于停止服务，界面应说明远端是否可能继续工作。
6. **持续跟进。** 默认只处理本次显式请求。连续订阅另行选择来源、仓库、范围和期限。来源身份、权限和撤销每次复查。已订阅消息作为上下文，不扩大授权。按事件 ID 去重、自身回执不回流，避免与 Vela 的 app.run.finished 重复触发。

### 远端风险与上线条件

按[官方部署说明](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/006-deployment.md)，原型面向一个 github.com 仓库，可接飞书。Router 和 Worker 具备操作系统账号的完整权限，配置还涉及 GitHub 写账号。不得将管理端口直接暴露到网络或拿用户桌面账号作为默认服务环境。

- 先在专用隔离实例与测试仓库做端到端验证。连接器只向 Vela 提供限定的已认证操作，不透传任意管理请求。凭证保留在所属端，传输材料可预览、可删减，本地绝对路径不作为远端执行目录。
- 远端必须能落实批准范围。原型无法约束的动作不能用提示词替代限制。生产写入、外发消息和创建 PR 需要受控的服务端出口与单独授权。只要无法证明边界，就保持只读观察或禁用派发，明确显示缺少的能力。
- 写型任务先在可强制只读的环境产出计划，批准后才向远端提交执行任务。在尚未验证服务端只读能力时，不将“仅规划”请求发往服务。服务策略或仓库变化时要求重新确认。
- 服务端负责工单执行和恢复。Vela 的本地自动重试不能重建远端工单。停止、恢复、撤销后仍需报告已产生的分支、文件和外部消息。

## 5. 成本、权限与故障恢复

### 每次尝试有自己的账单

沿用 [model-usage](../../../apps/desktop/src/main/model-usage.ts) 和任务尝试记录。用量事件按供应商请求 ID 或稳定的调用 ID 去重，归到任务、尝试、框架、角色和模型。主代理、子代理、路由、摘要、修复和验证分别记录。若框架只提供整次运行的合计，标为合计，不再与明细相加。缓存命中输入属于输入的子集，跨供应商先统一口径。

| 用量状态 | 展示方式 | 能使用的限制 |
|---|---|---|
| 完整 | 输入、其中缓存命中、输出，按角色展开 | 可在受控请求发出前预留配额，结束按实结算 |
| 部分 | 已知用量与缺失范围，例如「不含远端子任务」 | 提醒、并发和时限。禁止宣称总 Token 硬上限 |
| 未上报 | 由外部服务计量，提供服务明细入口 | 仅启用实际可实施的限制。需要硬预算的任务不能选择该执行端 |

首版优先提供每任务 Token 提醒、最大并发、最长运行时间与重试次数。严格额度要求所有模型调用都经过可控入口，有输入上界、可执行的输出上限和并发原子预留。只在响应后拿到 usage 时，只能阻止下一次请求。没有可靠价格时不显示金额，有价格时注明币种、价格版本和“估算”。服务端调用要有自己的限额，断开 Vela 无法控制远端消费。

**建议的试用默认值**为同一任务最多两个并行只读专家、同一工作树一个写入者。默认不启用额外模型轮询、投机执行和自动跨框架重试。事件订阅优先走确定性匹配，明确属于现有任务的增量直接投递。服务端不能保证这些限制时，按其真实配置单独标注。

### 权限与恢复规则

| 情况 | 系统动作 |
|---|---|
| 新 SDK 请求写入、终端或外发 | 主进程按当前用户、授权目录、任务工具范围与计划批准取交集。子代理只可收窄。路径解析后复查符号链接、Windows 目录联接及跨卷边界。命令无法可靠限制就不提供 |
| 既有任务仅在提示词里限制工具 | [当前实现](../../../apps/desktop/src/main/tasks/service.ts#L313) 需先补真实工具拦截。原型全权限、外部 CLI 自管权限不等同于 Vela 的授权 |
| 同仓库并发改动 | 校验工作树归属，跨进程由宿主发放写入租约。无独立工作树时同一目录串行，资源清理未确认不得重新放行 |
| 进程中断或审批过期 | 只恢复版本、账号、目录与授权一致的检查点。重启后旧审批 ID 失效，重新核对待执行动作 |
| 操作已发出，结果未知 | 复用 [workflow.ts](../../../packages/agent-core/src/workflow.ts#L121) 的执行前意图与执行后结果记录。补全任务的 needs_reconcile 转移，先查结果再决定是否重试 |
| 框架停用、升级或连接移除 | 已有历史可读。只禁止不兼容的新启动，保留查询、停止与导出。运行尚未处理完时明确退出影响，不清空凭证后遗留无主任务 |

## 6. 实施与验收顺序

| 阶段 | 交付 | 放行条件 |
|---|---|---|
| **A · 底座与远端验证并行** | 用现有内置与 CLI 验证统一选择、快照、授权、停止和事件。独立验证 DeepSeek 服务端扩展 | 同一任务从聊天与任务中心启动，实际框架、模型与预览一致。隔离测试仓库完成一次真实接单、补充、断线重连与指定工单停止 |
| **B · 首个真实 SDK** | 接 OpenAI Agents SDK，提供「专家协作」预设 | 只读专家不能写入，拒绝与停止能终止相应调用，批准不重复消费，子调用正确入账 |
| **C · 长任务框架** | 接 Deep Agents JS 与持久化检查点 | 中断重启后能回到批准点，历史不串任务，跨框架继续只携带确认材料 |
| **D · Super-agent 试用** | 开放已验证服务的实验入口、任务跟踪和事件订阅 | 重复消息只产生一份工单，服务拒绝不显示成功，不对未知结果重新派发。远端强制权限未通过时不开放写入 |

**第一条端到端验收任务**用同一仓库、相同基线、同一缺陷与相同测试分别在 Vela 和新适配器上运行。先做只读定位，再批准修改，期间插入一个无关请求，最后检查改动范围、回归测试、审批记录和用量。比较框架时尽量固定模型与权限。模型由服务托管时单独列组，不用不同模型的效果推断框架优劣。

### 实施清单

1. **共享契约与存储。** 扩展 [AgentRunRequest](../../../packages/shared/src/types/agent-chat.ts#L363)、[SessionRecord](../../../packages/shared/src/types/workspace.ts)、[TaskExecutor 与 TaskAttempt](../../../packages/shared/src/types/task.ts)。任务选择沿用 executor_json，更新 [normalizeExecutor](../../../apps/desktop/src/main/tasks/service.ts#L104) 防止字段被丢弃。运行快照与绑定独立存储，记录 schema 版本，保留旧字段的读取路径。
2. **兼容与回退。** 旧会话 runtimeCli 有值时保留原 CLI，否则走 Vela。旧任务无框架字段时延续原运行规则，通知与旧 ScheduledTask 不迁入新编排。已有显式模型若无法唯一定位供应商，要求重选。旧批准仅在执行条件保持一致时有效。未知的新框架 ID 显示不可用，不能按旧记录回退。每个适配器独立开关，关闭只阻止新启动。
3. **宿主与运行。** 在 [agent-runner](../../../apps/desktop/src/main/agent-runner.ts#L322)、[任务服务](../../../apps/desktop/src/main/tasks/service.ts#L379)、[停止入口](../../../apps/desktop/src/main/index.ts#L445) 收口。受控工具经同一权限服务，检查点与会话日志分离。独立 SDK 不能向主进程注册任意脚本或重复执行内置工具循环。
4. **组件先行。** 组合现有 DropdownMenuRadioGroup、Button、Select、Dialog，封装共享 FrameworkPicker 和运行摘要。先测选择、禁用、回焦与长名称，再接 [聊天](../../../apps/ui/src/components/chat/ChatComposer.vue#L636)、[任务创建与确认](../../../apps/ui/src/components/tasks/TaskForm.vue#L410)、[任务详情](../../../apps/ui/src/components/tasks/TaskDetail.vue) 和设置。保留旧 [团队讨论](../../../apps/ui/src/components/chat/TeamCollaborationToggle.vue) 偏好及中英文文案。实际开发按 Atlas 组件、截图和交互门禁执行。
5. **测试与灰度。** 覆盖现有 cli-permissions、cli-resume、agent-runner、tasks/runtime、tasks/service、task-pipeline-acceptance、ModelPicker、ChatComposer、TaskForm 与 TaskPlanFlowAcceptance 测试组。每个适配器先跑相同事件契约测试，再接专用测试账户和隔离仓库。三端分别验证进程退出、重启、长路径、权限拒绝、网络中断和打包后动态加载。在 1024×820、1280×860、深浅主题与窄栏实测。

### 上线后用哪些指标决定保留哪个框架

按任务类型统计首次验收通过率、达到可用结果的中位与 P95 耗时、人工介入次数、每个通过验收任务的总用量、用量上报覆盖率、停止确认率与恢复成功率。单独统计等待人工的耗时。未经许可的写入、重复外发、错误仓库执行、停止误报和历史串用均为阻断问题。

当前交付是产品与技术设计。源码与公开接口已静态核对，所有新增交互、适配器、服务端扩展和性能收益均待实现与实测。
