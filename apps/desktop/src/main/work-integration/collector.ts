import type {
  WorkCollectEvent,
  WorkExtractModelSelection,
  WorkIntegrationSettings,
  WorkSourceStatus,
} from "@vela/shared";
import { isWorkItemKind, WORK_PROJECT_NOT_CONFIGURED } from "@vela/shared";

import { readLarkAuthSnapshot } from "../lark/auth";
import { fetchMinuteArtifacts, searchMinutes } from "../lark/read";
import { gateForSource } from "../lark/scopes";
import { completeOnceWithUsage, describeCompletionTarget } from "../model-api";
import type { CompletionTargetSummary } from "../model-api";
import {
  buildExtractPrompt,
  looksTruncated,
  outboundBudgetFor,
  parseExtractResultStrict,
  salvageTruncatedItems,
  sanitizeOutbound,
  sourceRefsOf,
} from "./extract";
import type { ExtractInput, ExtractReply, RawMinutes, RawProjectItem } from "./extract";
import { matchMeetingsToItems } from "./meetings";
import {
  isProjectItemActive,
  projectFailureHint,
  projectWorkItemKey,
  readProjectWorkItems,
  readTrackedProjectStates,
  relationLabel,
} from "./project";
import type { ProjectWorkItem, TrackedProjectState } from "./project";
import { readWorkIntegrationSettings } from "./settings";
import { errorCodeOf, statusOfError } from "./sources";
import { syncProjectUpstream } from "./upstream";
import {
  applyProjectEnrichment,
  attachItemEvidence,
  findItemIdByProjectSource,
  finishRun,
  ingestProjectWorkItem,
  listAutoAdvanceCandidates,
  mergeDuplicateItems,
  startRun,
  WORK_AUTO_ADVANCE_LIMIT,
} from "./store";

/**
 * 收集：只从「飞书项目工单」产生任务。
 *
 * 口径（与用户确认的规则一致）：
 * - 唯一产生任务的来源是飞书项目：当前负责 **或** 我参与的需求、缺陷、任务（按各自状态口径）；
 * - 不读取任何群聊 / 私聊对话；会议纪要只扫描本人参加的会议，作为已有工单的佐证材料，
 *   不进入整理提示词、不单独产生任务；
 * - 飞书文档地址只作为**推进参考材料**（见 materials.ts），不产生任务；
 * - 同一条工单（项目+类型+ID）只更新同一条任务，不重复创建；
 * - 没配置项目空间时直接报 `project_not_configured`，不退化成「成功 0 条」。
 *
 * 失败一律落可识别原因码，绝不把「读不到」写成「成功 0 条」。
 */

/** 首次整理的超时：推理模型整理上百条材料时 120s 常不够，但先按这个值试 */
const EXTRACT_TIMEOUT_MS = 120_000;

/** 降载重试的超时：材料缩到 40% 后重试一次，给更长余量（不无限放大，只此一次） */
const DEGRADE_TIMEOUT_MS = 180_000;

/** 降载重试前的退避：上游 5xx / 超时后立刻重打容易再撞同一波故障 */
const RETRY_BACKOFF_MS = 2_000;

/** 供测试替换的读取与整理实现；生产默认走 meegle 与当前模型 */
export interface CollectorDeps {
  readAuth: typeof readLarkAuthSnapshot;
  /**
   * 读飞书项目里与本人相关（负责 + 参与）、状态为「开始/进行中」的需求。
   * 入参是空间标识（simple_name / project_key），不是链接。
   */
  readProjectWorkItems: (projectKey: string) => Promise<ProjectWorkItem[]>;
  /**
   * 按工单 ID 复查已跟踪工单的当前状态（只读、不带关系/状态条件）。
   * 用来区分「上游状态变了」与「权限变化 / 查询失败」，不用来判断本地完成。
   */
  readTrackedProjectStates: (
    projectKey: string,
    targets: Array<{ typeKey: string; id: string }>,
  ) => Promise<TrackedProjectState[]>;
  /**
   * 整理：入参带上本次输出预算；返回正文与供应商结束原因（取不到就是 undefined）。
   * 结束原因用于区分「输出被截断」与「模型没按格式输出」，两者修复动作不同。
   * timeoutMs 只在降载重试时显式传入（180s），首次调用用默认值。
   * providerId / modelId 只在设置里配了「整理用模型」时出现（覆盖全局默认）。
   */
  extract: (
    prompt: string,
    options: {
      maxTokens: number;
      timeoutMs?: number;
      providerId?: string;
      modelId?: string;
    },
  ) => Promise<ExtractReply>;
  /**
   * 失败日志用的补全目标（供应商名 + 模型 id）；取不到返回 null，不影响落错。
   * 传 override 时必须是「实际使用的」那个目标，不能退回去报全局默认。
   */
  describeModel: (
    override?: WorkExtractModelSelection | null,
  ) => Promise<CompletionTargetSummary | null>;
  /**
   * 扫描本人参加的会议纪要（只作项目工单佐证）：
   * 默认 searchMinutes → fetchMinuteArtifacts，读取失败不拖垮项目收集。
   */
  readMeetingMinutes: (from: number, to: number) => Promise<RawMinutes[]>;
  /** 降载重试前的退避；测试替换成瞬时实现，不真等 2 秒 */
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps: CollectorDeps = {
  readAuth: readLarkAuthSnapshot,
  readProjectWorkItems: (projectKey) => readProjectWorkItems({ projectKey }),
  readTrackedProjectStates: (projectKey, targets) =>
    readTrackedProjectStates({ projectKey, targets }),
  extract: (prompt, options) =>
    completeOnceWithUsage(prompt, {
      maxTokens: options.maxTokens,
      // 降载重试会显式放宽超时（180s）；首次调用仍用默认 120s
      timeoutMs: options.timeoutMs ?? EXTRACT_TIMEOUT_MS,
      // 设置里配了「整理用模型」才覆盖全局默认；没配就不传，行为与改造前一致
      ...(options.providerId && options.modelId
        ? { providerId: options.providerId, modelId: options.modelId }
        : {}),
      // 固定 JSON 结构 + 只认最终正文（思考文本解析不了固定格式）
      jsonObject: true,
      finalTextOnly: true,
    }),
  describeModel: describeCompletionTarget,
  readMeetingMinutes: async (from, to) => {
    const found = await searchMinutes(from, to);
    if (!found.length) {
      return [];
    }
    return fetchMinuteArtifacts(found);
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** 输出预算下限：即便只要 1 条，太小的预算也会被推理过程吃光 */
const MIN_EXTRACT_TOKENS = 1200;
/** 输出预算上限：单条任务约 220 token（固定字段 + 中文标题/目标），再加 800 的 JSON 外壳 */
const MAX_EXTRACT_TOKENS = 8000;
/** 截断后重试的预算上限：1.5× 也不能无限放大 */
const MAX_EXTRACT_RETRY_TOKENS = 12_000;

/**
 * 单次整理的输出预算：按任务条数给足 JSON 空间。
 * 30 条 → 800 + 6600 = 7400；旧实现固定 2000，30 条的 JSON 必然被截断。
 */
export function extractTokenBudget(maxItems: number): number {
  const items = Number.isFinite(maxItems) ? Math.max(0, Math.floor(maxItems)) : 0;
  return Math.min(MAX_EXTRACT_TOKENS, Math.max(MIN_EXTRACT_TOKENS, 800 + items * 220));
}

/** 截断后的一次性重试预算：1.5×，最多 12000（只重试一次，不循环） */
export function extractRetryBudget(budget: number): number {
  return Math.min(MAX_EXTRACT_RETRY_TOKENS, Math.round(budget * 1.5));
}

/** 解析失败原因 → 落库原因码：界面与日志据此区分「没给 JSON」和「格式坏了」 */
const EXTRACT_ERROR_CODES: Record<"no_json" | "bad_json" | "missing_items", string> = {
  no_json: "extract_no_json",
  bad_json: "extract_bad_json",
  missing_items: "extract_missing_items",
};

/** 模型返回归一化：正文按字符串取；结束原因取不到就是 null（不伪造） */
function normalizeExtractReply(reply: ExtractReply): { text: string; finishReason: string | null } {
  return {
    text: typeof reply?.text === "string" ? reply.text : "",
    finishReason: reply?.finishReason ?? null,
  };
}

/** 整理调用失败的可判定分类码；落库形如 `extract_failed:timeout` */
export type ExtractFailureCode = "timeout" | `http_${number}` | "unknown";

export interface ExtractFailure {
  code: ExtractFailureCode;
  /** HTTP 状态码（能判定时）；超时与 unknown 为 null */
  status: number | null;
  /**
   * 超时/中止与上游 5xx 临时故障值得降载重试一次；
   * 4xx（含 429）不重试，避免把限流打得更狠。
   */
  retryable: boolean;
  /** 错误名（AbortError / TimeoutError / Error…），只进日志 */
  name: string;
  /** 脱敏并截断到 200 字符的 message，只进日志；不落库、不含正文与凭据 */
  detail: string;
}

/** 网络层超时的 error.code：只认这些明确表示「等超时」的值 */
const TIMEOUT_ERROR_CODES: ReadonlySet<string> = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
]);

/**
 * 值得降载重试一次的 HTTP 码：408/504 是超时语义，502/503 是上游网关/模型侧临时故障。
 * 状态码仍原样落在 `extract_failed:http_502`，只是允许再试一次。
 */
const RETRYABLE_HTTP_STATUS: ReadonlySet<number> = new Set([408, 502, 503, 504]);

function fieldOf(error: unknown, key: string): unknown {
  return error && typeof error === "object" ? (error as Record<string, unknown>)[key] : undefined;
}

function stringFieldOf(error: unknown, key: string): string {
  const value = fieldOf(error, key);
  return typeof value === "string" ? value : "";
}

function numberFieldOf(error: unknown, key: string): number | null {
  const value = fieldOf(error, key);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 分类整理调用抛出的错误。只用可判定的信号，不猜：
 *
 * - AbortError / TimeoutError / 超时文案 / timeout 类 code：本机定时器中止只有一种来源
 *   （model-api 用 AbortController + 定时器，到点后把错误换成「请求超时（N 秒）」），
 *   因此 AbortError 一律按超时处理，不另造 abort 分支。
 * - HTTP 状态码（status / statusCode / response.status）：结构化字段优先，其次 model-api
 *   兜底文案的 `HTTP <code>` 前缀；408/504 算超时。
 * - 其余一律 unknown：不根据中文文案猜供应商含义（429 之类靠状态码，不靠关键字）。
 *
 * detail 走现有 sanitizeOutbound（脱敏 + 截断），只用于日志。
 */
export function classifyExtractFailure(error: unknown): ExtractFailure {
  const name = error instanceof Error ? error.name : stringFieldOf(error, "name") || "Error";
  const errorCode = stringFieldOf(error, "code");
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : stringFieldOf(error, "message");
  const detail = sanitizeOutbound(message, 200);
  const structuredStatus =
    numberFieldOf(error, "status") ??
    numberFieldOf(error, "statusCode") ??
    numberFieldOf(fieldOf(error, "response"), "status");
  // model-api 在供应商没给可读消息时抛的就是 `HTTP 400` 这类兜底文案：状态码可判定，取前缀
  const messageStatus = (() => {
    const matched = /^HTTP (\d{3})\b/.exec(message.trim());
    return matched ? Number(matched[1]) : null;
  })();
  const status = structuredStatus ?? messageStatus;
  if (status !== null && status >= 400 && status <= 599) {
    return {
      code: `http_${status}`,
      status,
      retryable: RETRYABLE_HTTP_STATUS.has(status),
      name,
      detail,
    };
  }
  if (
    name === "TimeoutError" ||
    name === "AbortError" ||
    TIMEOUT_ERROR_CODES.has(errorCode) ||
    errorCode === "ABORT_ERR" ||
    /超时|timeout|timed out/i.test(message)
  ) {
    return { code: "timeout", status: null, retryable: true, name, detail };
  }
  return { code: "unknown", status: null, retryable: false, name, detail };
}

/** 失败日志的定位字段：第几次尝试、发出去多少材料、打的是哪个模型 */
interface ExtractFailureLogContext {
  attempt: number;
  materials: number;
  promptChars: number;
  target: CompletionTargetSummary | null;
}

/**
 * 只记错误名、状态码与脱敏后的 message，加上模型/体积定位字段；
 * 不记提示词、聊天正文、完整 URL 与凭据。
 */
function logExtractFailure(
  failure: ExtractFailure,
  phase: string,
  context: ExtractFailureLogContext,
): void {
  console.warn(
    `[work-integration] 整理调用失败 ${phase} attempt=${context.attempt}` +
      ` code=extract_failed:${failure.code} httpStatus=${failure.status ?? "none"}` +
      ` provider=${context.target?.providerName ?? "unknown"}` +
      ` model=${context.target?.modelId ?? "unknown"}` +
      ` materials=${context.materials} promptChars=${context.promptChars}` +
      ` name=${failure.name} detail=${failure.detail || "（空）"}`,
  );
}

/** 5xx 是上游网关/模型侧问题：本地无法自愈，给用户可执行的下一步 */
function logExtractFailureHint(failure: ExtractFailure): void {
  if (failure.status === null || failure.status < 500) {
    return;
  }
  console.warn(
    `[work-integration] 建议（extract_failed:${failure.code}）：上游网关/模型返回 ${failure.status}。` +
      "可换一个模型，或稍后重试。",
  );
}

/** 一次收集的材料：项目工单用于整理任务，会议纪要只作佐证 */
interface Materials {
  projectItems: RawProjectItem[];
  minutes: RawMinutes[];
}

/** 出境体积的实际值与条数：条数多时预算已前置换算，日志里核对不会被撑爆 */
function logPromptVolume(materials: { projectItems?: readonly unknown[] }, prompt: string, phase: string): void {
  const count = materials.projectItems?.length ?? 0;
  console.info(
    `[work-integration] 整理材料 ${phase} materials=${count}` +
      ` 出境预算=${outboundBudgetFor(count)} promptChars=${prompt.length}`,
  );
}

/** 降载重试只保留最新的这一比例材料 */
const DEGRADE_MATERIAL_RATIO = 0.4;

/**
 * 按时间倒序取最新的 ratio 比例，回填时保持原有相对顺序。
 *
 * 顺序很关键：prompt 编号 = 截取后数组的下标，落库映射（sourceRefsOf / projectOffset）
 * 也用这份数组算，两边一致才不会把任务来源挂错。
 */
function newestSubset<T>(list: readonly T[], atOf: (item: T) => number, ratio: number): T[] {
  if (list.length <= 1) {
    return [...list];
  }
  const keep = Math.max(1, Math.ceil(list.length * ratio));
  const order = list.map((item, index) => ({ index, at: atOf(item) }));
  // 新 → 旧；同一时刻按原顺序靠后的算更新
  order.sort((left, right) => right.at - left.at || right.index - left.index);
  const kept = new Set(order.slice(0, keep).map((entry) => entry.index));
  return list.filter((_, index) => kept.has(index));
}

/** 降载重试的材料集：需求按更新时间只留最新 40% */
function degradeMaterials(materials: Materials): Materials {
  return {
    ...materials,
    projectItems: newestSubset(
      materials.projectItems,
      (item) => item.updatedAt ?? 0,
      DEGRADE_MATERIAL_RATIO,
    ),
  };
}

let collecting = false;

export function isCollecting(): boolean {
  return collecting;
}

export interface CollectResult {
  ok: boolean;
  runId?: string;
  error?: string;
  itemsNew: number;
  itemsMerged: number;
  sources: WorkSourceStatus[];
}

/**
 * 项目来源的失败码（含旧的 project_unsupported）：本批只有项目来源，
 * 失败时整批要按失败记，不能写成「成功 0 条」。
 */
const PROJECT_FAILURE_CODES: ReadonlySet<string> = new Set([
  "project_unsupported",
  WORK_PROJECT_NOT_CONFIGURED,
  "meegle_cli_missing",
  "meegle_not_logged_in",
  "meegle_no_access",
  "meegle_cli_failed",
  "meegle_query_incomplete",
  "meegle_type_unresolved",
  "state_filter_unverified",
]);

/** 原因码可能是「码: 细节」（CLI 失败会带上简短细节），判定与提示只认冒号前的码 */
function reasonCodeOf(reason: string | null): string {
  return (reason ?? "").split(":")[0]?.trim() ?? "";
}

function isProjectFailure(status: WorkSourceStatus): boolean {
  return (
    status.id === "feishu_project" &&
    status.status !== "ok" &&
    status.status !== "skipped" &&
    PROJECT_FAILURE_CODES.has(reasonCodeOf(status.reason))
  );
}

/** 项目工单 → 提示词材料：只带结构化摘要，不回读正文 */
function toRawProjectItem(item: ProjectWorkItem, projectName: string | null): RawProjectItem {
  return {
    key: projectWorkItemKey(item),
    projectKey: item.projectKey,
    projectName,
    typeKey: item.typeKey,
    id: item.id,
    kind: item.kind,
    title: item.title,
    status: item.status,
    version: item.version ?? null,
    planVersion: item.planVersion ?? null,
    planDates: item.planDates ?? [],
    relation: relationLabel(item.relations),
    ownerSummary: item.ownerSummary,
    owners: item.owners ?? [],
    active: item.active === true,
    updatedAt: item.updatedAt,
    url: item.url,
  };
}

/** 项目工单 → 来源记录（确定性入库与模型整理共用同一份来源口径） */
function projectSourceOf(entry: RawProjectItem): {
  kind: "project";
  sourceId: string;
  sourceName: string;
  authorName: string | null;
  sentAt: number | null;
  excerpt: string;
  url: string;
} {
  const kindLabel = entry.kind === "defect" ? "缺陷" : entry.kind === "task" ? "任务" : "需求";
  return {
    kind: "project" as const,
    sourceId: entry.key,
    sourceName: `飞书项目·${kindLabel}·${entry.title}`,
    authorName: entry.ownerSummary,
    sentAt: entry.updatedAt,
    excerpt: sanitizeOutbound(
      `状态：${entry.status ?? "未知"}；类型：${kindLabel}；版本：${entry.version ?? "未知"}` +
        (entry.planVersion ? `；计划版本：${entry.planVersion}` : "") +
        (entry.planDates?.length
          ? `；约定日期：${entry.planDates.map((date) => `${date.label}=${(() => { const d = new Date(date.at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })()}`).join("、")}` : "") +
        (entry.owners?.length ? `；负责人：${entry.owners.map((owner) => owner.name).join("、")}` : entry.ownerSummary ? `；负责人：${entry.ownerSummary}` : "") +
        `；关联：${entry.relation}；链接：${entry.url}`,
      420,
    ),
    url: entry.url,
  };
}

/**
 * 确定性入库：本轮读到的每张飞书工单都落一条本地任务，不依赖模型是否返回。
 * 已删除墓碑不复活；人工状态/会话/目录不覆盖；模型后续只补充目标描述与分类。
 */
function ingestProjectItems(input: {
  ownerOpenId: string;
  items: ProjectWorkItem[];
  projectName: string | null;
  now: number;
}): { created: number; merged: number; skipped: number; changed: number } {
  let created = 0;
  let merged = 0;
  let skipped = 0;
  let changed = 0;
  for (const item of input.items) {
    const raw = toRawProjectItem(item, input.projectName);
    const source = projectSourceOf(raw);
    const dates = (item.planDates ?? []).map((entry) => ({
      label: entry.label,
      at: entry.at,
      source: entry.source,
    }));
    const planStartAt = dates.length ? Math.min(...dates.map((entry) => entry.at)) : null;
    const planEndAt = dates.length ? Math.max(...dates.map((entry) => entry.at)) : null;
    const result = ingestProjectWorkItem({
      ownerOpenId: input.ownerOpenId,
      key: raw.key,
      title: raw.title,
      projectKind: raw.kind,
      projectTypeName: raw.kind === "defect" ? "缺陷" : raw.kind === "task" ? "任务" : "需求",
      owners: raw.owners ?? (raw.ownerSummary ? raw.ownerSummary.split("、").map((name) => ({ key: null, name })) : []),
      ownerSelf: raw.relation.includes("负责"),
      status: raw.status,
      active: item.active === true || (item.active === undefined && isProjectItemActive(item)),
      version: raw.version,
      planVersion: raw.planVersion ?? null,
      planDates: dates,
      planStartAt,
      planEndAt,
      dueAt: planEndAt ?? planStartAt,
      dateSource: dates.length ? "schedule" : null,
      updatedAt: raw.updatedAt,
      projectName: input.projectName,
      url: raw.url,
      sourceName: source.sourceName,
      excerpt: source.excerpt,
      now: input.now,
    });
    if (result.skippedDeleted) {
      skipped += 1;
    } else if (result.created) {
      created += 1;
    } else {
      merged += 1;
      if (result.changed) changed += 1;
    }
  }
  return { created, merged, skipped, changed };
}

/**
 * 收集一次（手动与定时共用同一套检查）。
 *
 * 只读飞书项目工单（需求/缺陷/任务）产生任务；会议纪要只作佐证，
 * 文档只作推进材料，不读取群聊/私聊对话。
 * 未配置项目空间时直接返回 project_not_configured，不回落到其它来源。
 */
export async function collectNow(options: {
  trigger: "auto" | "manual";
  deps?: Partial<CollectorDeps>;
  onEvent?: (event: WorkCollectEvent) => void;
  /**
   * 显式收集窗口（历史参数）：项目是现状快照读取，窗口不再影响取数范围，
   * 只作为批记录里的 windowStart / windowEnd 保留。
   */
  window?: { start: number; end: number };
}): Promise<CollectResult> {
  if (collecting) {
    return { ok: false, error: "already_running", itemsNew: 0, itemsMerged: 0, sources: [] };
  }
  collecting = true;
  const deps: CollectorDeps = { ...defaultDeps, ...options.deps };
  const settings = readWorkIntegrationSettings();
  const projectKey = settings.projectKey ?? null;
  const now = Date.now();
  const windowStart = options.window?.start ?? now - settings.lookbackMinutes * 60_000;
  const windowEnd = options.window?.end ?? now;
  const emit = (event: Omit<WorkCollectEvent, "runId">) => options.onEvent?.({ runId: "", ...event });

  try {
    const auth = await deps.readAuth();
    if (!auth.available || !auth.userOpenId) {
      return {
        ok: false,
        error: "lark_not_logged_in",
        itemsNew: 0,
        itemsMerged: 0,
        sources: [],
      };
    }

    const runId = startRun({
      ownerOpenId: auth.userOpenId,
      trigger: options.trigger,
      windowStart,
      // 批记录里写实际读的窗口末（补收已取消，这里就是 now）
      windowEnd,
    });
    const emitRun = (event: Omit<WorkCollectEvent, "runId">) =>
      options.onEvent?.({ runId, ...event } as WorkCollectEvent);
    emitRun({ phase: "started" });

    const granted = new Set(auth.userScopes);
    const materials: Materials = { projectItems: [], minutes: [] };
    const sources: WorkSourceStatus[] = [];
    const failureCodes: string[] = [];
    let ingest = { created: 0, merged: 0, skipped: 0, changed: 0 };

    /**
     * 项目来源门禁：已选空间才真的发请求；只留旧链接（没迁移成空间）时如实报
     * project_unsupported，什么都没配时由下面先拦成 project_not_configured。
     */
    const gate = gateForSource("feishu_project", granted, {
      projectKey,
      projectUrl: settings.projectUrl,
    });
    /** 没有可用项目空间：整批失败，原因码可辨认，不冒充「成功 0 条」 */
    const failBeforeRead = (error: string, reason: string, hint: string | null) => {
      sources.push({
        id: "feishu_project",
        status: "failed",
        count: 0,
        reason,
        ...(hint ? { hint } : {}),
      });
      finishRun(runId, { ok: false, error, sources });
      emitRun({ phase: "error", detail: error });
      return { ok: false, runId, error, itemsNew: 0, itemsMerged: 0, sources };
    };

    if (!projectKey) {
      // 旧链接迁移不到空间 / 什么都没配：两种都明确报，不猜空间
      const legacy = Boolean(settings.projectUrl);
      const error = legacy ? "project_unsupported" : WORK_PROJECT_NOT_CONFIGURED;
      return failBeforeRead(error, reasonCodeOf(error), projectFailureHint(reasonCodeOf(error)));
    }
    if (!gate.ok) {
      // 理论上不会走到（有 projectKey 就放行）；留着防止门禁口径变化后静默放过
      return failBeforeRead(gate.reason, gate.reason, projectFailureHint(gate.reason));
    }

    emitRun({ phase: "fetching", detail: "feishu_project" });
    try {
      const items = await deps.readProjectWorkItems(projectKey);
      const projectName = settings.projectName ?? null;
      // 提示词编号 = 数组下标，而预算截断按「新的先留」：统一按更新时间倒序，
      // 材料太多时被截掉的是最旧的工单，编号与来源映射也一一对应。
      const newestFirst = [...items].sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
      materials.projectItems.push(...newestFirst.map((item) => toRawProjectItem(item, projectName)));
      sources.push({ id: "feishu_project", status: "ok", count: items.length, reason: null });
      // 先按结构化数据完整入库：模型是否返回不影响工单落库，模型漏项/失败只影响补充整理。
      ingest = ingestProjectItems({
        ownerOpenId: auth.userOpenId,
        items,
        projectName,
        now,
      });
      if (ingest.created || ingest.changed || ingest.skipped) {
        console.info(
          `[work-integration] 基础入库 created=${ingest.created} merged=${ingest.merged}` +
            ` changed=${ingest.changed} skipped=${ingest.skipped}`,
        );
      }
      // 上游状态同步：本轮读到的工单刷新快照；已跟踪但本轮没读到的按工单 ID 有界复查，
      // 以区分「状态变了」与「权限变化 / 查询失败」（复查失败不改快照，不冒充已完成）。
      const upstream = await syncProjectUpstream({
        ownerOpenId: auth.userOpenId,
        projectKey,
        seen: items,
        reread: (targets) => deps.readTrackedProjectStates(projectKey, targets),
      });
      if (upstream.deactivated || upstream.activated || upstream.error) {
        // 只记条数与原因码，不记标题与正文
        console.info(
          `[work-integration] 上游状态同步 checked=${upstream.checked}` +
            ` activated=${upstream.activated} deactivated=${upstream.deactivated}` +
            ` unreachable=${upstream.unreachable} error=${upstream.error ?? "none"}`,
        );
      }
    } catch (error) {
      const code = errorCodeOf(error);
      failureCodes.push(code);
      // 项目来源失败带上可执行提示（装 CLI / 登录 / 状态口径），界面不用自己维护映射
      const hint = projectFailureHint(reasonCodeOf(code));
      sources.push({
        id: "feishu_project",
        status: statusOfError(code),
        count: 0,
        reason: code,
        ...(hint ? { hint } : {}),
      });
    }

    // 会议纪要扫描：只扫描本人参加的会议，作为项目工单的佐证材料。
    // 缺 scope / 读取失败只记在本来源上，不影响项目工单收集与整理。
    const minutesGate = gateForSource("meeting_minutes", granted);
    if (!minutesGate.ok) {
      sources.push({
        id: "meeting_minutes",
        status: "skipped",
        count: 0,
        reason:
          minutesGate.reason === "scope_not_granted" && minutesGate.missing.length
            ? `scope_not_granted:${minutesGate.missing.join(",")}`
            : minutesGate.reason,
      });
    } else {
      try {
        const minutes = await deps.readMeetingMinutes(windowStart, windowEnd);
        materials.minutes = minutes;
        sources.push({ id: "meeting_minutes", status: "ok", count: minutes.length, reason: null });
      } catch (error) {
        const code = errorCodeOf(error);
        sources.push({
          id: "meeting_minutes",
          status: statusOfError(code),
          count: 0,
          reason: code,
        });
      }
    }

    // 项目读取失败且没有别的材料：整批失败（error 取失败码）
    if (!materials.projectItems.length && failureCodes.length) {
      const firstFailure = failureCodes[0] ?? "meegle_cli_failed";
      finishRun(runId, { ok: false, error: firstFailure, sources });
      emitRun({ phase: "error", detail: firstFailure });
      return { ok: false, runId, error: firstFailure, itemsNew: 0, itemsMerged: 0, sources };
    }

    // 项目读取未接通/口径未验证的原因码：本批若没有材料，不能记成「成功 0 条」
    const projectError = sources.find(isProjectFailure)?.reason ?? null;

    const persisted = await persistMaterials({
      runId,
      ownerOpenId: auth.userOpenId,
      selfName: auth.userName ?? null,
      settings,
      materials,
      sources,
      projectError,
      ingest,
      deps,
      emitRun,
    });
    return {
      ok: persisted.ok,
      runId,
      error: persisted.error,
      itemsNew: persisted.itemsNew,
      itemsMerged: persisted.itemsMerged,
      sources,
    };
  } catch (error) {
    const code = errorCodeOf(error);
    emit({ phase: "error", detail: code });
    return { ok: false, error: code, itemsNew: 0, itemsMerged: 0, sources: [] };
  } finally {
    collecting = false;
  }
}

/**
 * 材料 → 模型 → 落库。
 * 一条材料都没有时不调模型：这是「成功 0 条」，不是失败；
 * 但项目读取未接通时不能这么说（见 projectError）。
 */
async function persistMaterials(args: {
  runId: string;
  ownerOpenId: string;
  selfName: string | null;
  settings: WorkIntegrationSettings;
  materials: Materials;
  sources: WorkSourceStatus[];
  /** 项目读取失败的原因码（meegle_* / state_filter_unverified）；null 表示项目来源正常 */
  projectError: string | null;
  /** 确定性入库结果：模型失败时这些工单仍然保留 */
  ingest: { created: number; merged: number; skipped: number; changed: number };
  deps: CollectorDeps;
  emitRun: (event: Omit<WorkCollectEvent, "runId">) => void;
}): Promise<{ ok: boolean; error?: string; itemsNew: number; itemsMerged: number }> {
  const { runId, settings, materials, sources, projectError, ingest, deps, emitRun } = args;

  emitRun({
    phase: "extracting",
    stats: { minutes: 0, messages: 0, items: 0 },
  });

  // 查了但什么也没拿到：成功 0 条（不是失败），也不调模型；
  // 例外：项目来源没接通且本批没有任何材料 —— 不能报「成功 0 条」。
  if (!materials.projectItems.length) {
    if (projectError) {
      finishRun(runId, {
        ok: false,
        error: projectError,
        itemsNew: ingest.created,
        itemsMerged: ingest.merged,
        itemsSkipped: ingest.skipped,
        sources,
      });
      emitRun({ phase: "error", detail: projectError });
      return { ok: false, error: projectError, itemsNew: ingest.created, itemsMerged: ingest.merged };
    }
    finishRun(runId, {
      ok: true,
      messagesScanned: 0,
      itemsNew: 0,
      itemsMerged: 0,
      itemsSkipped: 0,
      sources,
    });
    emitRun({ phase: "done" });
    return { ok: true, itemsNew: 0, itemsMerged: 0 };
  }

  const buildInput = (source: Materials): ExtractInput => ({
    selfName: args.selfName,
    // 只整理飞书项目工单；会议纪要与文档只作佐证，不进入整理提示词
    projectItems: source.projectItems,
    maxItems: settings.maxItemsPerRun,
  });
  const budget = extractTokenBudget(settings.maxItemsPerRun);
  /** 设置里的「整理用模型」：非空时覆盖全局默认，空时行为与改造前一致（不传这两个字段） */
  const modelOverride: WorkExtractModelSelection | null = settings.extractModel ?? null;
  /** 整理调用参数：把覆盖值带到实际的 completeOnce 上（只传已配置的值，不塞 undefined） */
  const extractOptions = (options: { maxTokens: number; timeoutMs?: number }) =>
    modelOverride
      ? { ...options, providerId: modelOverride.providerId, modelId: modelOverride.modelId }
      : options;
  // input / prompt 跟着「实际发出去的那份材料」走：降载重试后编号与映射都用这一份
  let input = buildInput(materials);
  let prompt = buildExtractPrompt(input);
  logPromptVolume(input, prompt, "首次");
  /** 两次调用都失败时落库的原因码：`extract_failed:<code>` */
  const failExtract = (code: string) => {
    // 模型整理失败不清掉基础工单：本轮读到的工单已经入库（待确认，不自动推进）
    finishRun(runId, {
      ok: false,
      error: code,
      messagesScanned: 0,
      itemsNew: ingest.created,
      itemsMerged: ingest.merged,
      itemsSkipped: ingest.skipped,
      sources,
    });
    emitRun({ phase: "error", detail: code });
    return {
      ok: false as const,
      error: code,
      itemsNew: ingest.created,
      itemsMerged: ingest.merged,
    };
  };
  /** 降载重试成功时也要留住第一次的失败原因，便于解释「这次为什么少整理了一些」 */
  let degradedFrom: string | null = null;
  /** 失败日志的模型标识：只在失败时读一次库，取不到就记 unknown（不影响原因码） */
  const describeTarget = async (): Promise<CompletionTargetSummary | null> => {
    try {
      // 有覆盖时报覆盖值（实际使用的模型），不能退回去报全局默认
      return await deps.describeModel(modelOverride);
    } catch {
      return null;
    }
  };
  let reply: { text: string; finishReason: string | null };
  try {
    reply = normalizeExtractReply(await deps.extract(prompt, extractOptions({ maxTokens: budget })));
  } catch (error) {
    const first = classifyExtractFailure(error);
    logExtractFailure(first, "首次", {
      attempt: 1,
      materials: input.projectItems?.length ?? 0,
      promptChars: prompt.length,
      target: await describeTarget(),
    });
    if (!first.retryable) {
      // 4xx / 非临时性错误：降载重试不会改变结局，直接落错
      logExtractFailureHint(first);
      return failExtract(`extract_failed:${first.code}`);
    }
    // 超时 / 上游 5xx：先退避，再按「材料太多、模型读不完」降载重试一次（超时放宽到 180s）
    await deps.sleep(RETRY_BACKOFF_MS);
    input = buildInput(degradeMaterials(materials));
    prompt = buildExtractPrompt(input);
    logPromptVolume(input, prompt, "降载重试");
    degradedFrom = `extract_failed:${first.code}`;
    try {
      reply = normalizeExtractReply(
        await deps.extract(
          prompt,
          extractOptions({ maxTokens: budget, timeoutMs: DEGRADE_TIMEOUT_MS }),
        ),
      );
      console.info(`[work-integration] 降载重试成功（首次 ${degradedFrom}）`);
    } catch (retryError) {
      const second = classifyExtractFailure(retryError);
      logExtractFailure(second, "降载重试", {
        attempt: 2,
        materials: input.projectItems?.length ?? 0,
        promptChars: prompt.length,
        target: await describeTarget(),
      });
      logExtractFailureHint(second);
      // 只重试一次，不循环：材料已缩到 40% 仍失败，就是模型/供应商那边的问题
      return failExtract(`extract_failed:${second.code}`);
    }
  }

  let parsed = parseExtractResultStrict(reply.text, settings.maxItemsPerRun);
  // 疑似截断（括号没配平 / 结束原因是 length）：这是预算问题，不是模型没照格式写
  let truncated = parsed.status === "invalid" && looksTruncated(reply.text, reply.finishReason);
  let retryBudget: number | null = null;
  if (truncated) {
    // 有界重试：1.5× 预算、只此一次；重试本身失败就沿用第一次输出走抢救
    retryBudget = extractRetryBudget(budget);
    try {
      const retried = normalizeExtractReply(
        await deps.extract(prompt, extractOptions({ maxTokens: retryBudget })),
      );
      reply = retried;
      parsed = parseExtractResultStrict(retried.text, settings.maxItemsPerRun);
      truncated =
        truncated || (parsed.status === "invalid" && looksTruncated(retried.text, retried.finishReason));
    } catch {
      // 重试失败就沿用第一次输出：日志里仍记下用过的重试预算，便于判断是不是稳定的预算问题
    }
  }

  // 截断抢救：只保留 items 里已完整闭合的对象，能救多少算多少；救不到才整批失败
  let salvaged = 0;
  if (parsed.status === "invalid" && truncated) {
    const rescued = salvageTruncatedItems(reply.text, settings.maxItemsPerRun);
    if (rescued.length) {
      parsed = { status: "ok", drafts: rescued };
      salvaged = rescued.length;
    }
  }

  // 关键日志：只记长度 / 结束原因 / 抢救条数，不记正文、提示词与凭据
  console.info(
    `[work-integration] 整理输出 length=${reply.text.length} finishReason=${reply.finishReason ?? "unknown"}` +
      ` budget=${budget}${retryBudget === null ? "" : ` retryBudget=${retryBudget}`} salvaged=${salvaged}` +
      `${degradedFrom === null ? "" : ` degradedFrom=${degradedFrom}`}`,
  );

  if (parsed.status === "invalid") {
    // 截断优先报：同样解析失败，截断的修复动作是调预算，格式问题才是调提示词
    const error = truncated ? "extract_truncated" : EXTRACT_ERROR_CODES[parsed.reason];
    finishRun(runId, {
      ok: false,
      error,
      messagesScanned: 0,
      itemsNew: ingest.created,
      itemsMerged: ingest.merged,
      itemsSkipped: ingest.skipped,
      sources,
    });
    emitRun({ phase: "error", detail: error });
    return { ok: false, error, itemsNew: ingest.created, itemsMerged: ingest.merged };
  }
  const drafts = parsed.drafts;
  // 映射一律用「实际发出去的那份材料」：降载重试后编号从 0 重排，用同一份数组才不会错位
  const inputProjects = input.projectItems ?? [];
  const refs = sourceRefsOf(input);
  const created = ingest.created;
  const merged = ingest.merged;
  const skipped = ingest.skipped;
  const changed = ingest.changed;
  const baseCounts = { created, merged, skipped, changed };
  let enriched = 0;
  let enrichmentSkipped = 0;
  for (const draft of drafts) {
    const referenced = draft.sourceIndexes
      .map((index) => {
        const ref = refs[index];
        return ref?.kind === "project" ? inputProjects[ref.index] ?? null : null;
      })
      .filter((entry): entry is RawProjectItem => entry !== null);
    // 只接受唯一、有效的工单关联：越界/多工单混成一条都拒绝；模型漏填时只在标题唯一匹配时兜底
    let projectEntry: RawProjectItem | null = null;
    if (referenced.length === 1) {
      projectEntry = referenced[0]!;
    } else if (referenced.length === 0) {
      const sameTitle = inputProjects.filter((entry) => entry.title === draft.title);
      projectEntry =
        sameTitle.length === 1
          ? sameTitle[0]!
          : inputProjects.length === 1
            ? inputProjects[0]!
            : null;
    }
    if (!projectEntry) {
      enrichmentSkipped += 1;
      continue;
    }
    const itemId = findItemIdByProjectSource(args.ownerOpenId, projectEntry.key);
    if (!itemId) {
      enrichmentSkipped += 1;
      continue;
    }
    // 模型只补充非权威字段（目标描述 / 旧分类）并把「待整理」推进到待推进；
    // 标题、负责人、状态、版本、日期都保持飞书来源，人工状态不覆盖。
    const applied = applyProjectEnrichment({
      ownerOpenId: args.ownerOpenId,
      itemId,
      goal: draft.goal,
      kind: isWorkItemKind(draft.kind) ? draft.kind : null,
      intentClear: draft.intentClear === true,
    });
    if (applied) {
      enriched += 1;
    } else {
      enrichmentSkipped += 1;
    }
  }
  console.info(
    `[work-integration] 整理补充 enriched=${enriched} skipped=${enrichmentSkipped}` +
      ` baseCreated=${baseCounts.created} baseMerged=${baseCounts.merged}`,
  );

  if (changed) {
    // 只记条数：变更摘要已写进任务的 changeNote，日志里不放正文
    console.info(`[work-integration] 任务有变更 ${changed} 条`);
    emitRun({ phase: "saving", detail: `changed:${changed}` });
  }

  // 修复前落下的同源重复项在这里合一次（每次收集一次、幂等），
  // 否则老数据要等用户手动删；只记条数，不记正文。
  mergeDuplicateItems(args.ownerOpenId);

  // 会议纪要只作为已收集项目工单的佐证：按标题/工单号匹配，挂到已有任务来源上；
  // 不新建任务、不改任务状态，匹配不上任何工单的会议直接忽略。
  if (materials.minutes.length) {
    const targets = inputProjects
      .map((entry) => {
        const itemId = findItemIdByProjectSource(args.ownerOpenId, entry.key);
        return itemId ? { itemId, title: entry.title, workItemId: entry.id } : null;
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);
    const matches = matchMeetingsToItems(materials.minutes, targets);
    let attached = 0;
    for (const match of matches) {
      if (
        attachItemEvidence({
          ownerOpenId: args.ownerOpenId,
          itemId: match.itemId,
          source: match.source,
        })
      ) {
        attached += 1;
      }
    }
    if (attached > 0) {
      console.info(`[work-integration] 会议佐证挂载 ${attached} 条`);
    }
  }

  // 自动推进：只挑「来源含飞书项目工单」的未完成任务（历史来源任务不推进），
  // 每轮有上限；目录/归属/上游已结束等门禁在 advanceItem 里。
  if (settings.autoAdvance && settings.workspacePath) {
    const candidates = listAutoAdvanceCandidates(args.ownerOpenId, WORK_AUTO_ADVANCE_LIMIT);
    if (candidates.length) {
      emitRun({ phase: "advancing", detail: `${candidates.length}` });
      const { advanceItem } = await import("./advance");
      for (const candidate of candidates) {
        // 这里是「自动推进」而不是用户点某一条的「推进」：负责人/意图不明的条目仍不接手
        await advanceItem({ ownerOpenId: args.ownerOpenId, itemId: candidate.id, trigger: "auto" });
      }
    }
  }

  emitRun({
    phase: "saving",
    stats: { minutes: 0, messages: 0, items: created },
  });
  finishRun(runId, {
    ok: true,
    messagesScanned: 0,
    itemsNew: created,
    itemsMerged: merged,
    itemsSkipped: skipped,
    // 成功批次也可能带原因码（只作诊断，不影响 ok）：
    // 降载重试成功 → 记下第一次的失败码；截断抢救成功 → 记下抢救原因码
    error: degradedFrom ?? (salvaged ? "extract_truncated_salvaged" : null),
    sources,
  });
  emitRun({ phase: "done" });
  return { ok: true, itemsNew: created, itemsMerged: merged };
}
