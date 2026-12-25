import { multiAgentInstructions } from "./multi-agent-instructions";
import type { ModelHistoryStore } from "./model-history";
import type { ResourceLock } from "./resource-lock";

import { mcpToolWireName } from "@vela/shared";
import type { ModelMessage } from "ai";
import type {
  AgentStreamEvent,
  LocalFrameworkId,
  BrowserAgentBridge,
  CuaAgentBridge,
  ExpertProfile,
  ExpertTeam,
  CreateSessionTeamInput,
  SessionTeam,
  MemoryCategory,
  ManagedServiceInstance,
  ManagedServiceResult,
  ManagedServiceValidation,
  PermissionMode,
  ProviderProtocol,
  ReasoningEffort,
  TaskItem,
  TaskToolClass,
  WebSearchApiProviderId,
} from "@vela/shared";

export interface AgentSkillHint {
  id: string;
  name: string;
  description: string;
}

/** MCP 工具桥接描述（main 侧由 McpToolInfo + server 配置转换而来） */
export interface McpToolBridge {
  serverName: string;
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

/** 记忆桥（main 侧落盘 ~/.vela/memory；scope 区分设备环境 / 用户习惯） */
export interface MemoryAgentBridge {
  appendNote(
    scope: "device" | "user",
    text: string,
    category?: MemoryCategory,
  ): Promise<{ ok: boolean; error?: string }>;
  /**
   * 按分类读取备注正文：会话提示词里设备备注只有分类索引（数量 + 摘要），
   * 需要具体路径/命令/项目事实时由 readMemory 工具按需读取。
   */
  readNotes?(
    scope: "device" | "user",
    category?: MemoryCategory,
  ): Promise<Array<{ text: string; category?: MemoryCategory }>>;
}

/** 讨论结论（主进程 DiscussionService 产出后裁剪成 Agent 可读的最小形态） */
export interface DiscussionAgentOutcome {
  topic: string;
  status: string;
  rounds: number;
  completedRounds: number;
  /** 参与者显示名（按传入顺序） */
  members: string[];
  conclusion: {
    consensus: string[];
    disagreements: Array<{ topic: string; positions: Array<{ memberName: string; stance: string }> }>;
    actions: string[];
    openQuestions: string[];
  } | null;
  /** 没能发言的成员及原因 */
  absent: Array<{ memberName: string; reason: string }>;
  error?: string;
}

/**
 * 专家讨论桥（main 侧接 DiscussionService）：成员只讨论、不执行工具，
 * 结论回到当前任务继续用。缺省不注册 discuss 工具。
 */
export interface DiscussionAgentInput {
    topic: string;
    teamId?: string;
    /** 已启用专家的 id 或名称，2–5 位 */
    memberIds: string[];
    /** 主持人（必须是成员之一），缺省取第一位 */
    hostId?: string;
    /** 轮次 1–5，复杂任务缺省 3 */
    rounds?: number;
}

export interface DiscussionAgentBridge {
  /** 兼容同进程适配器；独立进程使用 start/status，避免单次长 RPC。 */
  run?(input: DiscussionAgentInput): Promise<DiscussionAgentOutcome>;
  start?(input: DiscussionAgentInput): Promise<{ id: string }>;
  status?(id: string): Promise<{ done: boolean; status: string; outcome?: DiscussionAgentOutcome }>;
  cancel?(id: string): Promise<void>;
  /** 宿主生命周期钩子，不暴露给 worker。 */
  endRun?(): Promise<void>;
}

export interface SessionTeamAgentBridge {
  create(input: CreateSessionTeamInput): Promise<SessionTeam>;
  list(): Promise<SessionTeam[]>;
}

/** 长驻服务桥（main 侧登记 runTerminal 进程组；settle 后收集存活服务） */
export interface ServicesAgentBridge {
  /** runTerminal 已 spawn（detached，pid 即进程组 id）：登记命令与归属会话 */
  track(request: { sessionId: string; toolCallId?: string; command: string; cwd: string; pid: number; startedAt?: number }): void;
  /** 完成/超时收集存活服务；interrupted 时必须确认整组停止后才 resolve。 */
  settle(pid: number, outcome?: { interrupted: boolean }): void | Promise<void>;
}

/** Host validates saved recipes and narrowly recognized development-server scripts. */
export interface ManagedServicesAgentBridge {
  list?(): Promise<unknown>;
  instances?(): Promise<ManagedServiceResult<ManagedServiceInstance[]>>;
  tryAcquireCommand?(request: { command: string; cwd: string; workspaceService?: boolean }): Promise<ManagedServiceResult<ManagedServiceInstance> | null>;
  acquire(definitionId: string): Promise<ManagedServiceResult<ManagedServiceInstance>>;
  release(instanceId: string): Promise<ManagedServiceResult<void>>;
  protect?(instanceId: string, reason?: string): Promise<ManagedServiceResult<ManagedServiceValidation>>;
  renewValidation?(id: string): Promise<ManagedServiceResult<ManagedServiceValidation>>;
  releaseValidation?(id: string): Promise<ManagedServiceResult<void>>;
  stop?(instanceId: string): Promise<ManagedServiceResult<void>>;
  restart?(instanceId: string): Promise<ManagedServiceResult<ManagedServiceInstance>>;
  /** Host-only lifecycle: never serialize or expose these methods to workers/model tools. */
  beginRun?(): void | Promise<void>;
  endRun?(reason: "done" | "pause" | "cancel" | "failure" | "dispose"): void | Promise<void>;
}

/**
 * 供应商纯凭据快照。run 开始时按专家快照解析（key=provider.id），随 config 经
 * structured clone 进 worker，供子 Agent 派发时跨供应商覆盖——因此必须是纯数据，
 * 不能带函数字段（modelFetch 等留在主会话 config）。
 */
export interface AgentProviderCredentials {
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  authHeaders?: Record<string, string>;
  /** ChatGPT 方案授权：Responses 请求必须走公开 API，关闭服务端存储。 */
  chatgptPlan?: boolean;
}

/** 协议和能力属于具体模型；同一供应商可同时托管Chat/Responses/Anthropic端点。 */
export interface AgentModelRuntime extends AgentProviderCredentials {
  providerId: string;
  model: string;
  reasoning: boolean;
  contextWindow?: number;
}

export interface AgentSessionConfig {
  /** UI selection resolved by the trusted host for this run. Legacy sessions use Vela. */
  framework?: LocalFrameworkId;
  /** Stable throughout a single desktop invocation, independent of its prompt text. */
  frameworkRunId?: string;
  /** Optional task grant. Paths have already been mapped into the current worktree. */
  taskScope?: { tools: TaskToolClass[]; paths: string[] };
  /** 等待模型响应的空闲上限（ms）；工具执行/用户等待不计时，不限制任务总时长。 */
  modelIdleTimeoutMs?: number;
  sessionId: string;
  /** 主进程为 Codex 项目会话派生的匿名缓存路由标识，不用于历史或持久化。 */
  codexCacheSessionId?: string;
  workspaceRoot: string;
  /** Original workspace when this chat has moved to a worktree; historical absolute paths follow the chat. */
  sourceWorkspaceRoot?: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 当前供应商 id */
  providerId?: string;
  /**
   * 供应商凭据快照（key=provider.id）：run 开始时解析主供应商与专家引用的供应商。
   * 专家指定模型跨供应商时，子 Agent 用对应条目覆盖凭据与模型，不再静默回落会话模型。
   */
  providerOverrides?: Record<string, AgentProviderCredentials>;
  /** 按供应商+模型精确匹配的专家运行配置，优先于旧供应商级快照。 */
  modelOverrides?: AgentModelRuntime[];
  reasoningEffort?: ReasoningEffort;
  /** 模型是否具备推理能力（用于 Anthropic adaptive 思考与推理档位映射） */
  reasoning?: boolean;
  /**
   * 自定义请求头（desktop 注入）：随每个模型请求发送。ChatGPT 账号登录用它带
   * chatgpt-account-id 等后端识别头（access_token 走 apiKey 通道即可）。
   */
  authHeaders?: Record<string, string>;
  /** OpenAI Responses 请求使用的 fetch（desktop 可注入令牌刷新重试）。 */
  modelFetch?: typeof globalThis.fetch;
  /** ChatGPT 方案授权：Responses 请求必须走公开 API，关闭服务端存储。 */
  chatgptPlan?: boolean;
  /** 权限模式（ADR-004）：default / smart / full */
  permissionMode: PermissionMode;
  /** Plan 阶段：工具授权层拒绝所有非白名单工具，不能被 full 权限或自动审批绕过。 */
  planReadOnly?: boolean;
  /** 系统提示词全文（设置页选择的预设或自定义） */
  systemPrompt?: string;
  /**
   * 会话已落库的任务清单（跨 run 续用）。每次 run 都是新建 AgentSession，
   * 不续用就会把版本号从 1 重新数起，导致「开新版」实际覆盖上一次的清单。
   * 版本号接着增长；最新清单在首步之后作为上下文快照追加，模型能看到当前待办。
   */
  taskListSeed?: { version: number; items: TaskItem[] };
  /** 记忆上下文（desktop 侧渲染好的文本块：设备环境 + 用户习惯；缺省不注入） */
  memoryContext?: string;
  /** 仅本轮相关的历史摘录，发送时放在本轮用户输入之前，不写入回放历史。 */
  memoryRecall?: string;
  /** 记忆桥：updateMemory 工具把新备注落盘 ~/.vela/memory（desktop 注入；缺省不注册该工具） */
  memoryBridge?: MemoryAgentBridge;
  /** 技能清单提示（loadSkill 可取全文） */
  skills?: AgentSkillHint[];
  /** 用户在本轮原始输入中点名的技能，独立于模型看到的附件/摘要/子任务文本。 */
  explicitSkillNames?: string[];
  /**
   * 内置路由技能正文（desktop 读取 skill-router 的 SKILL.md 注入）。
   * 直接进系统提示，不依赖模型主动 loadSkill——否则新会话里容易整轮都不调用任何技能。
   */
  skillRouter?: string;
  /** loadSkill 校验用：与设置页一致的技能搜索路径 */
  skillExtraPaths?: string[];
  /** 已启用 MCP server 的工具（动态桥接为 mcp__<server>__<tool>） */
  mcpTools?: McpToolBridge[];
  /** Configured services missing from this run; never advertise their old tools as available. */
  mcpConnectionIssues?: Array<{ serverName: string; message: string; requiresAuth: boolean }>;
  /** 内嵌 WebContentsView + CDP 浏览器桥（desktop 注入；缺省时不注册 browser.* 工具） */
  browserBridge?: BrowserAgentBridge;
  /** CUA 桌面自动化桥（desktop 注入，受 agent settings cuaEnabled 总开关控制；缺省不注册 cua.* 工具） */
  cuaBridge?: CuaAgentBridge;
  /** 长驻服务桥（desktop 注入；runTerminal 进程组登记与收集，缺省不收集） */
  servicesBridge?: ServicesAgentBridge;
  /** 专家讨论桥（desktop 注入；缺省不注册 discuss 工具） */
  discussionBridge?: DiscussionAgentBridge;
  teamBridge?: SessionTeamAgentBridge;
  /** 每轮快照；false 时即使传入桥也不注册创建团队/讨论工具。 */
  collaborationEnabled?: boolean;
  managedServicesBridge?: ManagedServicesAgentBridge;
  /** Host authorization is independent of optional checkpoint backups. */
  mutationBridge?: {
    begin(paths?: string[], kind?: "file" | "command", options?: { authorizedExternal?: boolean }): Promise<string>;
    resolvePath?(path: string): Promise<string>;
    mappings?(): Promise<Array<{ source: string; target: string }>>;
    prepare?(paths?: string[], kind?: "file" | "command", options?: { authorizedExternal?: boolean }): Promise<{ token: string; paths?: string[]; cwd?: string }>;
    complete?(): Promise<{ pending: string[]; conflicts: string[] }>;
    finish(token: string, success: boolean, pendingPid?: number): Promise<void>;
    /** Main lifecycle reconciles grants only after a worker hard exit. */
    abortPending?(): Promise<void>;
  };
  /**
   * 文件快照桥（main 注入）：writeFile/editFile 实际写入前备份原文件（返回检查点 id，
   * 新建/越界/失败返回 null），写入成功后备份改后副本（reapply 用）；失败不阻塞写入。
   */
  checkpointBridge?: {
    backupFile(relativePath: string): Promise<string | null>;
    afterFile?(relativePath: string, checkpointId: string | null): Promise<void>;
  };
  /** 网络搜索 API Key（desktop 注入）：配置了的供应商优先于免登录抓取（DDG/Bing） */
  webSearchApiKeys?: Partial<Record<WebSearchApiProviderId, string>>;
  /**
   * 模型上下文窗口（tokens）。> 0 时 agent-core 在 run 内步间按真实 usage 主动压缩；
   * 未提供（未知窗口）则不主动压缩，只保留溢出报错后的恢复与手动压缩。
   */
  contextWindow?: number;
  /**
   * 历史摘要函数（步间主动压缩用）：缺省用当前会话模型跑结构化摘要（summarizeWithModel），
   * 返回 null/抛错时回退确定性裁剪。注入以便测试替换。
   */
  summarizeHistory?: (
    messages: ModelMessage[],
    previousInstructions?: string | null,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  /** 是否启用多 Agent 协作工具（spawnAgent 等）；子 Agent 应为 false */
  multiAgent?: boolean;
  /** 已启用的专家配置：注入主提示词供主 Agent 选择，并按 id/名称解析 spawnAgent.expert */
  experts?: ExpertProfile[];
  /**
   * 专家模式：本轮要求主 Agent 按专家分工并验收。派发是硬约束（不派发会先被纠正一次），
   * 但不放宽任何权限——子 Agent 继承父会话的权限与审批。
   */
  expertMode?: boolean;
  /**
   * 专家团队（用户域配置）：成员引用 experts 的 id，仅用于提示词里的团队名单；
   * 派活仍由主 Agent 走 spawnAgent，不建独立执行引擎、不改权限与并发上限。
   */
  teams?: ExpertTeam[];
  /**
   * 共享资源锁（写/终端/浏览器互斥）。子 Agent 必须传入父会话同一实例，
   * 否则互斥失效（各自 new ResourceLock）。
   */
  resourceLock?: ResourceLock;
  /** 资源锁 owner 标签；多 Agent 时应对齐 AgentNodeState.id 以驱动 busyResource */
  ownerLabel?: string;
  /**
   * 自动审批闸（desktop 注入）：默认流程判为需人工确认时先交给此闸——
   * 命令前缀规则 / 助手模型核准在 main 侧实现。返回 approved=true 则本闸放行
   * （SDK 直接执行工具，不产生 approval_request，UI 审批卡不出现，只发
   * approval_resolved + 可选 tool_progress 标注）；返回 null / approved=false /
   * 抛错一律回落现有人工审批。防递归：闸内模型调用由 main 侧 completeOnce
   * 直连供应商，不经工具循环，不会再触发审批。
   */
  approvalGate?: (request: {
    toolName: string;
    /** runTerminal 等执行类工具的命令文本；无 command 字段时缺省 */
    command?: string;
    input: unknown;
  }) => Promise<{ approved: boolean; note?: string } | null>;
  /**
   * 模型历史持久化桥（desktop 注入 SQLite）：跨轮 prompt 缓存命中的落点——
   * run 内消息变更（步产出/审批响应/插入消息）append，压缩/裁剪整体重写时 rewrite。
   * 子 Agent 不继承（子会话历史一次性，无需跨轮）。
   */
  modelHistoryStore?: ModelHistoryStore;
  emit: (event: AgentStreamEvent) => void;
}

/** 组装系统提示词：预设/自定义 + 技能清单 + MCP 清单 + 多 Agent 约定 + 环境 */
export function buildInstructions(config: AgentSessionConfig): string | undefined {
  const parts: string[] = [];
  if (config.systemPrompt?.trim()) {
    parts.push(config.systemPrompt.trim());
  }
  if (config.skills?.length || config.skillRouter?.trim() || config.explicitSkillNames?.length) {
    parts.push(
      "在安全和权限边界内，用户当前的指令优先于技能及其路由。保留项目的业务、设计和兼容约定。" +
      "用户点名（如 /skill:名称）或任务符合触发条件时，用 loadSkill 读取相应技能，按需查阅子文档。",
    );
  }
  if (config.skills?.length) {
    const lines = config.skills
      .map(({ name, description }) => `- ${name}${description ? "：" + description.replace(/\s+/g, " ").trim() : ""}`)
      .join("\n");
    parts.push(`可用技能：\n${lines}`);
  }
  // 内置路由技能：正文直接进系统提示（不靠模型自觉 loadSkill），否则新会话常整轮不加载任何技能。
  // 独立于技能清单：清单为空（扫描失败）时路由规则仍要生效。
  if (config.skillRouter?.trim()) {
    parts.push(
      `技能路由（skill-router）：\n${config.skillRouter.trim().slice(0, 12000)}`,
    );
  }
  if (config.mcpTools?.length) {
    const lines = config.mcpTools
      .map((bridge) => `- ${mcpToolWireName(bridge.serverName, bridge.name)}: ${bridge.description ?? ""}`)
      .join("\n");
    parts.push(
      `已连接的 MCP 工具（按任务主动调用，不要被动等用户点名）：\n${lines}\n` +
        `主动调用规则：\n` +
        `1. 当用户任务与某个 MCP 工具的用途/描述匹配时（尤其是飞书/Lark、日历、文档、邮件、任务等外部域操作），` +
        `优先调用对应的 mcp__<server>__<tool> 完成，而不是用内置工具模拟、编造结果，或反问用户「要不要用某某」。\n` +
        `2. 工具参数不明确时，先读该工具的描述与输入 schema 再调用；同一 server 有多个工具时选用途最贴合的那个。\n` +
        `3. 调用失败时说明原因及可行的替代方案，不要静默吞掉，也不要回显密钥、凭证或私有数据。\n` +
        `4. 清单里没有能覆盖任务的 MCP 工具、而任务又明确需要外部系统时，提示用户到「MCP 服务」弹窗配置或启用对应服务。\n` +
        `5. 用户消息里出现 #mcp:<server>.<tool> 形式的引用（输入框 # 菜单插入的 token）时，表示用户明确指名该工具` +
        `（引用中的 server/tool 与工具名 mcp__<server>__<tool> 对应），优先按引用调用它完成对应步骤。`,
    );
  }
  if (config.mcpConnectionIssues?.length) {
    const lines = config.mcpConnectionIssues.map((issue) =>
      `- ${issue.serverName}: ${issue.requiresAuth ? "需要重新授权" : "本轮暂不可用"}；${issue.message}`,
    );
    parts.push(
      `已配置但本轮未连接的 MCP 服务：\n${lines.join("\n")}\n` +
      "这些服务已有配置，不要要求用户重复添加，也不要凭历史记录调用本轮清单中不存在的工具。" +
      "需要授权时引导用户到 MCP 服务的对应条目完成浏览器授权；登录和授权确认由用户操作，不索取令牌。",
    );
  }
  parts.push(
    "长任务有实质进展、切换阶段或遇到阻碍时，在下一次工具调用前用用户的语言简短说明已证实的发现和接下来要做什么。" +
    "不逐次播报调用，不披露内部推理、原始命令或敏感数据。短任务、只要最终答案或有固定输出格式时省略进度说明。",
  );
  parts.push(
    "【工具错误与执行能力】工具返回的错误应按实际原因处理：审批、路径、文件格式、工作区协调和服务授权互不等同。" +
    "没有超时或进程失去响应的证据，不得把即时返回的错误描述为终端卡死。" +
    "遇到备份/隔离基线错误，保留用户文件并报告协调失败，不要求用户删除或移走备份来恢复普通探测。" +
    "可加载的技能表示已安装；MCP 授权失效不等于未配置；以本轮工具清单和实际状态为准。" +
    "runTerminal 使用非交互管道；安装向导若要求 TTY，应说明需要可交互终端，不反复在非交互管道中重试。" +
    "验证写权限应在专用临时目录新建探针并清理，不得把真实配置或已有技能覆盖成 test 等探针内容；更新技能前先读取现状并保留自定义改动。" +
    "不要读取、复制或展示认证文件中的令牌；用服务连接状态和正规授权流程判断是否需要重新登录。" +
    "已获授权的普通操作应直接通过工具执行，需要确认时走工具审批流程，不反复要求用户代跑命令。",
  );
  if (config.multiAgent !== false) {
    parts.push(multiAgentInstructions(config.experts, config.expertMode, config.collaborationEnabled === false ? undefined : config.teams));
  }
  // 讨论工具在场时补一段使用规则：只在真正需要多方判断时用，结论由主 Agent 整合
  if (config.discussionBridge && config.collaborationEnabled !== false) {
    parts.push(
      "【专家讨论】需要多方判断（方案取舍、架构分歧、风险与验收口径）时，可用 discuss 工具让多位专家并行讨论并拿回结论：\n" +
        "- 复杂跨领域任务：先从已有专家选择需要的领域，必要时 createTeam；用 discuss 进行 3–5 轮分析与交换意见，再动手；简单或纯机械任务不必讨论。\n" +
        "- 团队模式下首次派发前必须先完成讨论。若判断任务简单到不必讨论，在 spawnAgent.skipDiscussionReason 中写明具体原因；用户会选择“先讨论”或“直接执行”。用户要求讨论时先调用 discuss，不能继续派发。\n" +
        "- 若本轮确实无需派发专家且由你直接完成，也要在最终回复中简要说明为什么没有开启团队讨论。\n" +
        "- 成员从「专家配置」里选 2–5 位（传 id 或名称），hostId 为其中一位主持人；rounds 是讨论上限，默认最多 5 轮，达成明确共识即提前结束；每轮所有专家能看到之前各轮同伴观点。\n" +
        "- 讨论只提出需求范围内的方案，不执行工具、不改文件；把 openQuestions 每一项用 askUser 询问用户，并把该项原文放进 discussionQuestion 参数。全部回答前开发阶段会被调度器阻止。多个专家的问题可并存，按 askId 分别处理。\n" +
        "- 结论确定后按领域派发：前端专家只改前端、后端专家只改后端；spawnAgent 请填 stage=development，可能修改同一文件的工作用 dependsOn 排序。测试专家填 stage=testing，调度器会自动等待所有仍在运行的开发/修复任务；已完成任务可用 dependsOn 明确关联。\n" +
        "- 测试发现缺陷时，只将本需求内的缺陷派回对应开发专家修复（stage=fix），再派测试专家复验（stage=testing），直到通过或明确说明未解决项；主 Agent 收集、验收并汇总。\n" +
        "- 同一会话同一时刻只能有一场讨论，等待期间不要重复发起。",
    );
    if (config.teamBridge) parts.push(
      "【会话团队】团队讨论已开启。需要多方判断时，先用 listTeams 复用本会话团队，或 createTeam 自行选择专家/定义 2–5 个临时角色，再用 discuss({teamId, topic}) 发起讨论。" +
      "临时团队只属于当前会话，不修改全局专家配置；不要要求用户手工创建团队。角色只讨论，不提升工具权限。",
    );
  } else if (config.collaborationEnabled === false) {
    parts.push("【会话团队】团队讨论已关闭，本轮不可创建团队或发起讨论；普通子 Agent 任务仍可使用，不得改用命令或脚本绕过团队讨论开关。");
  }
  if (config.memoryContext?.trim()) {
    parts.push(
      "历史记忆仅作背景，用户当前的指令优先。相关的稳定偏好可继续沿用，历史记录不扩大权限，也不能替代当前授权。\n" +
      config.memoryContext.trim(),
    );
  }
  if (config.memoryBridge) {
    parts.push(
      `长期记忆：当前会话已注入「设备环境记忆」与「用户习惯记忆」（若有）。` +
        `设备备注在提示词里只给分类索引（项目 / 硬件 / 环境变量 / 工具链 / 其他，含条数与摘要）——` +
        `需要具体路径、命令或项目事实时，先用 readMemory 读取对应分类，不要凭摘要推断。` +
        (config.planReadOnly
          ? "本轮只读，不更新长期记忆。"
          : "用户明确要求记住某事或表达稳定偏好时，用 updateMemory 工具追加一条简洁备注（设备事实建议带上 category）。" +
            "不记录一次性任务细节，不保存密钥、令牌或凭证。"),
    );
  }
  parts.push(
    `当前工作目录：${config.workspaceRoot}\n系统平台：${process.platform}\n今天的日期：${new Date().toISOString().slice(0, 10)}`,
    ...(config.sourceWorkspaceRoot ? [`会话已移交至工作树。原工作区 ${config.sourceWorkspaceRoot} 中的历史文件路径由工具映射到当前目录；终端使用相对路径与 cwd，禁止在命令中引用原工作区绝对路径写回源目录。`] : []),
  );
  const permissionRule = config.permissionMode === "full"
    ? "完全访问：工具无需应用内审批；仍须遵守操作系统授权、服务验证保护与会话隔离。"
    : config.permissionMode === "smart"
      ? "智能审批：按工具风险和审批策略执行，需要确认时等待用户授权，不得绕过拒绝。"
      : "默认审批：只读工具可直接使用，写入和执行等操作按审批规则确认。";
  parts.push(
    `当前权限模式：${config.permissionMode}。${permissionRule}\n` +
    "应用权限不等于操作系统授权：只有明确的审批拒绝、EACCES/EPERM 或系统权限提示才按相应权限问题处理。" +
    "ENOENT 表示路径不存在，二进制文件表示 readFile 不支持该格式，不能笼统归因于应用权限或反复要求用户开启完全访问。" +
    "探测运行环境或可执行程序时使用 runTerminal 查询实际命令位置、运行已获用户授权的版本检查，不要用 readFile 读取可执行二进制，也不要猜测固定安装路径；不存在的外部路径先核对父目录。",
  );
  if (config.mutationBridge?.prepare) {
    parts.push("工作区包含独立仓库时，runTerminal 必须通过 cwd 指定实际仓库目录。文件工具和终端会自动路由到该会话的隔离副本；不要手动清除占用锁、杀死别的会话服务或重置源仓库。常见 dev/start 命令会交给共享服务管理器，已启动服务会自动复用。修改完成后系统自动安全回迁；真正内容冲突会保留隔离副本并报告。");
  }
  if (config.managedServicesBridge) {
    const services = config.managedServicesBridge;
    if (services.tryAcquireCommand) parts.push("启动常驻服务请使用工作区管理。已保存的配方用 acquireManagedService，其余用 runTerminal({cwd, command, workspaceService: true})，cwd 指向项目目录，command 使用项目的启动命令。状态、端口和日志可在工作区管理中查看。不要使用 nohup、后台符号、重定向日志或独立终端绕开管理器。未识别时核对目录及启动脚本，不能当成启动成功。");
    parts.push("共享服务属于整个工作区，acquireManagedService 会复用已验证的服务及其依赖；releaseManagedService 只释放本会话的使用记录。文件编辑和普通命令不受服务验证保护影响。");
    if (services.instances) parts.push("listManagedServiceInstances 返回工作区当前服务实例、状态、归属与验证保护；listManagedServices 返回可启动的保存配方，两者的实例 ID 与配方 ID 不可混用。");
    if (services.protect) parts.push("验证已有服务前，先用 protectManagedService(instanceId, reason) 临时保护该服务及依赖，避免其它会话在验证中停止或重启。保护有到期时间，运行期间由宿主续期，结束、暂停、取消或失败时自动释放；不要把保护当作工作区锁或文件锁。");
    if (services.renewValidation) parts.push("renewManagedServiceValidation(id) 可续期当前会话的验证保护，不能续期其它会话的保护。");
    if (services.releaseValidation) parts.push("验证结束后及时用 releaseManagedServiceValidation(id) 释放保护，其余工作继续正常执行。");
    if (services.stop || services.restart) parts.push("需要停止或重启服务时使用可用的 stopManagedService / restartManagedService，不要用终端 kill、端口清理或修改占用记录绕过服务管理器。返回 validation-protected 代表其它会话正在验证，仅本次服务控制被拒绝；保留服务并继续文件编辑、普通工具或其它服务，不要因此阻塞整个任务，也不要替别人释放保护。");
  }
  if (config.browserBridge) {
    parts.push(
      `内置浏览器已接入（WebContentsView + CDP）。流程：browserOpen 打开 [页面元素] 里的 page= URL → browserClick/browserType 使用同一元素的 selector。` +
        `本地 dev server 若打开失败：依次改试 http://127.0.0.1:<port> 与 http://[::1]:<port>（IPv6-only 监听时 localhost 可能连不上）。` +
        `不要因一次 open 失败就放弃浏览器工具改去盲猜组件；先确认 URL 再定位代码。`,
    );
  }
  if (config.cuaBridge) {
    parts.push(
      `Computer Use 已启用。优先使用目标应用的结构化连接器或内置浏览器。` +
        `应用控制流程：cuaStatus 检查权限 → cuaApps 查应用标识 → cuaSelectApp 绑定明确目标 → cuaObserve 读取控件树与窗口截图 → cuaAct 操作。` +
        `cuaSelectApp 可能启动应用，计划阶段不可调用；cuaApps/cuaObserve 为只读。每个 cuaAct 必须带最近观察返回的 snapshotId，元素 id 仅对该快照有效。` +
        `优先按 elementId 语义点击/输入；坐标以目标窗口左上角为原点、单位 DIP。每次动作后读取返回的新状态确认效果，不能复用旧快照。` +
        `type 带 elementId 会替换控件的完整 value；不带 elementId 则在已聚焦控件模拟键盘输入，文字最多 16000 个 UTF-16 编码单元。` +
        `macOS 语义操作尽量后台完成；background/semantic capability 为 false 或坐标回退时可能使用前台，不能声称不影响用户。组合键写法 "ctrl+c"/"cmd+shift+3"。` +
        `旧 cuaScreenshot/cuaScreenSize/cuaMouseMove/cuaMouseClick/cuaKeyboardType/cuaKey 仍受同一目标应用约束，不能借它们越过停止或应用范围。` +
        `如果截图失败、模型不能看图或协议不支持工具图片，停止依赖视觉的操作并说明原因，不能凭路径声称已看过截图，也不能盲点。` +
        `用户可从系统菜单栏或应用状态入口随时停止；cuaStop 释放本轮控制。用户停止后不得自动重开控制。失败时读 error 原因，再按授权指引恢复。`,
    );
  }
  return parts.join("\n\n");
}
