import type { AgentDoneReason, ToolCallState } from "./agent-events";

/** 子 Agent 消息流条目：AgentsPanel 按时间渲染（正文 / 推理 / 工具 / 提问 / 错误） */
export interface AgentTranscriptEntry {
  id: string;
  t: number;
  kind: "text" | "reasoning" | "tool" | "ask" | "error";
  /** text/reasoning：累计正文；tool：摘要；ask：问题或回答；error：错误信息 */
  text: string;
  /** tool 专属：工具名 */
  toolName?: string;
  /** tool 专属：入参（截断后的原始参数） */
  args?: unknown;
  /** tool 专属：生命周期状态 */
  state?: ToolCallState;
  /** tool 专属：tool_end 摘要 */
  summary?: string;
  /** tool 专属：输出尾部（限量保留） */
  output?: string;
}

/**
 * 子 Agent 运行状态机：
 * waiting_deps → queued → running ⇄ waiting_user → done | error | cancelled
 * - waiting_user：askUser 等待用户回答（不是假「执行中」）
 * - waiting_deps：依赖未满足
 * running / waiting_user 均占用并发槽
 */
export type SubAgentStatus =
  | "queued"
  | "waiting_deps"
  | "waiting_user"
  | "running"
  | "done"
  | "error"
  | "cancelled";

/** 专家配置：名字 + 适用任务 + 角色指令 + 可选模型；工具与权限始终继承当前会话 */
export interface ExpertProfile {
  id: string;
  name: string;
  /** 适用任务（给主 Agent 选择专家的依据） */
  scope: string;
  /** 角色指令：追加到子 Agent 系统提示 */
  instructions: string;
  /** 可选模型；未指定则继承会话模型 */
  model?: { providerId: string; modelId: string } | null;
  enabled: boolean;
}

/** 专家 AI 配置：生成建议时使用的执行模型 */
export interface ExpertAiTarget {
  providerId: string;
  modelId: string;
}

/** 专家 AI 自动配置产出的一条建议（不落盘，用户确认后才写回专家配置） */
export interface ExpertAiSuggestion {
  /** 对应专家 id（已与本地专家对齐） */
  id: string;
  /** 专家名（展示用） */
  name: string;
  /** 建议模型；null = 继承会话模型 */
  model: { providerId: string; modelId: string } | null;
  /** 改写后的角色指令 */
  instructions: string;
  /** 微调后的适用任务；缺省表示保持不变 */
  scope?: string;
}

/** 单专家角色指令优化结果 */
export interface ExpertAiOptimizedPrompt {
  instructions: string;
}

/** 派发时快照下来的专家信息，用于轨迹展示（历史不随之后改名/停用而变） */
export interface AgentExpertRef {
  id: string;
  name: string;
  /** 实际使用的模型；未覆盖时为空（表示继承会话模型） */
  model?: string;
}

/** 右侧面板展示的 Agent 节点（主 Agent + 子 Agent） */
export interface AgentNodeState {
  id: string;
  /** 所属主会话 id */
  sessionId: string;
  /** 父节点 id；主 Agent 为 null */
  parentId: string | null;
  /** 展示名 */
  name: string;
  /** 任务描述 */
  task: string;
  /** 团队执行阶段；随 agent_tree / agent_status 进入运行轨迹。 */
  stage?: "analysis" | "development" | "testing" | "fix";
  status: SubAgentStatus;
  /** 依赖的子 Agent id（全部完成后才入队执行） */
  dependsOn: string[];
  /** 失败重试次数 */
  attempts: number;
  maxAttempts: number;
  startedAt?: number;
  endedAt?: number;
  /** 终态摘要（成功结果或错误信息） */
  result?: string;
  error?: string;
  reason?: AgentDoneReason;
  /** 过程日志（截断存储）：运行生命周期行（开始执行 / 重试 / 等待回答等） */
  log: Array<{ t: number; text: string }>;
  /** 消息流时间线：正文 / 工具调用 / 提问 / 错误（比 log 更完整的执行记录） */
  transcript?: AgentTranscriptEntry[];
  tokens?: { input: number; output: number };
  /** 是否正在占用写锁 / 终端 / 浏览器等独占资源 */
  busyResource?: "write" | "terminal" | "browser" | null;
  /** 是否在等待用户回答（与 status=waiting_user 等价的冗余标记，便于旧 UI） */
  waitingUser?: boolean;
  /** 该子任务派发时使用的专家（快照，便于轨迹展示） */
  expert?: AgentExpertRef;
}

export interface AgentTreeSnapshot {
  sessionId: string;
  agents: AgentNodeState[];
  /** 并发上限与当前运行数，便于 UI 展示资源竞争 */
  concurrency: { limit: number; running: number };
}
