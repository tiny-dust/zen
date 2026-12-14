import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
  isWorkItemKind,
  isWorkItemStatusGroup,
  restoreRunSummaryFromMessages,
  WORK_DIR_TOKEN_PATTERN,
} from "@vela/shared";
import type {
  AgentStreamEvent,
  AskUserQuestionEvent,
  ChatMessagePart,
  RemoteWorkAutoAdvance,
  RemoteWorkItemDetail,
  RemoteWorkItemSession,
  RemoteWorkItemSource,
  RemoteWorkItemSummary,
  RemoteWorkMemoryList,
  RemoteWorkMemorySaveInput,
  RemoteWorkMemorySaveResult,
  RemoteWorkSessionState,
  SessionRecord,
  Task,
  TaskListResult,
  TaskPlanState,
  WorkItem,
  WorkItemKind,
  WorkItemStatus,
  WorkItemStatusGroup,
  WorkspaceGroup,
} from "@vela/shared";
import type { LarkChatStartResult } from "../agent-runner";
import type { createSession, getSession } from "../workspace-db";

type SessionSnapshot = NonNullable<ReturnType<typeof getSession>>;
const MAX_RELAY_FRAME = 32_768;
// Leave room for the relay's 32 KiB inbound frame limit, including JSON envelope and escaping.
const RESPONSE_BUDGET = 30_000;
// 目录（模型/技能/MCP 工具）属慢变数据：短时缓存，避免每次请求都扫盘/连 MCP。
const CATALOG_TTL = 30_000;
// 目录自身预算收紧一点，给帧包装留余量；超出则按列表收缩，而不是整帧失败。
const CATALOG_BUDGET = 24_000;
type ConnectionStatus = "disabled" | "connecting" | "connected" | "disconnected" | "error";
/** 手机档位：view 只读，operate 可在只读之上追加写操作 */
export type DeviceAccess = "view" | "operate";
/** 手机动作 → 所需档位。只在这里集中声明，表外动作一律拒绝（默认拒绝，新增动作必须显式登记）。 */
export const REMOTE_ACTION_TIERS: Record<string, DeviceAccess> = {
  "catalog.list": "view",
  "sessions.list": "view",
  "sessions.get": "view",
  "ask.list": "view",
  "tasks.list": "view",
  "tasks.get": "view",
  "message.send": "operate",
  "ask.answer": "operate",
  "session.model": "operate",
  "sessions.create": "operate",
  "sessions.archive": "operate",
  "tasks.start": "operate",
  "tasks.accept": "operate",
  "work.items.list": "view",
  "work.items.get": "view",
  // 飞书收集任务的写操作：只改桌面本地收集项（完成 / 分类 / 软删除），不触达飞书原数据
  "work.items.complete": "operate",
  "work.items.set-kind": "operate",
  "work.items.delete": "operate",
  // 飞书集成记忆：查看任意档位可读；增删改需要 operate
  "work.memory.list": "view",
  "work.memory.save": "operate",
  "work.memory.remove": "operate",
};
/** 旧配对记录没有档位字段：一律按只读处理，不得静默提权 */
function readAccess(value: unknown): DeviceAccess {
  return value === "operate" ? "operate" : "view";
}

/** 手机可选模型：只含桌面已启用的供应商与模型 */
export interface CatalogModel {
  providerId: string;
  modelId: string;
  label: string;
  providerName: string;
}
export interface CatalogSkill {
  name: string;
  description: string;
}
export interface CatalogTool {
  server: string;
  name: string;
  description: string;
}
export interface RemoteCatalog {
  models: CatalogModel[];
  skills: CatalogSkill[];
  tools: CatalogTool[];
}
/** 已下发给 App 的待答问询（只保留白名单字段，供收件箱按需拉取） */
export interface PendingAsk {
  askId: string;
  question: string;
  options: string[];
  allowFreeText: boolean;
  multiple?: boolean;
  createdAt: number;
}
interface DeviceConfig {
  enabled: boolean;
  relayUrl: string;
  deviceId: string;
  secret: string;
  deviceName: string;
  /** 已配对手机的档位；缺失按 view 处理（旧记录不静默提权） */
  access?: DeviceAccess;
}
export interface RemoteStatus {
  enabled: boolean;
  relayUrl: string;
  deviceId: string;
  deviceName: string;
  access: DeviceAccess;
  status: ConnectionStatus;
  error?: string;
}
export interface RemoteDeps {
  file: string;
  broadcast: (channel: string, payload: RemoteStatus) => void;
  listGroups: () => WorkspaceGroup[];
  getSession: (id: string) => SessionSnapshot | undefined;
  createSession: (workspaceId: string, id?: string) => ReturnType<typeof createSession>;
  isBusy: (id: string) => boolean;
  /** 写回 Agent 问询答案；返回 false 表示该 askId 已不在待答集合（过期/已被回答） */
  resolveAsk: (id: string, askId: string, answer: string) => boolean | Promise<boolean>;
  continueChat: (
    id: string,
    text: string,
    send: (event: AgentStreamEvent) => void,
    onFinished: () => void,
  ) => LarkChatStartResult;
  /** App 可选目录：桌面已启用的模型 + 已安装技能 + 已启用 MCP 工具（供应商密钥一律不经此处下发） */
  listCatalog: () => Promise<RemoteCatalog>;
  /** 会话级模型覆盖（null 跟随全局默认时由桌面侧自行处理，这里只接受显式值） */
  setSessionModel: (sessionId: string, providerId: string, modelId: string) => void;
  /** 任务命令面：直接复用桌面 tasks/service，档位与参数校验仍在本文件 */
  listTasks: () => TaskListResult;
  getTaskDetail: (id: string) => { task: Task } | null;
  getTaskPlanState: (id: string) => TaskPlanState | null;
  runTaskNow: (id: string) => { ok: boolean; error?: string };
  acceptTask: (id: string) => Task | null;
  /** 归档会话：只归档，可见性由本文件按 listGroups 校验后再调用 */
  archiveSession: (id: string) => void | Promise<void>;
  /** 会话生效模型的上下文窗口（真实能力值）；解析不出来返回 null，手机端据此整块不渲染 */
  contextWindowTokens: (session: SessionRecord) => Promise<number | null>;
  /** 当前飞书身份 open_id；未登录返回 null（手机端传参一律忽略，不伪造空数据） */
  readWorkOwner: () => Promise<string | null>;
  /** 按 owner 键集分页读飞书任务；status 为界面分组筛选；非法游标返回 ok:false */
  listWorkItemPage: (
    ownerOpenId: string,
    input: { cursor?: string; limit?: number; status?: WorkItemStatusGroup },
  ) =>
    | { ok: true; items: WorkItem[]; nextCursor: string | null }
    | { ok: false; reason: "invalid_cursor" };
  /** 按 owner + id 查详情；他人任务与不存在同样返回 null */
  getWorkItem: (ownerOpenId: string, id: string) => WorkItem | null;
  /** 自动化概况白名单投影（已归一原因码，不含目录与设置原体） */
  workAutoAdvance: (ownerOpenId: string) => RemoteWorkAutoAdvance;
  /** 会话运行态快照；桌面没有该会话对象时返回 null（不据此推断完成/失败） */
  workSessionRunState: (sessionId: string) => WorkSessionRunState | null;
  /** 人工确认完成：走 updateItem 状态机（pending_confirm → done 允许），负责人字段不变 */
  completeWorkItem: (ownerOpenId: string, id: string) => boolean;
  /** 人工纠正分类：kind 只接受 code/daily，桌面侧再校验一次 */
  setWorkItemKind: (ownerOpenId: string, id: string, kind: WorkItemKind) => boolean;
  /** 软删除：留去重墓碑，幂等；他人任务与不存在的 id 返回 false */
  deleteWorkItem: (ownerOpenId: string, id: string) => boolean;
  /** 记忆 + 可选目录（只有 token 与相对标签，绝不含绝对路径） */
  listWorkMemory: (ownerOpenId: string) => RemoteWorkMemoryList;
  /** 保存记忆：dirToken 由桌面解析成目录，token 失效/越界回 dir_not_allowed */
  saveWorkMemory: (ownerOpenId: string, input: RemoteWorkMemorySaveInput) => RemoteWorkMemorySaveResult;
  removeWorkMemory: (ownerOpenId: string, id: string) => boolean;
  connect?: (url: string) => WebSocket;
}

/** 手机端记忆入参上限：与 memory.ts 的清洗规则一致，超限一律按非法请求拒绝 */
const MEMORY_NAME_MAX = 80;
const MEMORY_ALIAS_MAX = 80;
const MEMORY_ALIASES_MAX = 20;
const MEMORY_VERSION_MAX = 80;

/** 会话运行态快照（结构同 AgentSession.getRunState()）；只读，不改变运行行为 */
export interface WorkSessionRunState {
  runActive: boolean;
  paused: boolean;
  waitingApproval: boolean;
  waitingAskCount: number;
  inserting: boolean;
}

/** 任务状态白名单：库里出现未知值时不透传给手机 */
const WORK_ITEM_STATUS_SET: ReadonlySet<string> = new Set([
  "pending_confirm",
  "todo",
  "advancing",
  "waiting_user",
  "done",
  "failed",
]);

/** 允许下发的原因码；其余（可能含路径/命令）一律归一为 run_failed */
const WORK_REASON_CODES: ReadonlySet<string> = new Set([
  "ambiguous",
  "dir_missing",
  "not_authorized",
  "owner_unknown",
  "run_failed",
]);

/** 上游停推的原因前缀：库里写的是 `upstream_inactive:<状态名>`，状态名单独走 upstreamStatus */
const UPSTREAM_INACTIVE = "upstream_inactive";
/** 原因码未知（可能含路径/命令）时统一归一为它，不透传原文 */
const RUN_FAILED = "run_failed";

/** 原因码归一：上游停推归到 upstream_inactive；白名单外一律 run_failed */
function safeWorkBlockedReason(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value === UPSTREAM_INACTIVE || value.startsWith(`${UPSTREAM_INACTIVE}:`)) return UPSTREAM_INACTIVE;
  return WORK_REASON_CODES.has(value) ? value : RUN_FAILED;
}

/** 上游状态名上限：手机只用于展示，超长截断 */
const UPSTREAM_STATUS_MAX = 40;
/** 飞书 ID 形态（oc_/ou_/on_/om_/cli_ 前缀）：状态名不该长这样，一律不下发 */
const UPSTREAM_ID_LIKE = /^(?:oc|ou|on|om|cli)_/i;

/** 上游状态名白名单：只接受非空字符串；ID 形态或空串置 null（= 不展示） */
function safeUpstreamStatus(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim().slice(0, UPSTREAM_STATUS_MAX);
  if (!text || UPSTREAM_ID_LIKE.test(text)) return null;
  return text;
}

/** 上游活跃标记：只接受布尔；字符串 "false"、0/1 等一律 null（= 未核对） */
function safeUpstreamActive(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

/** 摘录脱敏：抹掉绝对/家目录路径，折叠换行，截断 200 */
function safeWorkExcerpt(value: unknown): string {
  const text = remoteText(value, 2_000)
    .replace(/(?:^|\s)(?:~|[A-Za-z]:)?[\\/](?:[\w.@+~-]+[\\/])+[\w.@+~-]*/g, " [路径]")
    .replace(/\s+/g, " ")
    .trim();
  return text.slice(0, 200);
}

function safeWorkSources(sources: WorkItem["sources"]): RemoteWorkItemSource[] {
  if (!Array.isArray(sources)) return [];
  // 文档来源（kind=link）不下发到手机：它的正文可能在桌面端，手机上只保留对话/纪要摘录
  return sources
    .filter((source) => source.kind !== "link")
    .slice(0, 20)
    .map((source) => ({
    kind: source.kind === "minutes" ? "minutes" : "chat",
    name: remoteText(source.sourceName, 100),
    authorName: source.authorName ? remoteText(source.authorName, 100) : null,
    sentAt: typeof source.sentAt === "number" ? source.sentAt : null,
    excerpt: safeWorkExcerpt(source.excerpt),
  }));
}

/** 列表项：不带 workspacePath、sessionId、goal 与来源正文 */
function safeWorkSummary(item: WorkItem): RemoteWorkItemSummary {
  const status: WorkItemStatus = WORK_ITEM_STATUS_SET.has(item.status) ? item.status : "todo";
  return {
    id: item.id,
    title: remoteText(item.title, 200),
    status,
    ownerName: item.ownerName ? remoteText(item.ownerName, 100) : null,
    dueAt: typeof item.dueAt === "number" ? item.dueAt : null,
    projectHint: item.projectHint ? remoteText(item.projectHint, 100) : null,
    updatedAt: typeof item.lastSeenAt === "number" ? item.lastSeenAt : 0,
    hasSession: Boolean(item.sessionId),
    // 上游状态只做展示与「停推」说明：顺序无关，null 表示未核对（手机端不渲染该徽标）
    upstreamStatus: safeUpstreamStatus(item.upstreamStatus),
    upstreamActive: safeUpstreamActive(item.upstreamActive),
  };
}

/**
 * 推进状态映射：只用可核验证据。
 * - 会话在跑 / 等审批 / 等回答：以会话运行态为准
 * - advancing 但桌面已没有该会话对象：unknown（「状态未同步」），不猜在跑
 * - advancing 且会话对象存在但没在跑：ended（本轮结束；是否完成仍看 item.status）
 * - done / failed 只来自 item.status
 */
function mapWorkSessionState(
  status: WorkItemStatus,
  run: WorkSessionRunState | null,
): { state: RemoteWorkSessionState; note: string | null } {
  if (status === "failed") return { state: "failed", note: null };
  if (status === "done") return { state: "ended", note: "任务已确认完成" };
  if (run) {
    if (run.inserting || run.runActive || run.paused) return { state: "running", note: null };
    if (run.waitingApproval) return { state: "waiting_approval", note: null };
    if (run.waitingAskCount > 0) return { state: "waiting_user", note: null };
  }
  if (status === "advancing") {
    return run
      ? { state: "ended", note: "会话已结束，待确认完成" }
      : { state: "unknown", note: "状态未同步" };
  }
  if (status === "waiting_user") return { state: "waiting_user", note: null };
  return run ? { state: "created", note: null } : { state: "unknown", note: "状态未同步" };
}

/**
 * 关联会话：sessionId 只来自已按 owner 校验过的任务；
 * 会话记录读不到（不存在/不可见）时整体 null，不加旁路查询。
 */
function safeWorkSession(item: WorkItem, deps: RemoteDeps): RemoteWorkItemSession | null {
  const sessionId = item.sessionId;
  if (!sessionId) return null;
  let title: string | null = null;
  let lastActivityAt: number | null = null;
  try {
    const record = deps.getSession(sessionId);
    if (!record) return null;
    title = remoteText(record.session.title, 200) || null;
    lastActivityAt = typeof record.session.updatedAt === "number" ? record.session.updatedAt : null;
  } catch {
    return null;
  }
  let run: WorkSessionRunState | null = null;
  try {
    run = deps.workSessionRunState(sessionId);
  } catch {
    run = null;
  }
  const mapped = mapWorkSessionState(item.status, run);
  return { sessionId, state: mapped.state, title, lastActivityAt, note: mapped.note };
}

/** 详情：白名单字段 + 归一原因码；不含 workspacePath、认证快照与设置原体 */
function safeWorkDetail(item: WorkItem, deps: RemoteDeps): RemoteWorkItemDetail {
  return {
    item: {
      ...safeWorkSummary(item),
      goal: remoteText(item.goal, 2_000),
      blockedReason: safeWorkBlockedReason(item.blockedReason),
      sources: safeWorkSources(item.sources),
    },
    session: safeWorkSession(item, deps),
  };
}

/** accountScope：只给 owner 的 sha256 前 8 位，供手机换号清空缓存，不含 open_id */
function workAccountScope(ownerOpenId: string): string {
  return createHash("sha256").update(ownerOpenId).digest("hex").slice(0, 8);
}

function catalogText(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() ? value.slice(0, max) : null;
}

/** 目录只保留白名单字段并截断长度，避免把注入源的额外字段（密钥等）带给 App */
function normalizeCatalog(input: RemoteCatalog): RemoteCatalog {
  const models: CatalogModel[] = [];
  for (const item of Array.isArray(input.models) ? input.models : []) {
    const providerId = catalogText(item?.providerId, 128);
    const modelId = catalogText(item?.modelId, 200);
    if (!providerId || !modelId) continue;
    models.push({ providerId, modelId, label: catalogText(item.label, 200) ?? modelId,
      providerName: catalogText(item.providerName, 100) ?? providerId });
  }
  const skills: CatalogSkill[] = [];
  for (const item of Array.isArray(input.skills) ? input.skills : []) {
    const name = catalogText(item?.name, 100);
    if (!name) continue;
    skills.push({ name, description: catalogText(item.description, 200) ?? "" });
  }
  const tools: CatalogTool[] = [];
  for (const item of Array.isArray(input.tools) ? input.tools : []) {
    const server = catalogText(item?.server, 100);
    const name = catalogText(item?.name, 100);
    if (!server || !name) continue;
    tools.push({ server, name, description: catalogText(item.description, 200) ?? "" });
  }
  const catalog: RemoteCatalog = { models, skills, tools };
  // 条目多而描述长时逐级对半收缩，宁可少列也不整帧超限失败。
  while (Buffer.byteLength(JSON.stringify(catalog)) > CATALOG_BUDGET) {
    // 只收缩还能变短的列表：长度已为 1 的列表再对半仍是 1，会原地死循环。
    const target = [tools, skills, models].find((list) => list.length > 1);
    if (!target) break;
    target.length = Math.ceil(target.length / 2);
  }
  return catalog;
}

function relayEndpoint(input: string): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("请输入有效的 wss:// 服务地址");
  }
  if (url.protocol !== "wss:" || !url.hostname || url.username || url.password || url.search || url.hash ||
      (url.pathname !== "/" && url.pathname !== "/ws/device")) {
    throw new Error("仅支持不含凭据或参数的 wss:// 服务地址");
  }
  url.pathname = "/ws/device";
  return url.toString();
}

function safeSession(session: SessionSnapshot["session"]) {
  return {
    id: session.id,
    title: session.title.slice(0, 200),
    workspaceId: session.workspaceId,
    archived: session.archived,
    updatedAt: session.updatedAt,
  };
}

/** 单条消息最多下发的工具段：手机只需要最近的步骤，超出会挤占正文预算 */
const MESSAGE_TOOL_PARTS = 40;

function remoteText(value: unknown, max: number): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

/** 取第一行做摘要：任务正文可能含代码与路径，整段不下发 */
function firstLine(value: unknown, max: number): string {
  return remoteText(value, max).split("\n")[0]?.trim().slice(0, max) ?? "";
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * 下发到手机的工具段：只保留展示需要的字段。
 * 工具入参（args）与输出（output）整块不带——里面常有绝对路径、命令原文和终端输出；
 * 委派卡需要的少量字段单独提取成 delegate。
 */
export interface RemoteToolPart {
  type: "tool";
  toolCallId: string;
  toolName: string;
  /** 工具状态（ToolCallState 原值，手机端只认已知值） */
  state: string;
  message?: string;
  percent?: number;
  summary?: string;
  error?: string;
  delegate?: { name: string; task: string; status: string; expert: string };
}

/** 会话上下文用量：真实上报的输入 token + 会话生效模型的窗口；任一缺失即不下发 */
export interface RemoteUsage {
  inputTokens: number;
  contextWindow: number;
}

/** spawnAgent 委派摘要：全部来自工具真实入参/结果，缺的字段留空由手机端整块不渲染 */
function delegateOf(part: Extract<ChatMessagePart, { type: "tool" }>): RemoteToolPart["delegate"] {
  const args = recordOf(part.args);
  const output = recordOf(part.output);
  const delegate = {
    name: remoteText(args.name, 100),
    task: firstLine(args.task, 200),
    status: remoteText(output.status, 32),
    expert: remoteText(recordOf(output.expert).name, 100),
  };
  return delegate.name || delegate.task || delegate.expert ? delegate : undefined;
}

/** 消息分段 → 手机可见工具段；推理正文与纯文本段不重复下发（正文已在 content 里） */
function safeToolParts(parts: ChatMessagePart[] | undefined): RemoteToolPart[] | undefined {
  if (!Array.isArray(parts) || !parts.length) return undefined;
  const tools: RemoteToolPart[] = [];
  for (const part of parts) {
    if (part?.type !== "tool") continue;
    const toolCallId = remoteText(part.toolCallId, 128);
    const toolName = remoteText(part.toolName, 100);
    if (!toolCallId || !toolName) continue;
    const message = remoteText(part.message, 120);
    const summary = remoteText(part.summary, 240);
    const error = remoteText(part.error, 240);
    const delegate = toolName === "spawnAgent" ? delegateOf(part) : undefined;
    tools.push({
      type: "tool",
      toolCallId,
      toolName,
      state: remoteText(part.state, 32),
      ...(message ? { message } : {}),
      ...(typeof part.percent === "number" && Number.isFinite(part.percent) ? { percent: part.percent } : {}),
      ...(summary ? { summary } : {}),
      ...(error ? { error } : {}),
      ...(delegate ? { delegate } : {}),
    });
  }
  return tools.length ? tools.slice(-MESSAGE_TOOL_PARTS) : undefined;
}

/** 会话上下文用量：只用落库的真实 run usage 与模型真实窗口，缺一个就整块 null（不估算） */
async function sessionUsage(
  deps: RemoteDeps,
  session: SessionRecord,
  messages: SessionSnapshot["messages"],
): Promise<RemoteUsage | null> {
  const inputTokens = restoreRunSummaryFromMessages(messages)?.usage?.inputTokens;
  if (typeof inputTokens !== "number" || !Number.isSafeInteger(inputTokens) || inputTokens <= 0) return null;
  try {
    const contextWindow = await deps.contextWindowTokens(session);
    if (typeof contextWindow !== "number" || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return null;
    return { inputTokens, contextWindow };
  } catch {
    return null;
  }
}

/** 任务列表一次最多下发的条数：手机只渲染最近任务，避免整帧超限 */
const TASK_LIST_LIMIT = 100;

/** 列表只要定位与状态：不带依赖图、计划全文、授权目录与执行日志 */
function safeTaskSummary(task: Task) {
  return { id: task.id, title: task.title.slice(0, 200), status: task.status, updatedAt: task.updatedAt };
}

/** 详情只给验收所需字段：不返回 grant（含绝对路径）、attempts、锚会话与 worktree 细节 */
function safeTaskDetail(task: Task) {
  return {
    id: task.id,
    title: task.title.slice(0, 200),
    goal: task.goal.slice(0, 2_000),
    status: task.status,
    acceptance: task.acceptance,
    ...(task.priority ? { priority: task.priority } : {}),
    ...(task.category ? { category: task.category } : {}),
    dependsOn: (task.dependsOn ?? []).slice(0, 50),
    ...(task.wait ? { wait: task.wait.kind } : {}),
    // 只带错误码：错误正文可能含本机绝对路径，留给桌面查看。
    ...(task.lastError ? { lastError: task.lastError.code.slice(0, 100) } : {}),
    archived: task.archivedAt !== undefined,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

export class RemoteBridge {
  private config: DeviceConfig | null = null;
  private socket: WebSocket | null = null;
  private status: ConnectionStatus = "disabled";
  private error: string | undefined;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private retryDelay = 1_000;
  private ready = false;
  private pendingPair: { resolve: (code: { code: string; expiresAt: number }) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private pendingRotation: { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null;
  private readonly sending = new Set<string>();
  private readonly watched = new Set<string>();
  /** 已推给 App 的待答问询：askId → 会话 + 已下发的白名单字段（供收件箱整体拉取） */
  private readonly asks = new Map<string, { sessionId: string; ask: PendingAsk }>();
  /** 目录短时缓存，避免每次 RPC 都扫技能目录 / 连 MCP */
  private catalogCache: { at: number; data: RemoteCatalog } | null = null;

  constructor(private readonly deps: RemoteDeps) {}

  async start(): Promise<RemoteStatus> {
    try {
      const raw = await readFile(this.deps.file, "utf8").catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (raw === null) {
        const next = { enabled: false, relayUrl: "", deviceId: randomUUID(), secret: randomBytes(32).toString("hex"), deviceName: "" };
        await this.save(next);
        this.config = next;
      } else {
        const value: unknown = JSON.parse(raw);
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid config");
        const data = value as Record<string, unknown>;
        if (typeof data.deviceId !== "string" || !data.deviceId ||
            typeof data.secret !== "string" || !/^[0-9a-f]{64}$/.test(data.secret) ||
            typeof data.relayUrl !== "string" || typeof data.enabled !== "boolean") {
          throw new Error("invalid config");
        }
        if (data.relayUrl) relayEndpoint(data.relayUrl);
        const deviceName = typeof data.deviceName === "string" ? data.deviceName : "";
        const next = {
          deviceId: data.deviceId, secret: data.secret, relayUrl: data.relayUrl, deviceName,
          enabled: data.enabled && Boolean(data.relayUrl && deviceName),
          // 老记录没有档位时保持「字段不存在」，读取侧按 view 处理；不主动写入默认档位。
          access: data.access === "operate" || data.access === "view" ? data.access as DeviceAccess : undefined,
        };
        if (Object.hasOwn(data, "username") || Object.hasOwn(data, "password") || next.enabled !== data.enabled) {
          await this.save(next);
        }
        this.config = next;
      }
    } catch {
      this.status = "error";
      this.error = "远程配置无法读取或保存，请在本地检查";
      this.publish();
      return this.getConfig();
    }
    if (this.config.enabled) this.open();
    this.publish();
    return this.getConfig();
  }

  getConfig(): RemoteStatus {
    return {
      enabled: this.config?.enabled ?? false,
      relayUrl: this.config?.relayUrl ?? "",
      deviceId: this.config?.deviceId ?? "",
      deviceName: this.config?.deviceName ?? "",
      access: readAccess(this.config?.access),
      status: this.status,
      ...(this.error ? { error: this.error } : {}),
    };
  }

  async setConfig(input: unknown): Promise<RemoteStatus> {
    if (!this.config) throw new Error("远程配置不可用");
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("无效的远程设置");
    const patch = input as Record<string, unknown>;
    if (Object.keys(patch).some((key) => !["enabled", "relayUrl", "deviceName"].includes(key)) ||
        (patch.enabled !== undefined && typeof patch.enabled !== "boolean") ||
        ["relayUrl", "deviceName"].some((key) => patch[key] !== undefined && typeof patch[key] !== "string")) {
      throw new Error("无效的远程设置");
    }
    const relayUrl = typeof patch.relayUrl === "string" ? patch.relayUrl.trim() : this.config.relayUrl;
    const enabled = typeof patch.enabled === "boolean" ? patch.enabled : this.config.enabled;
    const deviceName = typeof patch.deviceName === "string" ? patch.deviceName.trim() : this.config.deviceName;
    if (deviceName.length > 100) throw new Error("远程设置过长");
    if (relayUrl) relayEndpoint(relayUrl);
    if (enabled && (!relayUrl || !deviceName)) throw new Error("启用前请填写中继地址和设备名");
    const changed = enabled !== this.config.enabled || relayUrl !== this.config.relayUrl || deviceName !== this.config.deviceName;
    if (changed) {
      const next = { ...this.config, enabled, relayUrl, deviceName };
      await this.save(next);
      this.config = next;
      this.disconnect();
      this.status = "disabled";
      this.error = undefined;
      if (enabled) this.open();
      this.publish();
    }
    return this.getConfig();
  }

  /** 切换已配对手机的档位；降级时立即断开手机现有连接，重连后按新档位判定（不保留旧权限）。 */
  async setAccess(input: unknown): Promise<RemoteStatus> {
    if (!this.config) throw new Error("远程配置不可用");
    if (input !== "view" && input !== "operate") throw new Error("无效的设备权限");
    const access: DeviceAccess = input === "operate" ? "operate" : "view";
    if (readAccess(this.config.access) === access) return this.getConfig();
    const next = { ...this.config, access };
    await this.save(next);
    this.config = next;
    // 中继只做转发：桌面通知它断开该设备的手机连接，档位本身只存在桌面。
    const socket = this.socket;
    if (this.ready && socket && socket.readyState === WebSocket.OPEN) {
      this.send(socket, { type: "device.access", access: input });
    }
    this.publish();
    return this.getConfig();
  }

  async revoke(): Promise<RemoteStatus> {
    if (!this.config) throw new Error("远程配置不可用");
    const socket = this.socket;
    if (!this.ready || !socket || socket.readyState !== WebSocket.OPEN) throw new Error("中继未连接；请先保持远程连接在线，或使用开关暂时关闭");
    if (this.pendingPair || this.pendingRotation) throw new Error("配对或撤销请求进行中，请稍后重试");
    // 撤销即回到默认只读：重新配对后不沿用旧档位。
    const next = { ...this.config, enabled: false, access: "view" as DeviceAccess, secret: randomBytes(32).toString("hex") };
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRotation = null;
        reject(new Error("中继撤销超时；连接状态不确定，请检查后重试"));
      }, 15_000);
      this.pendingRotation = { resolve, reject, timer };
      this.send(socket, { type: "device.rotate", secret: next.secret });
    });
    await this.save(next);
    this.config = next;
    this.disconnect();
    this.status = "disabled";
    this.error = undefined;
    this.publish();
    return this.getConfig();
  }

  requestPairCode(): Promise<{ code: string; expiresAt: number }> {
    const socket = this.socket;
    if (!this.ready || !socket || socket.readyState !== WebSocket.OPEN || this.pendingPair || this.pendingRotation) {
      return Promise.reject(new Error("设备尚未连接或配对、撤销请求进行中"));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPair = null;
        reject(new Error("配对请求超时"));
        // 配对应答没有请求 ID，重新连接以免把迟到的应答交给下一次请求。
        socket.close();
      }, 15_000);
      this.pendingPair = { resolve, reject, timer };
      this.send(socket, { type: "pair.request" });
    });
  }

  shutdown(): void {
    this.disconnect();
    this.status = "disabled";
  }

  private async save(next: DeviceConfig): Promise<void> {
    const file = this.deps.file;
    const temp = `${file}.${randomUUID()}.tmp`;
    await mkdir(dirname(file), { recursive: true });
    try {
      await writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 });
      // Windows 的 mode 不控制 ACL，由用户目录权限隔离。
      if (process.platform !== "win32") await chmod(temp, 0o600);
      await rename(temp, file);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private publish(): void {
    this.deps.broadcast("remote:status", this.getConfig());
  }

  private disconnect(): void {
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.ready = false;
    this.watched.clear();
    this.asks.clear();
    if (this.pendingPair) {
      clearTimeout(this.pendingPair.timer);
      this.pendingPair.reject(new Error("设备已断开"));
      this.pendingPair = null;
    }
    if (this.pendingRotation) {
      clearTimeout(this.pendingRotation.timer);
      this.pendingRotation.reject(new Error("设备已断开，撤销状态不确定"));
      this.pendingRotation = null;
    }
    const socket = this.socket;
    this.socket = null;
    socket?.close();
  }

  private open(): void {
    if (!this.config?.enabled || !this.config.relayUrl || this.socket) return;
    let socket: WebSocket;
    try {
      socket = (this.deps.connect ?? ((url: string) => new WebSocket(url)))(relayEndpoint(this.config.relayUrl));
    } catch {
      this.failed();
      return;
    }
    this.socket = socket;
    this.status = "connecting";
    this.publish();
    socket.addEventListener("open", () => {
      if (this.socket !== socket || !this.config?.enabled) return;
      this.send(socket, { type: "hello", deviceId: this.config.deviceId, secret: this.config.secret,
        name: this.config.deviceName });
    });
    socket.addEventListener("message", (event) => {
      if (this.socket !== socket || typeof event.data !== "string" || event.data.length > MAX_RELAY_FRAME) return;
      let value: unknown;
      try { value = JSON.parse(event.data); } catch { return; }
      if (!value || typeof value !== "object" || Array.isArray(value)) return;
      const data = value as Record<string, unknown>;
      if (!this.ready) {
        if (data.type === "ready") {
          this.ready = true;
          this.retryDelay = 1_000;
          this.status = "connected";
          this.error = undefined;
          this.publish();
          // 上线即声明当前档位：中继只把它转发给 App 渲染，判定仍只看桌面配置。
          this.send(socket, { type: "device.access", access: readAccess(this.config?.access) });
        } else if (data.type === "error") {
          this.error = "设备鉴权失败，请检查服务端设置";
          socket.close();
        }
        return;
      }
      if (data.type === "pair.code" && this.pendingPair &&
          typeof data.code === "string" && /^[0-9]{8}$/.test(data.code) &&
          typeof data.expiresAt === "number" && Number.isSafeInteger(data.expiresAt)) {
        const remaining = data.expiresAt - Date.now();
        if (remaining <= 0 || remaining > 2_147_483_647) return;
        const pair = this.pendingPair;
        this.pendingPair = null;
        clearTimeout(pair.timer);
        pair.resolve({ code: data.code, expiresAt: data.expiresAt });
      } else if (data.type === "device.rotated" && this.pendingRotation) {
        const task = this.pendingRotation;
        this.pendingRotation = null;
        clearTimeout(task.timer);
        task.resolve();
      } else if (data.type === "error" && this.pendingRotation) {
        const task = this.pendingRotation;
        this.pendingRotation = null;
        clearTimeout(task.timer);
        task.reject(new Error("中继撤销失败，请稍后重试"));
      } else if (data.type === "error" && this.pendingPair) {
        const pair = this.pendingPair;
        this.pendingPair = null;
        clearTimeout(pair.timer);
        pair.reject(new Error("配对请求过于频繁，请稍后重试"));
      } else if (data.type === "watch" && Array.isArray(data.sessionIds) &&
          data.sessionIds.length <= 100 && data.sessionIds.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128)) {
        this.watched.clear();
        for (const id of data.sessionIds) this.watched.add(id);
      } else if (data.type === "request") {
        // 目录/模型动作要 await 注入的异步查询；响应仍按 request id 单帧回包。
        void this.handleRequest(socket, data);
      }
    });
    socket.addEventListener("error", () => {
      if (this.socket === socket) this.error = "连接服务失败";
    });
    socket.addEventListener("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.ready = false;
      if (this.pendingPair) {
        clearTimeout(this.pendingPair.timer);
        this.pendingPair.reject(new Error("设备已断开"));
        this.pendingPair = null;
      }
      if (this.pendingRotation) {
        clearTimeout(this.pendingRotation.timer);
        this.pendingRotation.reject(new Error("设备已断开，撤销状态不确定"));
        this.pendingRotation = null;
      }
      this.failed();
    });
  }

  private failed(): void {
    this.status = this.error ? "error" : "disconnected";
    this.publish();
    if (!this.config?.enabled || this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      this.open();
    }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, 30_000);
  }

  private send(socket: WebSocket, payload: object): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
  }

  /** 目录按 TTL 缓存；缓存只存已归一化的白名单字段 */
  private async catalog(): Promise<RemoteCatalog> {
    const cached = this.catalogCache;
    if (cached && Date.now() - cached.at < CATALOG_TTL) return cached.data;
    const data = normalizeCatalog(await this.deps.listCatalog());
    this.catalogCache = { at: Date.now(), data };
    return data;
  }

  /** owner 只取桌面当前飞书身份：手机传来的任何身份字段都不读，读失败按未登录处理 */
  private async workOwner(): Promise<string | null> {
    try {
      return await this.deps.readWorkOwner();
    } catch {
      return null;
    }
  }

  private async handleRequest(socket: WebSocket, data: Record<string, unknown>): Promise<void> {
    const { id, action, sessionId, text, workspaceId, cursor, askId, answer } = data;
    // 游标形态按动作各自约定：飞书任务用 base64url 键集游标，其余仍是数字偏移
    const cursorOk = typeof cursor === "string" && (
      action === "sessions.get"
        ? /^(0|[1-9][0-9]{0,8})(?::(0|[1-9][0-9]{0,8}))?$/.test(cursor)
        : action === "work.items.list"
          ? /^[A-Za-z0-9_-]{1,512}$/.test(cursor)
          : /^(0|[1-9][0-9]{0,8})$/.test(cursor));
    if (cursor !== undefined && !cursorOk) return;
    if (typeof id !== "string" || !id || id.length > 128) return;
    const response = (result: unknown) => ({ type: "response", id, ok: true, data: result });
    const fits = (result: unknown) => Buffer.byteLength(JSON.stringify(response(result))) <= RESPONSE_BUDGET;
    const respond = (ok: boolean, result?: unknown, error?: string) => {
      if (ok && !fits(result)) return this.send(socket, { type: "response", id, ok: false, error: "response too large" });
      this.send(socket, ok ? response(result) : { type: "response", id, ok: false, error });
    };
    // 授权只在桌面判定：表外动作一律拒绝，只读设备的写动作在产生任何副作用之前拦下。
    if (typeof action !== "string" || !Object.hasOwn(REMOTE_ACTION_TIERS, action)) {
      return respond(false, undefined, "unsupported action");
    }
    if (REMOTE_ACTION_TIERS[action] === "operate" && readAccess(this.config?.access) !== "operate") {
      return respond(false, undefined, "read-only");
    }
    if (action === "catalog.list") {
      if (sessionId !== undefined || text !== undefined || workspaceId !== undefined ||
          cursor !== undefined || askId !== undefined || answer !== undefined) {
        return respond(false, undefined, "invalid request");
      }
      try {
        return respond(true, await this.catalog());
      } catch {
        return respond(false, undefined, "catalog unavailable");
      }
    }
    if (action === "ask.list") {
      if (sessionId !== undefined || text !== undefined || workspaceId !== undefined ||
          cursor !== undefined || askId !== undefined || answer !== undefined) {
        return respond(false, undefined, "invalid request");
      }
      return respond(true, { asks: [...this.asks.values()] });
    }
    if (action === "session.model") {
      const { providerId, modelId } = data;
      if (typeof sessionId !== "string" || !sessionId || sessionId.length > 128 ||
          typeof providerId !== "string" || !providerId || providerId.length > 128 ||
          typeof modelId !== "string" || !modelId || modelId.length > 200 ||
          text !== undefined || workspaceId !== undefined || cursor !== undefined ||
          askId !== undefined || answer !== undefined) {
        return respond(false, undefined, "invalid request");
      }
      try {
        if (!this.deps.getSession(sessionId)) return respond(false, undefined, "session unavailable");
        // 只接受目录里真实启用的模型，避免手机把任意 provider/model 写进会话。
        const catalog = await this.catalog();
        if (!catalog.models.some((item) => item.providerId === providerId && item.modelId === modelId)) {
          return respond(false, undefined, "model unavailable");
        }
        this.deps.setSessionModel(sessionId, providerId, modelId);
        return respond(true);
      } catch {
        return respond(false, undefined, "model unavailable");
      }
    }
    if (action === "sessions.list") {
      if (sessionId !== undefined || text !== undefined || workspaceId !== undefined) return respond(false, undefined, "invalid request");
      try {
        const available = this.deps.listGroups();
        const workspaces = available.map((group) => ({ id: group.id, name: group.name.slice(0, 100), kind: group.kind }));
        const source = available.flatMap((group) => group.sessions.map((session) => ({ group, session })));
        const start = cursor === undefined ? 0 : Number(cursor);
        if (start > source.length) return respond(false, undefined, "invalid cursor");
        const groups: Array<{ id: string; name: string; sessions: ReturnType<typeof safeSession>[] }> = [];
        let next = start;
        while (next < source.length && next - start < 100) {
          const item = source[next]!;
          let entry = groups.at(-1);
          if (!entry || entry.id !== item.group.id) {
            entry = { id: item.group.id, name: item.group.name.slice(0, 200), sessions: [] };
            groups.push(entry);
          }
          entry.sessions.push(safeSession(item.session));
          if (!fits({ groups, workspaces, nextCursor: String(next + 1) })) {
            entry.sessions.pop();
            if (!entry.sessions.length) groups.pop();
            break;
          }
          next++;
        }
        respond(true, { groups, workspaces, nextCursor: next < source.length ? String(next) : null });
      } catch { respond(false, undefined, "sessions unavailable"); }
      return;
    }
    if (action === "sessions.create") {
      if (typeof workspaceId !== "string" || !workspaceId || workspaceId.length > 128 ||
          sessionId !== undefined || text !== undefined || cursor !== undefined) return respond(false, undefined, "invalid request");
      try {
        if (!this.deps.listGroups().some((group) => group.id === workspaceId)) return respond(false, undefined, "workspace unavailable");
        return respond(true, { session: safeSession(this.deps.createSession(workspaceId)) });
      } catch { return respond(false, undefined, "workspace unavailable"); }
    }
    if (action === "sessions.archive") {
      // 只允许归档本设备可见（当前账号、非侧边会话）的会话；不可见与不存在同一回执，不透露其他会话。
      if (typeof sessionId !== "string" || !sessionId || sessionId.length > 128 ||
          text !== undefined || workspaceId !== undefined || cursor !== undefined ||
          askId !== undefined || answer !== undefined || data.taskId !== undefined) {
        return respond(false, undefined, "invalid session");
      }
      const visible = this.deps.listGroups().some((group) => group.sessions.some((item) => item.id === sessionId));
      if (!visible) return respond(false, undefined, "session unavailable");
      try {
        await this.deps.archiveSession(sessionId);
        return respond(true, { sessionId, archived: true });
      } catch { return respond(false, undefined, "session unavailable"); }
    }
    if (action === "tasks.list" || action === "tasks.get" || action === "tasks.start" || action === "tasks.accept") {
      const taskId = data.taskId;
      if (taskId !== undefined && (typeof taskId !== "string" || !taskId || taskId.length > 128)) {
        return respond(false, undefined, "invalid task");
      }
      if (sessionId !== undefined || text !== undefined || workspaceId !== undefined || cursor !== undefined ||
          askId !== undefined || answer !== undefined) return respond(false, undefined, "invalid request");
      if (action === "tasks.list") {
        if (taskId !== undefined) return respond(false, undefined, "invalid request");
        try {
          const { tasks } = this.deps.listTasks();
          return respond(true, { tasks: tasks.slice(0, TASK_LIST_LIMIT).map(safeTaskSummary) });
        } catch { return respond(false, undefined, "tasks unavailable"); }
      }
      if (typeof taskId !== "string") return respond(false, undefined, "invalid task");
      if (action === "tasks.get") {
        try {
          const detail = this.deps.getTaskDetail(taskId);
          if (!detail) return respond(false, undefined, "task unavailable");
          return respond(true, { task: safeTaskDetail(detail.task), planState: this.deps.getTaskPlanState(taskId) });
        } catch { return respond(false, undefined, "task unavailable"); }
      }
      if (action === "tasks.start") {
        // 依赖未完成、计划未批准、归档中与并发上限全由 task runtime 判定；这里原样回传原因，不解锁任何门禁。
        try {
          const result = this.deps.runTaskNow(taskId);
          if (!result.ok) return respond(false, undefined, (result.error ?? "task cannot start").slice(0, 200));
          return respond(true, { taskId });
        } catch { return respond(false, undefined, "task unavailable"); }
      }
      // tasks.accept：验收同样受计划门禁约束，被拒时按计划状态给出可读原因，不自行放行。
      try {
        if (this.deps.acceptTask(taskId)) return respond(true, { taskId });
        if (!this.deps.getTaskDetail(taskId)) return respond(false, undefined, "task unavailable");
        const blocked = this.deps.getTaskPlanState(taskId)?.blockedReason;
        return respond(false, undefined, blocked ?? "task not awaiting accept");
      } catch { return respond(false, undefined, "task unavailable"); }
    }
    if (action === "work.items.list" || action === "work.items.get") {
      // owner 只由桌面登录态决定：手机传来的任何身份字段都不读，未登录就明确报错而不是给空列表。
      if (sessionId !== undefined || text !== undefined || workspaceId !== undefined ||
          askId !== undefined || answer !== undefined) return respond(false, undefined, "invalid request");
      const owner = await this.workOwner();
      if (!owner) return respond(false, undefined, "lark_not_logged_in");
      if (action === "work.items.list") {
        if (data.itemId !== undefined) return respond(false, undefined, "invalid request");
        const limit = data.limit;
        if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 50)) {
          return respond(false, undefined, "invalid request");
        }
        // 状态分组只认 shared 枚举（含 unhandled / todo），未知值按非法请求拒绝，不静默当「全部」。
        const status = data.status;
        if (status !== undefined && !isWorkItemStatusGroup(status)) {
          return respond(false, undefined, "invalid request");
        }
        try {
          const page = this.deps.listWorkItemPage(owner, {
            ...(cursor !== undefined ? { cursor: cursor as string } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(status !== undefined ? { status: status as WorkItemStatusGroup } : {}),
          });
          if (!page.ok) return respond(false, undefined, "invalid cursor");
          return respond(true, {
            accountScope: workAccountScope(owner),
            items: page.items.map(safeWorkSummary),
            nextCursor: page.nextCursor,
            auto: this.deps.workAutoAdvance(owner),
          });
        } catch {
          return respond(false, undefined, "work items unavailable");
        }
      }
      const itemId = data.itemId;
      if (typeof itemId !== "string" || !itemId || itemId.length > 128) {
        return respond(false, undefined, "invalid request");
      }
      if (data.limit !== undefined || data.status !== undefined) {
        return respond(false, undefined, "invalid request");
      }
      try {
        const item = this.deps.getWorkItem(owner, itemId);
        // 他人任务与不存在任务同一回执，不泄露存在性。
        if (!item) return respond(false, undefined, "work_item_unavailable");
        return respond(true, safeWorkDetail(item, this.deps));
      } catch {
        return respond(false, undefined, "work_item_unavailable");
      }
    }
    if (action === "work.items.complete" || action === "work.items.set-kind" || action === "work.items.delete") {
      // 写动作只改桌面本地收集项与状态机，不触达飞书原消息；owner 仍只取桌面登录身份。
      if (sessionId !== undefined || text !== undefined || workspaceId !== undefined ||
          askId !== undefined || answer !== undefined || cursor !== undefined ||
          data.limit !== undefined) return respond(false, undefined, "invalid request");
      const itemId = data.itemId;
      if (typeof itemId !== "string" || !itemId || itemId.length > 128) {
        return respond(false, undefined, "invalid request");
      }
      const owner = await this.workOwner();
      if (!owner) return respond(false, undefined, "lark_not_logged_in");
      if (action === "work.items.set-kind") {
        const kind: unknown = data.kind;
        // 只认枚举：历史数据是 null，纠正时必须显式给 code/daily，不接受「清空分类」。
        if (!isWorkItemKind(kind)) return respond(false, undefined, "invalid request");
        try {
          return this.deps.setWorkItemKind(owner, itemId, kind)
            ? respond(true, { ok: true })
            : respond(false, undefined, "work_item_unavailable");
        } catch { return respond(false, undefined, "work_item_unavailable"); }
      }
      if (data.kind !== undefined) return respond(false, undefined, "invalid request");
      if (action === "work.items.delete") {
        // 幂等：重复删除仍回 ok；他人任务与不存在的 id 同一回执，不泄露存在性。
        try {
          return this.deps.deleteWorkItem(owner, itemId)
            ? respond(true, { ok: true })
            : respond(false, undefined, "work_item_unavailable");
        } catch { return respond(false, undefined, "work_item_unavailable"); }
      }
      // 完成只走白名单状态机（pending_confirm → done 允许），不改负责人字段。
      try {
        return this.deps.completeWorkItem(owner, itemId)
          ? respond(true, { ok: true, status: "done" })
          : respond(false, undefined, "work_item_unavailable");
      } catch { return respond(false, undefined, "work_item_unavailable"); }
    }
    if (action === "work.memory.list" || action === "work.memory.save" || action === "work.memory.remove") {
      // 记忆只在本机、按当前飞书身份隔离；目录只能回传 token，绝对路径在这里就被拒绝。
      if (sessionId !== undefined || text !== undefined || workspaceId !== undefined ||
          askId !== undefined || answer !== undefined || cursor !== undefined ||
          data.itemId !== undefined || data.limit !== undefined || data.kind !== undefined) {
        return respond(false, undefined, "invalid request");
      }
      const owner = await this.workOwner();
      if (!owner) return respond(false, undefined, "lark_not_logged_in");
      // 记忆 id 用 memoryId：帧的 id 是请求 id，不能兼作业务 id
      const memoryId = data.memoryId;
      if (memoryId !== undefined && (typeof memoryId !== "string" || !memoryId || memoryId.length > 128)) {
        return respond(false, undefined, "invalid request");
      }
      if (action === "work.memory.list") {
        if (memoryId !== undefined || data.projectName !== undefined || data.aliases !== undefined ||
            data.currentVersion !== undefined || data.enabled !== undefined || data.dirToken !== undefined) {
          return respond(false, undefined, "invalid request");
        }
        try {
          return respond(true, this.deps.listWorkMemory(owner));
        } catch { return respond(false, undefined, "work memory unavailable"); }
      }
      if (action === "work.memory.remove") {
        // remove 只认 memoryId：顺带带上保存字段一律按非法请求拒绝
        if (typeof memoryId !== "string" || data.projectName !== undefined || data.aliases !== undefined ||
            data.currentVersion !== undefined || data.enabled !== undefined || data.dirToken !== undefined) {
          return respond(false, undefined, "invalid request");
        }
        try {
          return respond(true, { ok: this.deps.removeWorkMemory(owner, memoryId) });
        } catch { return respond(false, undefined, "work memory unavailable"); }
      }
      // save：目录只收 16 位十六进制 token；绝对路径 / 盘符 / `~` 都在这里按非法请求拒绝。
      const projectName = typeof data.projectName === "string" ? data.projectName.trim() : "";
      const dirToken = data.dirToken;
      const enabled = data.enabled;
      const version = data.currentVersion;
      const aliases = data.aliases;
      if (!projectName || projectName.length > MEMORY_NAME_MAX ||
          typeof dirToken !== "string" || !WORK_DIR_TOKEN_PATTERN.test(dirToken) ||
          (enabled !== undefined && typeof enabled !== "boolean") ||
          (version !== undefined && version !== null &&
            (typeof version !== "string" || version.length > MEMORY_VERSION_MAX)) ||
          (aliases !== undefined && (!Array.isArray(aliases) || aliases.length > MEMORY_ALIASES_MAX ||
            !aliases.every((alias) => typeof alias === "string" && alias.length <= MEMORY_ALIAS_MAX)))) {
        return respond(false, undefined, "invalid request");
      }
      try {
        // 业务结果看 data.ok（token 失效/越界 → dir_not_allowed），帧本身仍是成功回执。
        return respond(true, this.deps.saveWorkMemory(owner, {
          ...(typeof memoryId === "string" ? { id: memoryId } : {}),
          projectName,
          ...(Array.isArray(aliases) ? { aliases: aliases as string[] } : {}),
          currentVersion: typeof version === "string" ? version.trim() || null : null,
          ...(typeof enabled === "boolean" ? { enabled } : {}),
          dirToken,
        }));
      } catch { return respond(false, undefined, "work memory unavailable"); }
    }
    if (action === "ask.answer") {
      // 只接受已下发的待答问询，且答案与桌面待答集合一一对应；重复提交会落到「已过期」分支。
      if (typeof sessionId !== "string" || !sessionId || sessionId.length > 128 ||
          typeof askId !== "string" || !askId || askId.length > 128 ||
          typeof answer !== "string" || !answer.trim() || answer.length > 2_000 ||
          text !== undefined || workspaceId !== undefined || cursor !== undefined) {
        return respond(false, undefined, "invalid request");
      }
      if (this.asks.get(askId)?.sessionId !== sessionId) return respond(false, undefined, "ask expired");
      let resolved = false;
      try { resolved = await this.deps.resolveAsk(sessionId, askId, answer); } catch { resolved = false; }
      if (!resolved) {
        this.asks.delete(askId);
        this.send(socket, { type: "ask.resolved", sessionId, askId, reason: "expired" });
        return respond(false, undefined, "ask expired");
      }
      return respond(true);
    }
    if (action !== "sessions.get" && action !== "message.send") return respond(false, undefined, "unsupported action");
    if (typeof sessionId !== "string" || !sessionId || sessionId.length > 128) return respond(false, undefined, "invalid session");
    if (action === "sessions.get" && text !== undefined) return respond(false, undefined, "invalid request");
    if (action === "message.send" && (typeof text !== "string" || !text.trim() || text.length > 8_000)) {
      return respond(false, undefined, "invalid message");
    }
    try {
      const record = this.deps.getSession(sessionId);
      if (!record || (action === "message.send" && record.session.archived)) return respond(false, undefined, "session unavailable");
      if (action === "sessions.get") {
        const messages = record.messages.filter((message) => message.role === "user" || message.role === "assistant");
        const [rawIndex, rawOffset] = typeof cursor === "string" ? cursor.split(":") : [];
        const end = rawIndex === undefined ? messages.length : Number(rawIndex);
        if (end > messages.length || (rawOffset !== undefined && (end === 0 || Number(rawOffset) === 0 ||
            Number(rawOffset) > messages[end - 1]!.content.length ||
            /[\uDC00-\uDFFF]/.test(messages[end - 1]!.content[Number(rawOffset)] ?? "")))) {
          return respond(false, undefined, "invalid cursor");
        }
        // 老客户端只读 content：新增的 usage / parts 都是附加字段，不认识就忽略。
        const snapshot: {
          session: ReturnType<typeof safeSession>;
          usage: RemoteUsage | null;
          messages: Array<{
            id: string; role: string; content: string; createdAt: number; offset: number; totalLength: number;
            parts?: RemoteToolPart[];
          }>;
          nextCursor: string | null;
        } = {
          session: safeSession(record.session),
          usage: await sessionUsage(this.deps, record.session, messages),
          messages: [],
          nextCursor: null,
        };
        let index = end;
        let offset = rawOffset === undefined ? (index ? messages[index - 1]!.content.length : 0) : Number(rawOffset);
        while (index > 0 && end - index < 100) {
          const message = messages[index - 1]!;
          const parts = safeToolParts(message.parts);
          const safe = { id: message.id, role: message.role, content: "", createdAt: message.createdAt,
            offset: 0, totalLength: message.content.length, ...(parts ? { parts } : {}) };
          const candidate = (start: number) => {
            safe.offset = start;
            safe.content = message.content.slice(start, offset);
            snapshot.nextCursor = start ? `${index}:${start}` : index > 1 ? String(index - 1) : null;
            return fits(snapshot);
          };
          snapshot.messages.unshift(safe);
          let low = 0;
          let high = offset;
          while (low < high) {
            const middle = Math.floor((low + high) / 2);
            if (candidate(middle)) high = middle;
            else low = middle + 1;
          }
          let start = low;
          if (start > 0 && /[\uDC00-\uDFFF]/.test(message.content[start]!)) start++;
          if (!candidate(start) || (start === offset && offset > 0)) {
            snapshot.messages.shift();
            break;
          }
          if (start > 0) { offset = start; break; }
          index--;
          offset = index ? messages[index - 1]!.content.length : 0;
        }
        snapshot.nextCursor = index > 0 ? `${index}:${offset}` : null;
        if (snapshot.messages.length === 0 && index > 0) return respond(false, undefined, "response too large");
        return respond(true, snapshot);
      }
      if (this.sending.has(sessionId) || this.deps.isBusy(sessionId)) return respond(false, undefined, "session busy");
      this.sending.add(sessionId);
      const result = this.deps.continueChat(sessionId, text as string,
        (event) => this.forwardEvent(socket, sessionId, event),
        () => this.sending.delete(sessionId));
      if (!result.ok) this.sending.delete(sessionId);
      respond(result.ok, result.ok ? { sessionId } : undefined, result.ok ? undefined : result.reason === "busy" ? "session busy" : "session unavailable");
    } catch {
      this.sending.delete(sessionId);
      respond(false, undefined, "request failed");
    }
  }

  forwardAgentEvent(event: AgentStreamEvent): void {
    if (this.socket) this.forwardEvent(this.socket, event.sessionId, event);
  }

  private forwardEvent(socket: WebSocket, sessionId: string, event: AgentStreamEvent): void {
    if (socket !== this.socket || !this.ready || event.sessionId !== sessionId) return;
    // 问询要跨会话送达手机（通知栏要用），其余事件仍只推给正在看该会话的 App。
    const pendingAsk = event.type === "done" && [...this.asks.values()].some((item) => item.sessionId === sessionId);
    if (!this.watched.has(sessionId) && event.type !== "ask_user" && event.type !== "ask_resolved" && !pendingAsk) return;
    // 明确白名单：不发送工具输入/输出、终端原文、审批请求、推理、错误详情。
    if (event.type === "delta") {
      for (let offset = 0; offset < event.text.length;) {
        let end = Math.min(offset + 2_048, event.text.length);
        if (end < event.text.length && /[\uD800-\uDBFF]/.test(event.text[end - 1]!)) end--;
        this.send(socket, { type: "event", sessionId, event: { type: "delta", text: event.text.slice(offset, end) } });
        offset = end;
      }
    } else if (event.type === "status") {
      this.send(socket, { type: "event", sessionId, event: { type: "status", sessionId, status: event.status } });
    } else if (event.type === "ask_user") {
      this.forwardAsk(socket, sessionId, event.question);
    } else if (event.type === "ask_resolved") {
      if (this.asks.delete(event.askId)) {
        this.send(socket, { type: "ask.resolved", sessionId, askId: event.askId, reason: "answered" });
      }
    } else if (event.type === "done") {
      // 运行结束仍在待答的问询不会再有人回答（取消/结束），先让手机收起卡片再发 done。
      for (const [askId, item] of [...this.asks]) {
        if (item.sessionId !== sessionId) continue;
        this.asks.delete(askId);
        this.send(socket, { type: "ask.resolved", sessionId, askId, reason: "cancelled" });
      }
      this.send(socket, { type: "event", sessionId, event: { type: "done", sessionId, reason: event.reason } });
    }
  }

  private forwardAsk(socket: WebSocket, sessionId: string, question: AskUserQuestionEvent): void {
    if (typeof question.askId !== "string" || !question.askId || question.askId.length > 128 ||
        typeof question.question !== "string") return;
    const options = question.options
      .map((option) => typeof option === "string" ? option : option.label)
      .map((label) => label.trim())
      .filter((label) => label.length > 0)
      .slice(0, 8)
      .map((label) => label.slice(0, 200));
    const ask: PendingAsk = {
      askId: question.askId,
      question: question.question.slice(0, 2_000),
      options,
      allowFreeText: question.allowFreeText !== false,
      ...(question.multiSelect === true ? { multiple: true } : {}),
      createdAt: Date.now(),
    };
    this.asks.set(question.askId, { sessionId, ask });
    this.send(socket, { type: "ask", sessionId, ask });
  }
}
