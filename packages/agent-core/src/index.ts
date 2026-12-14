/**
 * agent-core 公共出口。
 *
 * 域文件：
 * - agent-session：会话运行时（AgentSession）
 * - agent-tools / agent-model / agent-approval / agent-config：工具集、模型、审批、配置
 * - agent-stream：流 part → 协议事件
 * - agent-parts：part 解析纯函数
 * - mock-agent：免配置 mock 运行
 * - mcp-runtime：MCP 运行时注册（main 侧注入）
 * - multi-agent / resource-lock / multi-agent-instructions：多 Agent 协作
 */
export { AgentSession, insertUserContent, steerUserContent } from "./agent-session";
export type { AgentImageAttachment } from "./agent-session";
export { sanitizePersistedModelHistory } from "./model-history";
export type { ModelHistoryStore, PersistedModelHistory } from "./model-history";
// ModelMessage 仅为类型：desktop 的 workspace-db 复用而不直接依赖 ai
export type { ModelMessage } from "ai";
export { runMockAgent } from "./mock-agent";
export { registerMcpRuntime } from "./mcp-runtime";
export { supportsAdaptiveThinking } from "./agent-model";
// 工作流副作用节点（工具）复用同一套工具集定义
export { buildToolSet } from "./agent-tools";
export type { ToolHooks } from "./agent-tools";
export type {
  AgentSkillHint,
  McpToolBridge,
  MemoryAgentBridge,
  ServicesAgentBridge,
  AgentProviderCredentials,
  AgentModelRuntime,
  AgentSessionConfig,
  DiscussionAgentBridge,
  DiscussionAgentInput,
  DiscussionAgentOutcome,
} from "./agent-config";

export * from "./multi-agent";
export * from "./resource-lock";
export * from "./multi-agent-instructions";
export * from "./expert-enforcement";
export { SubAgentTranscript } from "./sub-agent-transcript";
export { runWorkflow, validateWorkflow, workflowEffectKey } from "./workflow";
export type {
  WorkflowAdapters,
  WorkflowBudgets,
  WorkflowEdge,
  WorkflowEvent,
  WorkflowGraph,
  WorkflowJournal,
  WorkflowNode,
  WorkflowResult,
} from "./workflow";
