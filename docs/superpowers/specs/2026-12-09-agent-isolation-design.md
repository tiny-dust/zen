# Agent 独立进程与聊天稳定性

## 目标与现状

保留 Electron、Vue、AI SDK 和 SQLite 数据格式。当前主进程直接构造 AgentSession；模型流、工具及子任务有无界等待路径。输入区混杂会话配置，Skills 安装与桌面自动化存在独立缺陷。本次由用户明确授权诊断、方案和实现。

## 方案选择

采用每个活动 API 会话一个 Electron utilityProcess。相比单个共享进程，一个会话的同步死循环或崩溃不会影响其他会话；相比迁到 Rust，可保留现有 Agent 状态机和模型兼容行为。外部 CLI 保持已有子进程路线。

主进程只保有会话控制代理、SQLite、Electron 浏览器与系统权限资源。子进程运行 AgentSession、模型流解析、上下文整理、文件和命令工具；子 Agent 仍在所属会话进程中共享资源锁。

## IPC

双向、私有父子消息通道，不监听网络端口。消息带协议版本和请求 ID；独立私有通道区分进程实例，runner 的 generation lease 与 runId 区分同一会话的新旧运行。只允许固定控制命令与配置中声明的宿主桥；禁止任意模块/方法调用。普通调用有超时，模型执行由模型空闲检测负责，进程存活由独立心跳负责；等待用户、审批和正常长工具不按模型空闲错误终止。

取消先协作中断，超过清理宽限再终止所属进程；所有等待方收到明确失败，迟到回复不更新新会话。进程启动失败、失联、崩溃均补齐 error/done，保存已有输出。不能自动重放有副作用的工具。退出应用时清理所有活动进程及其跟踪命令。

## 数据库

保留主进程单写入者，子进程不打开第二份 SQLite，不做 schema 迁移。历史、清单、用量仍经主进程既有 repository。模型历史通过有序 RPC append/rewrite；结束通知必须等待已排队存储完成。只在步骤和明确状态边界写库，不逐 token 写库。故障时保留已产生的消息，显示中断，用户可继续，不自动重执行命令。

## 内嵌浏览器、MCP 与系统能力

WebContentsView/CDP 永远留在主进程；子进程只发送固定桥方法和参数。宿主按该会话工作区解析浏览器 scope，不接受子进程另选窗口。浏览器与桌面截图的工具/UI结果使用受控本地路径，模型调用再按供应商协议转成视觉内容；模型原始历史仍可能包含协议要求的图像数据，不承诺历史完全无 base64。MCP 保留主进程连接池，通过支持 AbortSignal 的请求转发。ChatGPT 自定义 fetch 保留现有刷新逻辑，响应通过按需拉取的流桥返回，取消时释放 reader 和网络请求。

## 子任务与异常

模型流启动、迭代、最终响应、摘要均有可取消等待；子任务长期无响应可收敛并给出错误。审批必须路由到实际子会话。工具不响应取消时，不通过释放资源锁伪装安全完成；清理未确认的任务禁止直接重试。看门狗与硬终止属于最后防线，正常超时先走状态机清理。

## 界面与功能取舍

输入区移除图片按钮、内置 Agent 选择、目标、工作流、模式入口；保留文件、模型/必要推理档位和发送/停止。保留图片粘贴/拖拽、历史数据和既有后台工作流执行能力，避免破坏已有任务。引用以可删除 chip 展示，复制/剪切/发送保持原 token 语义。消息正文连续排版，工具信息可折叠，错误与取消可辨认。MiMo 原生界面访问被工具权限拒绝，视觉参考以项目 token 与用户描述为准。

工作流仍有固定自动化、定时任务、已有任务回放价值，不宜随输入框精简删除整套领域模型；本次去除聊天输入区入口，独立编辑与历史兼容保留。移除的是会话执行模式选择，`/mode` 仍可打开工具权限设置；这不是 Agent 的 Plan/Act 模式选择。

## 实施后的调用边界

```mermaid
flowchart LR
  UI[Vue / Pinia] -->|现有 preload IPC| HOST[Electron main / runner]
  HOST --> DB[(better-sqlite3)]
  HOST --> BROWSER[WebContentsView / CDP]
  HOST --> SYSTEM[权限 / CUA / MCP / 服务登记]
  HOST <-->|私有 AgentRpc| WORKER[每个 API 会话的 utilityProcess]
  WORKER --> CORE[AgentSession / AI SDK / 子任务]
  CORE --> TOOLS[文件 / 终端工具]
```

| 边界 | 请求与结果 | 生命周期规则 |
| --- | --- | --- |
| UI → main | 沿用 `agent:start/cancel/pause/resume` 等 IPC | UI 不接触 worker、数据库或 API Key；按 runId 忽略旧事件 |
| main → worker | init、start、cancel、approve/reject、insert、resolveAsk、子任务控制 | request ID 对应响应；断连统一拒绝 pending；无自动重放 |
| worker → main | 配置白名单中的 browser/CUA/memory/checkpoint/services/history 方法 | 保留方法 this；宿主操作超时退役整个 worker，不能只拒绝 RPC 后继续释放工具锁 |
| worker → main MCP | 配置过的 server + tool + 参数 | 转发 AbortSignal；中断后外部执行状态不确定，明确提示，不自动重试 |
| worker → main 事件 | delta、工具事件、运行快照、done | 文本按 16ms / 32KiB 合并；状态与终态前 flush，保存顺序不变 |

模型历史的 append/rewrite 在入队当刻 structuredClone，按序等待主进程确认，避免后续对话数组变更导致重复用户消息。done 等待存储队列；失败转为 error 并取消后续执行。聊天消息、任务列表保存也捕获失败，不能对 UI、任务或远程集成宣布成功。主进程 SQLite 仍是同步单写入者；本次没有把所有主进程 I/O 变成异步，也不把 Agent 隔离等同于所有 UI 卡顿已消失。

## 默认监控与恢复策略

| 场景 | 默认边界 | 结果 |
| --- | --- | --- |
| 准备配置/凭据 | 每阶段 120 秒，可随时取消 | generation lease 失效，迟到准备结果无效 |
| worker 启动 | 15 秒 | error/done，允许用户重试 |
| 心跳 | 每秒一次；15 秒无心跳 | 终止无响应 worker，保存已收到输出 |
| 模型/子任务空闲 | 4 分钟无进展 | 取消等待并明确报错；实际工具、审批、用户等待不算模型空闲 |
| 普通宿主桥 | 30 秒 | 退役 worker；等待真实宿主操作清理后才允许替代任务 |
| MCP 调用 | 120 秒 | 退役 worker；外部副作用状态需确认 |
| 停止 | 协作取消 3 秒，清理确认再限 5 秒 | 超时给出“清理未确认”，不伪装安全停止 |
| 完成的 worker | 空闲 5 分钟 | 释放进程；窗口内可处理已有子任务重试 |

子 Agent 仍共享父会话 worker；一个子任务占满事件循环时，该会话由宿主心跳终止，其他会话与 UI 不随它阻塞。正常后台开发服务转交主进程登记表，不因一轮完成被误杀；中断命令则必须验证整个进程树已停止。自然交接过程中收到取消仍能升级强清理。清理失败不直接释放后启动冲突任务，实际清理晚到成功后下一次用户请求可恢复。

## 验证入口与限制

`apps/desktop` 下构建后运行 `test:agent-process`，使用真实 Electron utilityProcess、临时工作区和本地模拟模型，验证正常浏览器桥往返、保存顺序、保存失败、挂起取消与崩溃拒绝。该测试不打开用户数据库，不使用真实 Key，不执行用户命令。单元回归另外覆盖心跳失联、准备阶段取消、子任务审批/无响应、RPC迟到回复、命令清理和 Skills 安装回滚。

CUA 的 macOS 本地辅助程序编译与权限探测已验证；当前机器缺少辅助功能授权，未执行真实桌面点击。Windows/Linux 使用注入的平台测试和静态分支检查，未实机验证；Linux 当前自动化依赖 X11，Wayland 明确返回不支持而非假成功。Skills 安装测试使用本地假安装器，没有向用户全局目录执行真实市场安装。聊天视觉预览使用真实 Vue 组件和模拟会话，检查桌面/窄屏/亮暗主题。

## 验收

故障注入覆盖永不响应模型、子任务失联、取消无响应、worker 启动失败/退出/心跳失联、RPC 超时与迟到消息、存储顺序/失败、浏览器和 MCP 代理、凭据 fetch 中断。所有相关类型检查、测试和正式构建通过；至少在本机实际 Electron 运行独立进程验证。Windows/Linux 做静态分支检查，未实机执行的部分明确报告。

参考：[VS Code Extension Host](https://code.visualstudio.com/api/advanced-topics/extension-host)、[Goose ACP](https://goose-docs.ai/docs/oi-kit/acp/)、[Electron utilityProcess](https://www.electronjs.org/docs/latest/api/utility-process)。
