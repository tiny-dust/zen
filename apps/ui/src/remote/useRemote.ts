import type {
  RemoteWorkAutoAdvance,
  RemoteWorkFeed,
  RemoteWorkItemSession,
  RemoteWorkItemSource,
  RemoteWorkItemSummary,
  RemoteWorkMemoryDirectory,
  RemoteWorkMemoryEntry,
  RemoteWorkMemoryList,
  RemoteWorkSessionState,
  WorkItemConfirmReason,
  WorkItemKind,
  WorkItemStatus,
} from "@vela/shared";
import { WORK_ITEM_STATUSES, isWorkItemConfirmReason, isWorkItemKind } from "@vela/shared";
import { computed, onMounted, onUnmounted, shallowRef } from "vue";

import { remoteCopy } from "./copy";

type Pairing = { origin: string; deviceId: string; deviceName: string; token: string };
type PairingStore = {
  load: () => Promise<Pairing | null>;
  save: (pairing: Pairing) => Promise<void>;
  remove: () => Promise<void>;
};

/** 手机档位：view 只读，operate 允许写操作；null 表示尚未拿到桌面声明（按只读处理）。 */
export type RemoteAccess = "view" | "operate";

export function relayOrigin(value: string) {
  const input = value.trim();
  const invalid = () => new Error("请输入 HTTPS 中继地址，不含路径或账号信息。");
  let url: URL;
  try { url = new URL(input.includes("://") ? input : `https://${input}`); } catch { throw invalid(); }
  if (url.protocol === "wss:") url.protocol = "https:";
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw invalid();
  }
  return url.origin;
}

export function readPairing(value: unknown): Pairing | null {
  if (!value || typeof value !== "object") return null;
  const { origin, deviceId, deviceName, token } = value as Partial<Pairing>;
  if (typeof origin !== "string" || typeof deviceId !== "string" || !deviceId || typeof deviceName !== "string" ||
    typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return null;
  try { return { origin: relayOrigin(origin), deviceId, deviceName, token }; } catch { return null; }
}
/** 中继下发的分组：kind 来自桌面（common | workspace），缺失时按 id 判断公共区。 */
type Workspace = { id: string; name: string; kind?: "common" | "workspace" };
type Session = { id: string; title: string; state: string; updatedAt?: string; workspaceId?: string | null };
/**
 * 中继下发的工具段：只有状态与展示摘要。
 * 工具入参/输出与推理正文在桌面和中继都已过滤，手机端也只按这些字段渲染。
 */
export type RemoteToolPart = {
  type: "tool";
  toolCallId: string;
  toolName: string;
  state: string;
  message?: string;
  percent?: number;
  summary?: string;
  error?: string;
  delegate?: { name: string; task: string; status: string; expert: string };
};
/** 上下文用量：真实上报的输入 token + 真实模型窗口；任一缺失即整块不渲染（不估算） */
export type RemoteUsage = { inputTokens: number; contextWindow: number };
type Message = {
  id: string; role: string; content: string; createdAt?: string; offset?: number; totalLength?: number;
  parts?: RemoteToolPart[];
};
type SessionDetail = {
  session: Session; messages: Message[]; usage?: RemoteUsage | null; nextCursor?: string | null;
};
type BrowserEvent = { type?: string; status?: string; delta?: string; text?: string };
export type ModelOption = { providerId: string; modelId: string; label: string; providerName: string };
export type SkillOption = { name: string; description: string };
export type ToolOption = { server: string; name: string; description: string };
export type RemoteAsk = {
  askId: string;
  sessionId: string;
  question: string;
  options: string[];
  allowFreeText: boolean;
  multiple: boolean;
};

/** 任务列表项：中继只回标题/状态/更新时间，不含授权与 worktree 细节。 */
export type RemoteTaskSummary = { id: string; title: string; status: string; updatedAt?: number };
export type RemotePlanStatus = "not_required" | "none" | "generating" | "pending" | "approved" | "stale";
export type RemotePlanGateReason = "plan_missing" | "plan_stale" | "plan_not_approved";
/** 计划状态由桌面判定，手机只读它决定文案，不从任务字段自行推断。 */
export type RemotePlanState = { needPlan: boolean; status: RemotePlanStatus; blockedReason?: RemotePlanGateReason };
export type RemoteTaskDetail = {
  task: {
    id: string;
    title: string;
    goal: string;
    status: string;
    acceptance: string;
    dependsOn: string[];
    archived: boolean;
    createdAt?: number;
    updatedAt?: number;
    lastError?: string;
  };
  planState: RemotePlanState | null;
};

function readTaskSummary(value: unknown): RemoteTaskSummary | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || !raw.id) return null;
  return {
    id: raw.id,
    title: typeof raw.title === "string" ? raw.title : "",
    status: typeof raw.status === "string" ? raw.status : "idle",
    ...(typeof raw.updatedAt === "number" ? { updatedAt: raw.updatedAt } : {}),
  };
}

function readPlanState(value: unknown): RemotePlanState | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const status = raw.status;
  if (status !== "not_required" && status !== "none" && status !== "generating" &&
    status !== "pending" && status !== "approved" && status !== "stale") return null;
  const reason = raw.blockedReason;
  const blockedReason = reason === "plan_missing" || reason === "plan_stale" || reason === "plan_not_approved"
    ? reason
    : undefined;
  return { needPlan: raw.needPlan === true, status, ...(blockedReason ? { blockedReason } : {}) };
}

function readTaskDetail(value: unknown): RemoteTaskDetail | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!raw.task || typeof raw.task !== "object") return null;
  const task = raw.task as Record<string, unknown>;
  if (typeof task.id !== "string" || !task.id) return null;
  return {
    task: {
      id: task.id,
      title: typeof task.title === "string" ? task.title : "",
      goal: typeof task.goal === "string" ? task.goal : "",
      status: typeof task.status === "string" ? task.status : "idle",
      acceptance: typeof task.acceptance === "string" ? task.acceptance : "",
      dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn.filter((id): id is string => typeof id === "string") : [],
      archived: task.archived === true,
      ...(typeof task.createdAt === "number" ? { createdAt: task.createdAt } : {}),
      ...(typeof task.updatedAt === "number" ? { updatedAt: task.updatedAt } : {}),
      ...(typeof task.lastError === "string" && task.lastError ? { lastError: task.lastError } : {}),
    },
    planState: readPlanState(raw.planState),
  };
}

/* ---------------- 飞书收集 ----------------
 * 类型由 @vela/shared 定义，这里只做字段校验，避免中继/桌面版本不一致时把脏数据渲染出来。
 * kind / confirmReason 是后加字段：旧桌面不下发时按 null（待分类 / 无原因）渲染，不按标题猜。
 */
const WORK_SESSION_STATES: RemoteWorkSessionState[] = [
  "created", "running", "waiting_approval", "waiting_user", "ended", "failed", "unknown",
];

/** 列表项：在 shared 摘要上补分类与待确认原因，供手机区分代码/日常与展示原因。 */
export type RemoteWorkItem = RemoteWorkItemSummary & {
  kind: WorkItemKind | null;
  confirmReason: WorkItemConfirmReason | null;
};

export type RemoteWorkItemDetailView = {
  item: RemoteWorkItem & {
    goal: string;
    /** 已归一为原因码；未知原因一律 run_failed */
    blockedReason: string | null;
    sources: RemoteWorkItemSource[];
  };
  session: RemoteWorkItemSession | null;
};

/** 列表 Tab：服务端按 status 分组筛选，手机不做本地假过滤。 */
export type RemoteWorkFilter = "all" | "advancing" | "pending_confirm" | "done";

/** 记忆保存入参：目录只回传桌面下发的 token，绝不传绝对路径。 */
export type RemoteWorkMemoryInput = {
  id?: string;
  projectName: string;
  aliases?: string[];
  currentVersion?: string | null;
  enabled?: boolean;
  dirToken: string;
};

/** 与桌面一致的目录 token 形态；不合规一律当未选目录。 */
const WORK_DIR_TOKEN = /^[0-9a-f]{16}$/;

function textOrNull(value: unknown) {
  return typeof value === "string" && value ? value : null;
}

function numberOrNull(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 上游（飞书项目工单）状态名：只收字符串，去空白后截断 40 字符（与中继下发口径一致）。
 * 非字符串、空串一律 null（= 未核对，不渲染徽标）。
 */
function upstreamStatusOrNull(value: unknown) {
  if (typeof value !== "string") return null;
  return value.trim().slice(0, 40) || null;
}

/** 上游活跃标记：只收布尔；字符串 "false"、0/1 一律 null（= 未核对，不算离开允许状态） */
function upstreamActiveOrNull(value: unknown) {
  return typeof value === "boolean" ? value : null;
}

/**
 * 停推原因码：旧中继可能仍下发 `upstream_inactive:<状态名>`，状态名已单独在 upstreamStatus，
 * 这里统一归一成 `upstream_inactive`，避免手机把机器码原文显示给用户。
 */
function workBlockedReasonOrNull(value: unknown) {
  if (typeof value !== "string" || !value) return null;
  if (value === "upstream_inactive" || value.startsWith("upstream_inactive:")) return "upstream_inactive";
  return value;
}

function readWorkSummary(value: unknown): RemoteWorkItem | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || !raw.id) return null;
  if (typeof raw.status !== "string" || !WORK_ITEM_STATUSES.includes(raw.status as WorkItemStatus)) return null;
  const updatedAt = numberOrNull(raw.updatedAt);
  if (updatedAt === null) return null;
  return {
    id: raw.id,
    title: typeof raw.title === "string" ? raw.title : "",
    status: raw.status as WorkItemStatus,
    ownerName: textOrNull(raw.ownerName),
    dueAt: numberOrNull(raw.dueAt),
    projectHint: textOrNull(raw.projectHint),
    updatedAt,
    hasSession: raw.hasSession === true,
    kind: isWorkItemKind(raw.kind) ? raw.kind : null,
    confirmReason: isWorkItemConfirmReason(raw.confirmReason) ? raw.confirmReason : null,
    upstreamStatus: upstreamStatusOrNull(raw.upstreamStatus),
    upstreamActive: upstreamActiveOrNull(raw.upstreamActive),
  };
}

function readWorkAuto(value: unknown): RemoteWorkAutoAdvance | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.autoAdvance !== "boolean" || typeof raw.hasWorkspace !== "boolean" ||
    typeof raw.collecting !== "boolean") return null;
  const last = raw.lastRun && typeof raw.lastRun === "object" ? raw.lastRun as Record<string, unknown> : null;
  const at = last ? numberOrNull(last.at) : null;
  return {
    autoAdvance: raw.autoAdvance,
    hasWorkspace: raw.hasWorkspace,
    collecting: raw.collecting,
    lastRun: last && at !== null
      ? { at, ok: last.ok === true, itemsNew: numberOrNull(last.itemsNew) ?? 0, error: textOrNull(last.error) }
      : null,
    dayPolicyNote: textOrNull(raw.dayPolicyNote),
  };
}

function readWorkSource(value: unknown): RemoteWorkItemSource | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.kind !== "chat" && raw.kind !== "minutes") return null;
  if (typeof raw.name !== "string" || !raw.name || typeof raw.excerpt !== "string") return null;
  return {
    kind: raw.kind,
    name: raw.name,
    authorName: textOrNull(raw.authorName),
    sentAt: numberOrNull(raw.sentAt),
    excerpt: raw.excerpt,
  };
}

function readWorkSession(value: unknown): RemoteWorkItemSession | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.sessionId !== "string" || !raw.sessionId) return null;
  if (typeof raw.state !== "string" || !WORK_SESSION_STATES.includes(raw.state as RemoteWorkSessionState)) return null;
  return {
    sessionId: raw.sessionId,
    state: raw.state as RemoteWorkSessionState,
    title: textOrNull(raw.title),
    lastActivityAt: numberOrNull(raw.lastActivityAt),
    note: textOrNull(raw.note),
  };
}

function readWorkFeed(value: unknown): Omit<RemoteWorkFeed, "items"> & { items: RemoteWorkItem[] } | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const auto = readWorkAuto(raw.auto);
  if (typeof raw.accountScope !== "string" || !raw.accountScope || !auto) return null;
  const items = Array.isArray(raw.items)
    ? raw.items.map(readWorkSummary).filter((item): item is RemoteWorkItem => item !== null)
    : [];
  return { accountScope: raw.accountScope, items, nextCursor: textOrNull(raw.nextCursor), auto };
}

function readWorkDetail(value: unknown): RemoteWorkItemDetailView | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const summary = readWorkSummary(raw.item);
  if (!summary) return null;
  const item = raw.item as Record<string, unknown>;
  const sources = Array.isArray(item.sources)
    ? item.sources.map(readWorkSource).filter((source): source is RemoteWorkItemSource => source !== null)
    : [];
  return {
    item: {
      ...summary,
      goal: typeof item.goal === "string" ? item.goal : "",
      blockedReason: workBlockedReasonOrNull(item.blockedReason),
      sources,
    },
    session: readWorkSession(raw.session),
  };
}

function readWorkDir(value: unknown): RemoteWorkMemoryDirectory | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.token !== "string" || !WORK_DIR_TOKEN.test(raw.token)) return null;
  if (typeof raw.label !== "string") return null;
  const children = Array.isArray(raw.children)
    ? raw.children.map(readWorkDir).filter((child): child is RemoteWorkMemoryDirectory => child !== null)
    : [];
  return { token: raw.token, label: raw.label, ...(children.length ? { children } : {}) };
}

function readWorkMemoryEntry(value: unknown): RemoteWorkMemoryEntry | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw.id !== "string" || !raw.id || typeof raw.projectName !== "string") return null;
  // 目录只在同时有合法 token 与 label 时才可展示/回传；否则留给用户另选。
  const dirToken = typeof raw.dirToken === "string" && WORK_DIR_TOKEN.test(raw.dirToken) ? raw.dirToken : null;
  return {
    id: raw.id,
    projectName: raw.projectName,
    aliases: Array.isArray(raw.aliases) ? raw.aliases.filter((item): item is string => typeof item === "string") : [],
    currentVersion: textOrNull(raw.currentVersion),
    enabled: raw.enabled === true,
    dirToken,
    dirLabel: dirToken ? textOrNull(raw.dirLabel) : null,
  };
}

function readWorkMemory(value: unknown): RemoteWorkMemoryList | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.entries) || !Array.isArray(raw.roots)) return null;
  return {
    entries: raw.entries.map(readWorkMemoryEntry).filter((entry): entry is RemoteWorkMemoryEntry => entry !== null),
    roots: raw.roots.map(readWorkDir).filter((dir): dir is RemoteWorkMemoryDirectory => dir !== null),
  };
}

/** 保存结果可能是 HTTP 错误，也可能是 200 + {ok:false,error}；统一归一成 true 或原因码。 */
function readMemorySaveResult(value: unknown): true | string {
  if (!value || typeof value !== "object") return "invalid_input";
  const raw = value as Record<string, unknown>;
  if (raw.ok === true) return true;
  return typeof raw.error === "string" && raw.error ? raw.error : "invalid_input";
}

class RequestError extends Error {
  /** code 来自中继错误体：只读设备返回 read-only，与配对失效（401）区分。 */
  constructor(public readonly status: number, public readonly code?: string) {
    super(status === 403 && code === "read-only"
      ? "此设备只有只读权限，请在桌面端授予操作权限。"
      : status === 401 || status === 403
        ? "配对已失效，请重新配对。"
        : `请求失败（${status}），请稍后重试。`);
  }
}

async function callRelay<T>(origin: string, path: string, token?: string, body?: object): Promise<T> {
  const headers: Record<string, string> = {};
  if (body) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  let response: Response;
  try {
    response = await fetch(`${origin}${path}`, {
      method: body ? "POST" : "GET",
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Error("无法连接远程服务，请检查网络后重试。");
  }
  if (!response.ok) {
    // 只读拒绝带错误体 { code: "read-only" }，其余 403 仍按配对失效文案，不清本机配对。
    const body: unknown = await response.json().catch(() => undefined);
    const code = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string"
      ? (body as { error: string }).error
      : undefined;
    throw new RequestError(response.status, code);
  }
  return response.status === 204 ? (undefined as T) : response.json();
}

function readToolPart(value: unknown): RemoteToolPart | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.type !== "tool" || typeof raw.toolCallId !== "string" || !raw.toolCallId ||
    typeof raw.toolName !== "string" || !raw.toolName) return null;
  const text = (input: unknown) => (typeof input === "string" ? input : "");
  const delegate = raw.delegate && typeof raw.delegate === "object" ? raw.delegate as Record<string, unknown> : null;
  return {
    type: "tool",
    toolCallId: raw.toolCallId,
    toolName: raw.toolName,
    state: text(raw.state),
    ...(text(raw.message) ? { message: text(raw.message) } : {}),
    ...(typeof raw.percent === "number" && Number.isFinite(raw.percent) ? { percent: raw.percent } : {}),
    ...(text(raw.summary) ? { summary: text(raw.summary) } : {}),
    ...(text(raw.error) ? { error: text(raw.error) } : {}),
    ...(delegate ? {
      delegate: {
        name: text(delegate.name), task: text(delegate.task),
        status: text(delegate.status), expert: text(delegate.expert),
      },
    } : {}),
  };
}

function readUsage(value: unknown): RemoteUsage | null {
  if (!value || typeof value !== "object") return null;
  const { inputTokens, contextWindow } = value as { inputTokens?: unknown; contextWindow?: unknown };
  if (typeof inputTokens !== "number" || !Number.isSafeInteger(inputTokens) || inputTokens <= 0) return null;
  if (typeof contextWindow !== "number" || !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return null;
  return { inputTokens, contextWindow };
}

function visibleMessages(messages: Message[]): Message[] {
  const visible: Message[] = [];
  for (const message of messages) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (typeof message.content !== "string") continue;
    const { parts: rawParts, ...rest } = message;
    const parts = Array.isArray(rawParts)
      ? rawParts.map(readToolPart).filter((part): part is RemoteToolPart => part !== null)
      : [];
    visible.push(parts.length ? { ...rest, parts } : rest);
  }
  return visible;
}

function mergePage(page: Message[], loaded: Message[]): Message[] {
  const incoming = visibleMessages(page);
  const tail = incoming.at(-1);
  const head = loaded[0];
  if (tail && head && tail.id === head.id) {
    const offset = tail.offset ?? 0;
    if (tail.totalLength !== head.totalLength || offset + tail.content.length !== (head.offset ?? 0)) {
      throw new Error("消息分块不连续，请重新打开会话。");
    }
    incoming[incoming.length - 1] = { ...tail, content: tail.content + head.content, offset };
    loaded = loaded.slice(1);
  } else if (head && (head.offset ?? 0) > 0) {
    throw new Error("消息分块缺失，请重新打开会话。");
  }
  const result = [...incoming, ...loaded];
  if (result.some((message, index) => index > 0 && message.id === result[index - 1]?.id)) {
    throw new Error("消息分页重复，请稍后重试。");
  }
  return result;
}

export function useRemote(store: PairingStore) {
  const pairing = shallowRef<Pairing | null>(null);
  const paired = computed(() => pairing.value !== null);
  const deviceName = computed(() => pairing.value?.deviceName ?? "");
  const online = shallowRef(false);
  const loading = shallowRef(true);
  const busy = shallowRef(false);
  const error = shallowRef("");
  /** 桌面声明的手机档位；未知（还没连上过 / 中继较旧）一律按只读渲染。 */
  const access = shallowRef<RemoteAccess | null>(null);
  const readOnly = computed(() => access.value !== "operate");
  /** 桌面是否已声明过档位：false 表示还没同步到（不是「确实只读」，不能按缺省提示误导用户） */
  const accessKnown = computed(() => access.value !== null);
  /**
   * 档位同步进度：syncing 只在请求在途时；请求结束仍未知转 unknown 并给出原因与重试入口，
   * 否则旧桌面 / 旧中继从不声明档位时，界面会永远停在「正在同步桌面权限…」。
   */
  const accessSyncState = shallowRef<"idle" | "syncing" | "unknown">("idle");
  /** 中继按桌面档位变更主动断开（1008）后的内联提示，重连拿到最新状态即清除。 */
  const accessNotice = shallowRef("");
  const sessions = shallowRef<Session[]>([]);
  const workspaces = shallowRef<Workspace[]>([]);
  const workspaceId = shallowRef("common");
  /** 真实工作区（不含公共区）：工作区 Tab 的选择器与新建会话都只能用这里的条目。 */
  const workspaceOptions = computed(() =>
    workspaces.value.filter((workspace) => workspace.kind !== "common" && workspace.id !== "common"),
  );
  const selectedId = shallowRef<string | null>(null);
  const selectedSession = shallowRef<Session | null>(null);
  const messages = shallowRef<Message[]>([]);
  const olderCursor = shallowRef<string | null>(null);
  /** 当前会话的上下文用量：桌面没给真实数据时保持 null，会话头整块不渲染 */
  const usage = shallowRef<RemoteUsage | null>(null);
  /** 上下文占比（%）：只用真实上报 token / 真实模型窗口 */
  const contextPercent = computed(() => {
    const current = usage.value;
    if (!current) return null;
    return Math.min(100, Math.round((current.inputTokens / current.contextWindow) * 100));
  });
  const loadingOlder = shallowRef(false);
  const generating = shallowRef(false);
  const generationStatus = shallowRef("");
  const connected = shallowRef(false);
  const selected = computed(() => sessions.value.find((session) => session.id === selectedId.value) ?? selectedSession.value);
  /** 任务页：列表与详情都以中继返回为准，操作成功后回读，不在本地推断状态。 */
  const tasks = shallowRef<RemoteTaskSummary[]>([]);
  const tasksLoading = shallowRef(false);
  const taskSelectedId = shallowRef<string | null>(null);
  const taskDetail = shallowRef<RemoteTaskDetail | null>(null);
  const taskBusy = shallowRef(false);
  const taskError = shallowRef("");
  /**
   * 飞书收集：只读视图，字段与分页都以中继（最终来自桌面）为准。
   * 手机端没有任何写动作，也不需要「操作」档位——只读设备同样可看。
   */
  const workItems = shallowRef<RemoteWorkItem[]>([]);
  const workItemsLoading = shallowRef(false);
  const workMoreLoading = shallowRef(false);
  const workError = shallowRef("");
  /** 中继错误码：界面据此区分「桌面飞书未登录」和普通读取失败。 */
  const workErrorCode = shallowRef("");
  /** 当前列表 Tab：切换即带 status 参数重拉，服务端筛选。 */
  const workFilter = shallowRef<RemoteWorkFilter>("all");
  /** 操作后的普通提示（已完成 / 分类已更新 / 已删除），刷新列表时清除。 */
  const workNotice = shallowRef("");
  /** 完成 / 分类 / 删除共用一个在途标记，避免连点重复提交。 */
  const workBusy = shallowRef(false);
  const workNextCursor = shallowRef<string | null>(null);
  const workAuto = shallowRef<RemoteWorkAutoAdvance | null>(null);
  const workDetail = shallowRef<RemoteWorkItemDetailView | null>(null);
  const workSelectedId = shallowRef<string | null>(null);
  /** 飞书集成记忆：名称/别名/版本/目录 token，全部由桌面投影，手机不持有绝对路径。 */
  const workMemory = shallowRef<RemoteWorkMemoryList | null>(null);
  const workMemoryLoading = shallowRef(false);
  const workMemoryBusy = shallowRef(false);
  /** 保存/删除失败的就地原因（dir_not_allowed / invalid_input / limit …）。 */
  const workMemoryError = shallowRef("");
  const workMemoryErrorCode = shallowRef("");
  /** 保存成功计数：表单据此收起并清空。 */
  const workMemorySaved = shallowRef(0);
  /** 桌面当前飞书账号的隔离键：换号时列表与详情都不再属于该账号，必须清空回读。 */
  const accountScope = shallowRef<string | null>(null);
  /** 用户看过飞书收集后为 true：重连/状态刷新时据此回读，没打开过就不后台空转请求。 */
  let workTracking = false;
  let workFeedVersion = 0;

  let socket: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let version = 0;
  let streamId = 0;
  let pendingEvents: { sessionId: string; event: BrowserEvent }[] | null = null;
  let syncing = false;
  let syncAgain: WebSocket | null = null;
  // 归档会话中继仍会下发（桌面列表不过滤），手机侧必须先剔除，否则归档后刷新/重连会重现
  const visibleSessions = computed(() => {
    const id = workspaceId.value;
    // 工作区从桌面消失后不能退回公共区：未知目标一律当空列表，等用户重新选。
    const known = id === "common" || workspaceOptions.value.some((workspace) => workspace.id === id);
    if (!known) return [];
    return sessions.value.filter(
      (session) => (session.workspaceId ?? "common") === id && session.state !== "archived",
    );
  });

  async function request<T = void>(path: string, body?: object): Promise<T> {
    const current = pairing.value;
    if (!current) throw new RequestError(401);
    // 解除配对/换设备后，成功和失败响应都不再属于当前页面。
    function checkPairing() {
      if (current !== pairing.value || disposed) throw new DOMException("配对已变更", "AbortError");
    }
    const result = await callRelay<T>(current.origin, path, current.token, body).catch((cause: unknown) => {
      checkPairing();
      throw cause;
    });
    checkPairing();
    return result;
  }

  function clearSession() {
    version++;
    pairing.value = null;
    online.value = false;
    connected.value = false;
    access.value = null;
    accessSyncState.value = "idle";
    accessNotice.value = "";
    sessions.value = [];
    drafts.value = {};
    asks.value = [];
    catalog.value = { models: [], skills: [], tools: [] };
    workspaces.value = [];
    workspaceId.value = "common";
    selectedId.value = null;
    selectedSession.value = null;
    messages.value = [];
    olderCursor.value = null;
    loadingOlder.value = false;
    usage.value = null;
    generating.value = false;
    generationStatus.value = "";
    tasks.value = [];
    tasksLoading.value = false;
    taskBusy.value = false;
    taskSelectedId.value = null;
    taskDetail.value = null;
    taskError.value = "";
    resetWork();
    pendingEvents = null;
    clearTimeout(reconnectTimer);
    const previous = socket;
    socket = null;
    previous?.close();
  }

  let forgetting: Promise<void> | null = null;

  function isAbort(cause: unknown) {
    return disposed || (cause instanceof DOMException && cause.name === "AbortError");
  }

  /** 只读拒绝只降级本机渲染，不动配对、不跳页（服务端才是权限来源）。 */
  function downgrade(cause: unknown) {
    if (cause instanceof RequestError && cause.code === "read-only") access.value = "view";
    if (cause instanceof RequestError && cause.status === 401 && pairing.value && !forgetting) {
      forgetting = store.remove().catch(() => { error.value = "无法清除本机配对记录。"; }).finally(() => { forgetting = null; });
      clearSession();
    }
  }

  /** 409 的 error 是桌面给出的门禁原文（前置任务未完成 / plan_not_approved…），按需原样透出。 */
  function failureText(cause: unknown, serverReason = false) {
    if (serverReason && cause instanceof RequestError && cause.status === 409 && cause.code) {
      // 桌面回的是机器码：已知计划门禁翻译成人话，未知码原样透出便于排查
      const gates = remoteCopy.tasks.gate as Record<string, string>;
      return gates[cause.code] ?? cause.code;
    }
    return cause instanceof Error ? cause.message : "操作失败，请重试。";
  }

  function fail(cause: unknown) {
    if (isAbort(cause)) return;
    error.value = failureText(cause);
    downgrade(cause);
  }

  async function refreshStatus(current = pairing.value) {
    if (!current) return;
    const status = await request<{ online: boolean; paired: boolean; deviceId?: string; access?: unknown }>("/api/status");
    if (disposed || current !== pairing.value) return;
    if (!status.paired || status.deviceId !== current.deviceId) throw new RequestError(401);
    online.value = status.online === true;
    if (status.access === "view" || status.access === "operate") access.value = status.access;
    // 只看过飞书收集的话，桌面恢复在线后按当前账号回读一次，避免停留在旧的「离线/未登录」状态。
    if (online.value && workTracking) {
      void refreshWorkItems();
      if (workSelectedId.value) void refreshWorkDetail(workSelectedId.value);
    }
  }

  /**
   * 补拉一次桌面档位并把同步进度落定：请求结束仍拿不到档位时转 unknown，
   * 让界面给出「未获取到桌面权限」和重试入口，而不是无限停在「正在同步桌面权限…」。
   * 失败只影响档位状态（保持未知＝只读），不影响已保存的配对。
   */
  async function syncAccess(current = pairing.value) {
    if (!current || disposed) return;
    if (access.value !== null) {
      accessSyncState.value = "idle";
      return;
    }
    accessSyncState.value = "syncing";
    try {
      await refreshStatus(current);
    } catch (cause) {
      // 重试失败要说出来：否则点了按钮像是没反应。配对失效仍走 fail（清配对），其余只提示。
      if (isAbort(cause)) return;
      error.value = remoteCopy.app.accessRetryFailed;
      if (cause instanceof RequestError && cause.status === 401) { fail(cause); return; }
    }
    if (disposed || current !== pairing.value) return;
    accessSyncState.value = access.value === null ? "unknown" : "idle";
  }

  /** 用户在只读提示条上点「重新获取」：重跑一次档位补拉。 */
  function retryAccess() {
    void syncAccess();
  }

  async function refreshSessions() {
    const current = pairing.value;
    const all: Session[] = [];
    const names = new Map<string, Workspace>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    while (true) {
      const result = await request<{ sessions: Session[]; workspaces: Workspace[]; nextCursor?: string | null }>(
        `/api/sessions${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      if (disposed || current !== pairing.value) return;
      if (Array.isArray(result.sessions)) all.push(...result.sessions);
      if (Array.isArray(result.workspaces)) for (const workspace of result.workspaces) {
        if (typeof workspace.id !== "string" || typeof workspace.name !== "string") continue;
        // kind 只有桌面真实下发时才保留，缺失不去猜（id 判断公共区在 workspaceOptions 里兜底）。
        const kind = workspace.kind === "common" || workspace.kind === "workspace" ? workspace.kind : undefined;
        names.set(workspace.id, { id: workspace.id, name: workspace.name, ...(kind ? { kind } : {}) });
      }
      const next = result.nextCursor;
      if (!next) {
        sessions.value = [...new Map(all.map((session) => [session.id, session])).values()];
        workspaces.value = [...names.values()];
        return;
      }
      if (seen.has(next)) throw new Error("会话分页重复，请稍后重试。");
      seen.add(next);
      cursor = next;
    }
  }

  function subscribe(id: string | null) {
    if (connected.value && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "subscribe", sessionId: id }));
  }

  function leaveSession() {
    subscribe(null);
    version++;
    selectedId.value = null;
    selectedSession.value = null;
    messages.value = [];
    olderCursor.value = null;
    loadingOlder.value = false;
    usage.value = null;
    generating.value = false;
    generationStatus.value = "";
  }

  async function selectSession(id: string) {
    if (selectedId.value === id) return;
    selectedId.value = id;
    selectedSession.value = sessions.value.find((session) => session.id === id) ?? null;
    messages.value = [];
    olderCursor.value = null;
    usage.value = null;
    generating.value = false;
    generationStatus.value = "";
    subscribe(id);
    await refreshSession(id);
  }

  async function fetchMessagePage(id: string, initialCursor: string | null, generation: number) {
    let cursor = initialCursor;
    let loaded: Message[] = [];
    const seen = new Set<string>();
    let detail: SessionDetail;
    while (true) {
      detail = await request<SessionDetail>(`/api/sessions/${encodeURIComponent(id)}${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      if (disposed || generation !== version || id !== selectedId.value) return null;
      loaded = mergePage(Array.isArray(detail.messages) ? detail.messages : [], loaded);
      const next = detail.nextCursor || null;
      if (next && (next === cursor || seen.has(next))) throw new Error("消息分页重复，请稍后重试。");
      if (!(loaded[0]?.offset ?? 0)) return { detail, loaded, cursor: next };
      if (!next) throw new Error("消息分块缺失，请重新打开会话。");
      seen.add(next);
      cursor = next;
    }
  }

  async function refreshSession(id = selectedId.value) {
    if (!id || id !== selectedId.value) return;
    const generation = ++version;
    loadingOlder.value = false;
    try {
      const result = await fetchMessagePage(id, null, generation);
      if (!result) return;
      selectedSession.value = result.detail.session;
      messages.value = result.loaded;
      olderCursor.value = result.cursor;
      usage.value = readUsage(result.detail.usage);
      generating.value = result.detail.session.state === "running" || result.detail.session.state === "busy";
      if (!generating.value) generationStatus.value = "";
      error.value = "";
    } catch (cause) {
      if (generation === version) fail(cause);
    }
  }

  async function loadOlder() {
    const id = selectedId.value;
    const cursor = olderCursor.value;
    if (!id || !cursor || loadingOlder.value) return;
    loadingOlder.value = true;
    const generation = version;
    try {
      const result = await fetchMessagePage(id, cursor, generation);
      if (!result) return;
      // 翻页时仍可能收到流式增量，以请求结束时的消息为准。
      messages.value = mergePage(result.loaded, messages.value);
      olderCursor.value = result.cursor;
      error.value = "";
    } catch (cause) {
      if (generation === version) fail(cause);
    } finally {
      if (generation === version) loadingOlder.value = false;
    }
  }

  function applyEvent(event: BrowserEvent) {
    if (event.type === "status" && typeof event.status === "string") {
      generating.value = true;
      generationStatus.value = event.status === "running" ? "正在生成…" : "正在处理…";
    } else if (event.type === "delta") {
      const delta = typeof event.text === "string" ? event.text : typeof event.delta === "string" ? event.delta : "";
      if (!delta) return;
      generating.value = true;
      generationStatus.value = "正在生成…";
      const last = messages.value.at(-1);
      if (last?.id === `stream-${streamId}`) {
        messages.value = [...messages.value.slice(0, -1), { ...last, content: last.content + delta }];
      } else {
        streamId++;
        messages.value = [...messages.value, { id: `stream-${streamId}`, role: "assistant", content: delta }];
      }
    } else if (event.type === "done") {
      generating.value = false;
      generationStatus.value = "";
      void refreshSession();
      void refreshSessions().catch(fail);
    }
  }

  async function syncSnapshot(current: WebSocket) {
    if (disposed || socket !== current || !paired.value || !online.value) return;
    if (syncing) { syncAgain = current; return; }
    syncing = true;
    pendingEvents = [];
    try {
      await Promise.all([refreshSessions(), refreshAsks().catch(() => undefined), refreshCatalog().catch(() => undefined)]);
      await refreshSession();
      const queued = pendingEvents;
      if (socket === current && queued) queued.forEach(({ sessionId, event }) => {
        if (sessionId === selectedId.value) applyEvent(event);
      });
    } catch (cause) {
      fail(cause);
    } finally {
      pendingEvents = null;
      syncing = false;
      const next = syncAgain;
      syncAgain = null;
      if (next) void syncSnapshot(next);
    }
  }

  function connect() {
    const active = pairing.value;
    if (disposed || !active || socket) return;
    clearTimeout(reconnectTimer);
    const current = new WebSocket(`${active.origin.replace(/^https:/, "wss:")}/ws/browser`);
    socket = current;
    current.onopen = () => {
      if (disposed || socket !== current) return;
      current.send(JSON.stringify({ type: "authenticate", token: active.token }));
    };
    current.onmessage = (message) => {
      if (disposed || socket !== current) return;
      try {
        const frame: unknown = JSON.parse(String(message.data));
        if (!frame || typeof frame !== "object" || !("type" in frame)) return;
        if (frame.type === "status" && "online" in frame) {
          const firstStatus = !connected.value;
          const wasOnline = online.value;
          online.value = frame.online === true;
          // 桌面档位随状态帧下发；重连后按最新档位渲染，切回可写时清掉「权限已变更」提示。
          const nextAccess = (frame as { access?: unknown }).access;
          if (nextAccess === "view" || nextAccess === "operate") {
            access.value = nextAccess;
            accessSyncState.value = "idle";
            accessNotice.value = "";
          }
          connected.value = true;
          if (firstStatus) subscribe(selectedId.value);
          if (online.value && (firstStatus || !wasOnline)) void syncSnapshot(current);
        } else if (connected.value && frame.type === "event" && "sessionId" in frame && frame.sessionId === selectedId.value && "event" in frame) {
          const event = frame.event;
          if (!event || typeof event !== "object" || !("type" in event)) return;
          const safeEvent = event as BrowserEvent;
          if (pendingEvents && typeof frame.sessionId === "string") pendingEvents.push({ sessionId: frame.sessionId, event: safeEvent });
          else applyEvent(safeEvent);
        } else if (frame.type === "ask") {
          const ask = readAsk((frame as { ask?: unknown }).ask, (frame as { sessionId?: unknown }).sessionId);
          if (ask && !asks.value.some((item) => item.askId === ask.askId)) asks.value = [...asks.value, ask];
        } else if (frame.type === "ask.resolved" && typeof (frame as unknown as { askId?: unknown }).askId === "string") {
          removeAsk((frame as unknown as { askId: string }).askId);
        }
      } catch {
        // A malformed frame cannot update the UI; reconnect restores the snapshot.
      }
    };
    current.onclose = (event) => {
      if (socket !== current) return;
      socket = null;
      connected.value = false;
      pendingEvents = null;
      // 1008：中继按桌面档位变更（或撤销）主动断开。配对仍有效，提示后自动重连按新档位渲染。
      if (event?.code === 1008) accessNotice.value = remoteCopy.app.accessChanged;
      if (!disposed && paired.value) {
        void refreshStatus().catch(fail);
        reconnectTimer = setTimeout(connect, 2000);
      }
    };
    current.onerror = () => current.close();
  }

  /** 桌面允许手机使用的技能、MCP 工具和已启用模型，只读目录，不含任何密钥。 */
  const catalog = shallowRef<{ models: ModelOption[]; skills: SkillOption[]; tools: ToolOption[] }>({
    models: [], skills: [], tools: [],
  });

  async function refreshCatalog() {
    const data = await request<{ models?: ModelOption[]; skills?: SkillOption[]; tools?: ToolOption[] }>("/api/catalog");
    if (disposed) return;
    catalog.value = {
      models: Array.isArray(data.models) ? data.models : [],
      skills: Array.isArray(data.skills) ? data.skills : [],
      tools: Array.isArray(data.tools) ? data.tools : [],
    };
  }

  async function setModel(providerId: string, modelId: string): Promise<boolean> {
    const id = selectedId.value;
    if (!id || busy.value || readOnly.value) return false;
    busy.value = true;
    error.value = "";
    try {
      await request(`/api/sessions/${encodeURIComponent(id)}/model`, { providerId, modelId });
      await refreshSession(id);
      return true;
    } catch (cause) {
      fail(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  /** 重连后补拉全设备待答问询，避免只靠实时帧导致收件箱缺项。 */
  async function refreshAsks() {
    const data = await request<{ asks?: Array<{ sessionId?: unknown; ask?: unknown }> }>("/api/asks");
    if (disposed || !Array.isArray(data.asks)) return;
    const next = data.asks
      .map((item) => readAsk(item.ask, item.sessionId))
      .filter((ask): ask is RemoteAsk => ask !== null);
    asks.value = next;
  }

  async function start() {
    if (busy.value) return;
    loading.value = true;
    error.value = "";
    try {
      await forgetting;
      const saved = pairing.value ?? await store.load();
      if (disposed || !saved) return;
      pairing.value = saved;
      // 档位补拉期间显示「正在同步」，请求结束仍未知则落定为 unknown（给原因和重试），
      // 不把「桌面没声明档位」表现成永不结束的同步中。
      accessSyncState.value = access.value === null ? "syncing" : "idle";
      try {
        await refreshStatus();
      } finally {
        accessSyncState.value = access.value === null ? "unknown" : "idle";
      }
      connect();
      if (online.value) {
        await Promise.all([refreshSessions(), refreshCatalog().catch(() => undefined), refreshAsks().catch(() => undefined)]);
        await refreshSession();
      }
    } catch (cause) {
      fail(cause);
      if (pairing.value) connect();
    } finally {
      loading.value = false;
    }
  }

  async function pair(address: string, input: string): Promise<boolean> {
    if (busy.value || loading.value || pairing.value) return false;
    const code = input.trim();
    if (!/^\d{8}$/.test(code)) return false;
    busy.value = true;
    error.value = "";
    try {
      await forgetting;
      const origin = relayOrigin(address);
      const result = await callRelay<Omit<Pairing, "origin">>(origin, "/api/pair", undefined, { code });
      const next = readPairing({ ...result, origin });
      if (!next) throw new Error("中继没有返回有效配对结果。");
      if (disposed) {
        void callRelay(origin, "/api/logout", next.token, {}).catch(() => undefined);
        return false;
      }
      try {
        await store.save(next);
      } catch {
        await callRelay(origin, "/api/logout", next.token, {}).catch(() => undefined);
        throw new Error("无法在手机上安全保存配对，请重新生成配对码。");
      }
      if (disposed) return true;
      pairing.value = next;
      // 与 start() 共用 refreshStatus 补拉一次桌面档位：中继首帧可能不带 access，不补拉就会一直停在
      // 「正在同步桌面权限…」。拉取失败只让档位保持未知（按只读渲染），不能让已保存的配对失败；
      // 迟到的响应由 refreshStatus 内的 disposed / 配对一致性校验丢弃。
      await refreshStatus(next).catch(() => undefined);
      accessSyncState.value = access.value === null ? "unknown" : "idle";
      connect();
      return true;
    } catch (cause) {
      if (cause instanceof RequestError && [400, 401, 403, 404, 410].includes(cause.status)) {
        error.value = cause.status === 404 ? "中继不支持 App 配对，请检查地址或更新中继。" : "配对码无效或已过期，请在桌面重新生成。";
      } else fail(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function disconnect() {
    if (!pairing.value || busy.value || loading.value) return;
    busy.value = true;
    error.value = "";
    try {
      await request("/api/logout", {}).catch((cause: unknown) => {
        if (!(cause instanceof RequestError) || cause.status !== 401) throw cause;
      });
      await store.remove();
      clearSession();
    } catch (cause) {
      fail(cause);
    } finally {
      busy.value = false;
    }
  }

  /**
   * 新建会话必须带一个桌面已登记的真实工作区：
   * 公共区与刷新后失效的工作区都不静默回落，直接报错让用户重选。
   */
  async function createSession(targetWorkspaceId: string): Promise<boolean> {
    if (!paired.value || !online.value || busy.value || readOnly.value) return false;
    const known = workspaceOptions.value.some((workspace) => workspace.id === targetWorkspaceId);
    if (!known) {
      error.value = remoteCopy.sessions.workspaceUnavailable;
      return false;
    }
    busy.value = true;
    error.value = "";
    try {
      const result = await request<{ session: Session }>("/api/sessions", { workspaceId: targetWorkspaceId });
      if (!result.session?.id) throw new Error("创建会话失败，请重试。");
      sessions.value = [result.session, ...sessions.value.filter((item) => item.id !== result.session.id)];
      // 新建后切到目标工作区，否则会话在当前筛选下不可见。
      workspaceId.value = targetWorkspaceId;
      await selectSession(result.session.id);
      await refreshSessions().catch(fail);
      return true;
    } catch (cause) {
      fail(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  /** 每个会话独立的草稿，切换会话或返回列表都不会丢字。只读设备不落草稿。 */
  const drafts = shallowRef<Record<string, string>>({});
  function setDraft(text: string) {
    const id = selectedId.value;
    if (!id || readOnly.value) return;
    drafts.value = { ...drafts.value, [id]: text };
  }
  function clearDraft(id = selectedId.value) {
    if (!id) return;
    const next = { ...drafts.value };
    delete next[id];
    drafts.value = next;
  }

  /** Agent 待答问询：按 askId 去重保存，跨会话保留，切换会话后仍能看到。 */
  const asks = shallowRef<RemoteAsk[]>([]);
  const currentAsk = computed(() => asks.value.find((ask) => ask.sessionId === selectedId.value) ?? null);

  function readAsk(value: unknown, sessionId: unknown): RemoteAsk | null {
    if (!value || typeof value !== "object" || typeof sessionId !== "string") return null;
    const raw = value as Record<string, unknown>;
    if (typeof raw.askId !== "string" || !raw.askId || typeof raw.question !== "string") return null;
    const options = Array.isArray(raw.options) ? raw.options.filter((item): item is string => typeof item === "string") : [];
    return {
      askId: raw.askId,
      sessionId,
      question: raw.question,
      options,
      allowFreeText: raw.allowFreeText !== false,
      multiple: raw.multiple === true,
    };
  }

  function removeAsk(askId: string) {
    asks.value = asks.value.filter((ask) => ask.askId !== askId);
  }

  async function answerAsk(answer: string | string[], askId = currentAsk.value?.askId): Promise<boolean> {
    const ask = asks.value.find((item) => item.askId === askId);
    if (!ask || busy.value || readOnly.value) return false;
    busy.value = true;
    error.value = "";
    try {
      await request(`/api/sessions/${encodeURIComponent(ask.sessionId)}/ask`, { askId: ask.askId, answer });
      removeAsk(ask.askId);
      return true;
    } catch (cause) {
      if (cause instanceof RequestError && cause.status === 409) {
        removeAsk(ask.askId);
        error.value = "这个问题已经在桌面回答或已过期。";
      } else fail(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  async function send(text: string): Promise<boolean> {
    const id = selectedId.value;
    if (!id || !paired.value || !online.value || !text.trim() || busy.value || readOnly.value) return false;
    busy.value = true;
    error.value = "";
    try {
      await request(`/api/sessions/${encodeURIComponent(id)}/messages`, { text: text.trim() });
      await refreshSession(id);
      // POST 已成功，回读失败仍需消费已发草稿，避免再次提交同一条消息。
      await refreshSessions().catch(fail);
      return true;
    } catch (cause) {
      fail(cause);
      return false;
    } finally {
      busy.value = false;
    }
  }

  /** 归档会话：桌面确认后才从列表移除；失败不动列表，也不离开当前会话。 */
  async function archiveSession(id = selectedId.value): Promise<boolean> {
    if (!id || busy.value || readOnly.value || !online.value) return false;
    busy.value = true;
    error.value = "";
    try {
      await request(`/api/sessions/${encodeURIComponent(id)}/archive`, {});
      sessions.value = sessions.value.filter((session) => session.id !== id);
      if (selectedId.value === id) leaveSession();
      return true;
    } catch (cause) {
      fail(cause);
      if (cause instanceof RequestError && cause.status === 400) error.value = remoteCopy.archive.unavailable;
      return false;
    } finally {
      busy.value = false;
    }
  }

  function taskFail(cause: unknown) {
    if (isAbort(cause)) return;
    taskError.value = failureText(cause, true);
    downgrade(cause);
  }

  async function refreshTasks() {
    if (!pairing.value) return;
    tasksLoading.value = true;
    taskError.value = "";
    try {
      const data = await request<{ tasks?: unknown[] }>("/api/tasks");
      tasks.value = (Array.isArray(data.tasks) ? data.tasks : [])
        .map(readTaskSummary)
        .filter((task): task is RemoteTaskSummary => task !== null);
    } catch (cause) {
      taskFail(cause);
    } finally {
      tasksLoading.value = false;
    }
  }

  function leaveTask() {
    taskSelectedId.value = null;
    taskDetail.value = null;
    taskError.value = "";
  }

  async function openTask(id: string) {
    taskSelectedId.value = id;
    taskDetail.value = null;
    taskError.value = "";
    await refreshTaskDetail(id);
  }

  async function refreshTaskDetail(id = taskSelectedId.value) {
    if (!id) return;
    try {
      const data = await request<unknown>(`/api/tasks/${encodeURIComponent(id)}`);
      if (taskSelectedId.value !== id) return;
      const detail = readTaskDetail(data);
      if (!detail) throw new Error(remoteCopy.tasks.unavailable);
      taskDetail.value = detail;
      taskError.value = "";
    } catch (cause) {
      if (taskSelectedId.value !== id) return;
      taskFail(cause);
    }
  }

  /** 启动/验收：门禁与授权都在桌面判定，失败原样展示服务端原因，成功后再回读详情。 */
  async function runTaskAction(id: string, action: "start" | "accept"): Promise<boolean> {
    if (taskBusy.value || readOnly.value || !online.value) return false;
    taskBusy.value = true;
    taskError.value = "";
    try {
      // 中继的任务动作没有请求体，空对象只是为了走 POST。
      await request(`/api/tasks/${encodeURIComponent(id)}/${action}`, {});
      await refreshTaskDetail(id);
      void refreshTasks();
      return true;
    } catch (cause) {
      taskFail(cause);
      return false;
    } finally {
      taskBusy.value = false;
    }
  }

  function resetWork() {
    workFeedVersion++;
    workItems.value = [];
    workItemsLoading.value = false;
    workMoreLoading.value = false;
    workError.value = "";
    workErrorCode.value = "";
    workFilter.value = "all";
    workNotice.value = "";
    workBusy.value = false;
    workNextCursor.value = null;
    workAuto.value = null;
    workDetail.value = null;
    workSelectedId.value = null;
    accountScope.value = null;
    workMemory.value = null;
    workMemoryLoading.value = false;
    workMemoryBusy.value = false;
    workMemoryError.value = "";
    workMemoryErrorCode.value = "";
    workMemorySaved.value = 0;
    workTracking = false;
  }

  /** 飞书收集的失败分两类：未登录是可解释状态，其余按读取失败；401 仍交给 downgrade 清配对。 */
  function workFail(cause: unknown) {
    if (isAbort(cause)) return;
    const code = cause instanceof RequestError ? cause.code ?? "" : "";
    workErrorCode.value = code;
    if (code === "lark_not_logged_in") {
      workError.value = remoteCopy.tasks.feishu.notLoggedIn;
      return;
    }
    if (code === "work_item_unavailable") {
      workError.value = remoteCopy.tasks.feishu.unavailable;
      return;
    }
    workError.value = failureText(cause);
    downgrade(cause);
  }

  /** 换号（accountScope 变化）时旧列表与详情属于别的账号，先清掉再按新账号渲染。 */
  function applyWorkAccount(nextScope: string) {
    if (accountScope.value === null || accountScope.value === nextScope) {
      accountScope.value = nextScope;
      return false;
    }
    workItems.value = [];
    workDetail.value = null;
    workSelectedId.value = null;
    workNextCursor.value = null;
    accountScope.value = nextScope;
    return true;
  }

  /** 列表请求条件：status 只在非「全部」时下发，cursor 用于续页；筛选与分页始终同一条件。 */
  function workQuery(cursor?: string | null) {
    const params = new URLSearchParams();
    if (workFilter.value !== "all") params.set("status", workFilter.value);
    if (cursor) params.set("cursor", cursor);
    const query = params.toString();
    return query ? `?${query}` : "";
  }

  /** 切 Tab：清掉旧页与游标后按新 status 重拉（服务端筛选，不做本地假过滤）。 */
  async function setWorkFilter(filter: RemoteWorkFilter) {
    if (workFilter.value === filter) return;
    workFilter.value = filter;
    workNotice.value = "";
    workItems.value = [];
    workNextCursor.value = null;
    await refreshWorkItems();
  }

  async function refreshWorkItems() {
    if (!pairing.value) return;
    // 切换筛选或重拉首页后，上一轮的列表与后续分页同时失效。
    const generation = ++workFeedVersion;
    workMoreLoading.value = false;
    workTracking = true;
    workItemsLoading.value = true;
    workError.value = "";
    workErrorCode.value = "";
    try {
      const data = await request<unknown>(`/api/work-items${workQuery()}`);
      if (generation !== workFeedVersion) return;
      const feed = readWorkFeed(data);
      if (!feed) throw new Error(remoteCopy.tasks.feishu.readFailed);
      applyWorkAccount(feed.accountScope);
      workItems.value = feed.items;
      workNextCursor.value = feed.nextCursor;
      workAuto.value = feed.auto;
      // 已打开的详情若在新列表里消失（换号/已完成清理），不能继续展示旧数据
      if (workSelectedId.value && !feed.items.some((item) => item.id === workSelectedId.value)) {
        workSelectedId.value = null;
        workDetail.value = null;
      }
    } catch (cause) {
      if (generation === workFeedVersion) workFail(cause);
    } finally {
      if (generation === workFeedVersion) workItemsLoading.value = false;
    }
  }

  async function loadMoreWorkItems() {
    const cursor = workNextCursor.value;
    if (!cursor || workMoreLoading.value || workItemsLoading.value) return;
    const generation = workFeedVersion;
    workMoreLoading.value = true;
    workError.value = "";
    workErrorCode.value = "";
    try {
      const data = await request<unknown>(`/api/work-items${workQuery(cursor)}`);
      if (generation !== workFeedVersion) return;
      const feed = readWorkFeed(data);
      if (!feed) throw new Error(remoteCopy.tasks.feishu.readFailed);
      if (applyWorkAccount(feed.accountScope)) {
        // 分页途中换了账号：这一页丢弃，按新账号回读第一页
        void refreshWorkItems();
        return;
      }
      const seen = new Set(workItems.value.map((item) => item.id));
      workItems.value = [...workItems.value, ...feed.items.filter((item) => !seen.has(item.id))];
      workNextCursor.value = feed.nextCursor;
      workAuto.value = feed.auto;
    } catch (cause) {
      if (generation === workFeedVersion) workFail(cause);
    } finally {
      if (generation === workFeedVersion) workMoreLoading.value = false;
    }
  }

  /** 完成 / 分类 / 删除共用：档位与在线状态先在本机挡一层，真正的门禁仍由桌面判定。 */
  async function runWorkWrite(id: string, action: string, body: object): Promise<boolean> {
    if (workBusy.value || readOnly.value || !online.value) return false;
    workBusy.value = true;
    workError.value = "";
    workErrorCode.value = "";
    workNotice.value = "";
    try {
      await request(`/api/work-items/${encodeURIComponent(id)}/${action}`, body);
      return true;
    } catch (cause) {
      workFail(cause);
      return false;
    } finally {
      workBusy.value = false;
    }
  }

  /** 标记完成：待确认任务也能完成；成功后回读详情与列表，状态一律以桌面为准。 */
  async function completeWorkItem(id: string): Promise<boolean> {
    if (!(await runWorkWrite(id, "complete", {}))) return false;
    workNotice.value = remoteCopy.tasks.feishu.actions.completed;
    await refreshWorkDetail(id);
    await refreshWorkItems();
    return true;
  }

  /** 纠正分类：代码 / 日常二选一，成功后回读。 */
  async function setWorkItemKind(id: string, kind: WorkItemKind): Promise<boolean> {
    if (!(await runWorkWrite(id, "kind", { kind }))) return false;
    workNotice.value = remoteCopy.tasks.feishu.actions.kindUpdated;
    await refreshWorkDetail(id);
    await refreshWorkItems();
    return true;
  }

  /** 删除：成功后本地移除并收起详情；关联会话与删除墓碑都由桌面保留。 */
  async function deleteWorkItem(id: string): Promise<boolean> {
    if (!(await runWorkWrite(id, "delete", {}))) return false;
    workItems.value = workItems.value.filter((item) => item.id !== id);
    if (workSelectedId.value === id) leaveWorkItem();
    workNotice.value = remoteCopy.tasks.feishu.actions.deleted;
    return true;
  }

  async function refreshWorkDetail(id = workSelectedId.value) {
    if (!id) return;
    try {
      const data = await request<unknown>(`/api/work-items/${encodeURIComponent(id)}`);
      if (workSelectedId.value !== id) return;
      const detail = readWorkDetail(data);
      if (!detail) throw new Error(remoteCopy.tasks.feishu.unavailable);
      workDetail.value = detail;
      workError.value = "";
      workErrorCode.value = "";
    } catch (cause) {
      if (workSelectedId.value !== id) return;
      workFail(cause);
      if (workErrorCode.value === "work_item_unavailable") workDetail.value = null;
    }
  }

  async function openWorkItem(id: string) {
    workSelectedId.value = id;
    workDetail.value = null;
    workError.value = "";
    workErrorCode.value = "";
    await refreshWorkDetail(id);
  }

  /** 只收起详情，列表缓存保留；下次进来会按需回读。 */
  function leaveWorkItem() {
    workSelectedId.value = null;
    workDetail.value = null;
    workError.value = "";
    workErrorCode.value = "";
  }

  /** 记忆失败原因码 → 文案；未知码回退成服务端/通用说明，不吞错误。 */
  function memoryErrorText(code: string) {
    if (!code) return "";
    return (remoteCopy.tasks.feishu.memory.errors as Record<string, string>)[code] ?? "";
  }

  function workMemoryFail(cause: unknown) {
    if (isAbort(cause)) return;
    const code = cause instanceof RequestError ? cause.code ?? "" : "";
    workMemoryErrorCode.value = code;
    workMemoryError.value = memoryErrorText(code)
      || (cause instanceof Error ? cause.message : remoteCopy.tasks.feishu.memory.saveFailed);
    downgrade(cause);
  }

  async function refreshWorkMemory() {
    if (!pairing.value) return;
    workMemoryLoading.value = true;
    workMemoryError.value = "";
    workMemoryErrorCode.value = "";
    try {
      const data = await request<unknown>("/api/work-memory");
      if (disposed) return;
      const list = readWorkMemory(data);
      if (!list) throw new Error(remoteCopy.tasks.feishu.memory.readFailed);
      workMemory.value = list;
    } catch (cause) {
      if (isAbort(cause)) return;
      const code = cause instanceof RequestError ? cause.code ?? "" : "";
      workMemoryErrorCode.value = code;
      workMemoryError.value = code === "lark_not_logged_in"
        ? remoteCopy.tasks.feishu.notLoggedIn
        : memoryErrorText(code) || (cause instanceof Error ? cause.message : remoteCopy.tasks.feishu.memory.readFailed);
      downgrade(cause);
    } finally {
      workMemoryLoading.value = false;
    }
  }

  /** 保存记忆：目录只能是桌面下发过的 token，手机既不能填也不能猜路径。 */
  async function saveWorkMemory(input: RemoteWorkMemoryInput): Promise<boolean> {
    if (readOnly.value || workMemoryBusy.value || !online.value) return false;
    if (!WORK_DIR_TOKEN.test(input.dirToken)) {
      workMemoryErrorCode.value = "dir_not_allowed";
      workMemoryError.value = memoryErrorText("dir_not_allowed");
      return false;
    }
    workMemoryBusy.value = true;
    workMemoryError.value = "";
    workMemoryErrorCode.value = "";
    try {
      const data = await request<unknown>("/api/work-memory", input);
      const result = readMemorySaveResult(data);
      if (result !== true) {
        workMemoryErrorCode.value = result;
        workMemoryError.value = memoryErrorText(result) || remoteCopy.tasks.feishu.memory.saveFailed;
        return false;
      }
      // 以桌面回读结果为准：别名归一、目录标签都以服务端为准。
      await refreshWorkMemory();
      workMemorySaved.value += 1;
      return true;
    } catch (cause) {
      workMemoryFail(cause);
      return false;
    } finally {
      workMemoryBusy.value = false;
    }
  }

  async function removeWorkMemory(id: string): Promise<boolean> {
    if (readOnly.value || workMemoryBusy.value || !online.value) return false;
    workMemoryBusy.value = true;
    workMemoryError.value = "";
    workMemoryErrorCode.value = "";
    try {
      await request(`/api/work-memory/${encodeURIComponent(id)}/remove`, {});
      await refreshWorkMemory();
      return true;
    } catch (cause) {
      workMemoryFail(cause);
      return false;
    } finally {
      workMemoryBusy.value = false;
    }
  }

  onMounted(start);
  onUnmounted(() => {
    disposed = true;
    clearSession();
  });

  return { deviceName, pairingOrigin: computed(() => pairing.value?.origin ?? null), paired, online, loading, busy, error, sessions, visibleSessions, workspaces, workspaceOptions, workspaceId, selected, selectedId,
    messages, olderCursor, usage, contextPercent, loadingOlder, generating, generationStatus, connected, start, pair, disconnect,
    access, accessKnown, readOnly, accessNotice, accessSyncState, retryAccess,
    drafts, setDraft, clearDraft,
    asks, currentAsk, answerAsk, catalog, refreshCatalog, setModel, refreshAsks,
    leaveSession, selectSession, loadOlder, createSession, send, archiveSession,
    tasks, tasksLoading, taskSelectedId, taskDetail, taskBusy, taskError,
    refreshTasks, openTask, leaveTask, refreshTaskDetail,
    workItems, workItemsLoading, workMoreLoading, workError, workErrorCode, workNextCursor, workAuto,
    workFilter, workNotice, workBusy, workDetail, workSelectedId, accountScope,
    workMemory, workMemoryLoading, workMemoryBusy, workMemoryError, workMemoryErrorCode, workMemorySaved,
    refreshWorkItems, loadMoreWorkItems, setWorkFilter, openWorkItem, leaveWorkItem, refreshWorkDetail,
    completeWorkItem, setWorkItemKind, deleteWorkItem,
    refreshWorkMemory, saveWorkMemory, removeWorkMemory,
    startTask: (id: string) => runTaskAction(id, "start"),
    acceptTask: (id: string) => runTaskAction(id, "accept") };
}
