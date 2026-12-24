# Vela 消息内容与组件映射

基于 `codex_app_server_protocol.schemas.json` 与 `native-protocol.json` 的 `ThreadItem`、`UserInput` 定义，当前 Electron 工作台在 `apps/ui` 内统一用 shadcn-vue 原语渲染消息流。

## 渲染链路

`ChatTimeline` 把消息按时间线展开为 `MessageBubble`（用户消息 / 助手回复 / 工具消息）与 `AssistantReply`。助手正文由 `Response` 渲染 markdown，过程信息交给 `ReplyStage`、`ToolCallRow`、`DelegationGroup` 与 `ContextCompactCard`。复制、引用与正文使用同一份消息文本。

- 同一消息的 `meta.items` 按首次出现顺序展示，相同 ID 以最后一份快照为准。
- `agentMessage.phase` 为 `final_answer` 时正文优先；`commentary` 与工具过程收进可折叠操作记录。
- 历史问询只展示问题与已有答复；仅当前会话的实时请求触发审批或问答操作。
- 工具行默认单行（动作 + 目标 + 状态/耗时），需要时展开 `ToolResultView` 查看终端输出、代码或文件 Diff。

## ThreadItem 与组件

| ThreadItem 类型 | Vela 组件与显示规则 |
| --- | --- |
| `userMessage` | `MessageBubble` 用户气泡：附件缩略图/文件 chip + 原文，中性底色右对齐；`UserInput` 的 `text` 进入正文，`localImage`/`localAudio`/`skill`/`mention` 作为本地文件入口，`image`/`audio` 按内容提供内嵌预览或链接。 |
| `agentMessage` | `MessageBubble` + `Response` 裸铺正文；代码块复用 `ui/code-block`，Diff 走 `DiffView`。 |
| `plan`、`reasoning` | `ReplyStage` 折叠展示计划/思考摘要；推理块可展开查看全文，使用虚线引导与弱化前景色。 |
| `commandExecution` | `ToolCallRow` 展示命令动作与 `commandActions` 语义预览、耗时、退出码；展开 `ToolResultView` 展示聚合输出或 ANSI 终端内容，拒绝/中断映射为 denied/cancelled 状态。 |
| `fileChange` | `ToolCallRow` 目标定位到文件；`ToolResultView` 的 `changes` 分支逐文件用 `Tag` 标识新增/删除/修改并内嵌 Diff。 |
| `mcpToolCall`、`dynamicToolCall` | `tool-part.ts` 提取 server/namespace 与工具名，显示结构化结果或兜底文本。 |
| `collabAgentToolCall`、`subAgentActivity` | `DelegationGroup`（`Collapsible` + `Button` + `Tag`）展示代理状态、数量、详情与阻塞原因。 |
| `webSearch` | 单行展示查询或 URL；`ReplyArtifacts` 收拢已验证的页面卡片。 |
| `imageView`、`imageGeneration` | `ReplyArtifacts` 展示可打开的本地产物图片与页面入口；`ResponseImage` 负责受支持图片预览。 |
| `enteredReviewMode`、`exitedReviewMode` | `ToolCallRow` 展示审查模式切换与说明。 |
| `hookPrompt`、`sleep`、`contextCompaction` | 分别展示提示、等待耗时与 `ContextCompactCard` 上下文压缩摘要；未知协议类型只展示类型名。 |

## shadcn-vue 复用边界

- `ui/card`：`ContextCompactCard`、`ApprovalCard` 及资源页卡片的平面容器（1px 发丝边框、无重阴影）。
- `ui/collapsible`：过程阶段、工具行、委派组、压缩卡、工具分组展开。
- `ui/separator`：导航轨分组、侧栏分区、压缩卡摘要分隔。
- `ui/button`、`ui/tag`、`ui/tooltip`、`ui/dropdown-menu`、`ui/dialog`、`ui/input`、`ui/select`：全工作台交互与状态表达；不另写同功能手写控件。
- 设计令牌来自 `apps/ui/src/workbench.css` 的 `[data-theme-style=codex]`：浅色 `#ffffff` / `#f7f7f8` / `#e6e6e6`，深色 `#1f1f1f` / `#171717` / `#343434`，消息列上限 760px。
