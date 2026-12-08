import type {
  WorkCollectEvent,
  WorkDocSource,
  WorkExtractModelSelection,
  WorkIntegrationSettings,
  WorkSourceId,
  WorkSourceStatus,
} from "@zen/shared";
import { ignoreMatchKeyOf } from "@zen/shared";

import { readLarkAuthSnapshot } from "../lark/auth";
import {
  fetchMinuteArtifacts,
  readFeishuDoc,
  searchDms as searchDmsViaCli,
  searchGroupMentions as searchGroupMentionsViaCli,
  searchMinutes as searchMinutesViaCli,
  SOURCE_UNSUPPORTED,
} from "../lark/read";
import { displayNameOf, UNKNOWN_DM_NAME, UNKNOWN_GROUP_NAME } from "../lark/source-name";
import type { FeishuDoc } from "../lark/read";
import { gateForSource } from "../lark/scopes";
import { completeOnceWithUsage, describeCompletionTarget } from "../model-api";
import type { CompletionTargetSummary } from "../model-api";
import {
  buildExtractPrompt,
  looksTruncated,
  outboundBudgetFor,
  parseExtractResultStrict,
  recallAliasOf,
  salvageTruncatedItems,
  sanitizeOutbound,
  sourceRefsOf,
} from "./extract";
import type {
  ExtractInput,
  ExtractReply,
  RawLink,
  RawMessage,
  RawMinutes,
  RawProjectItem,
} from "./extract";
import {
  projectFailureHint,
  projectWorkItemKey,
  readProjectWorkItems,
  readTrackedProjectStates,
  relationLabel,
} from "./project";
import type { ProjectWorkItem, TrackedProjectState } from "./project";
import { markDocSourceScanned, readWorkIntegrationSettings } from "./settings";
import { syncProjectUpstream } from "./upstream";
import {
  errorCodeOf,
  readDocSource,
  selectDueDocSources,
  statusOfError,
} from "./sources";
import type { LinkOutcome } from "./sources";
import {
  finishRun,
  listAutoAdvanceCandidates,
  mergeDuplicateItems,
  recallItemsForContext,
  startRun,
  upsertItem,
  WORK_AUTO_ADVANCE_LIMIT,
} from "./store";

/** 首次整理的超时：推理模型整理上百条材料时 120s 常不够，但先按这个值试 */
const EXTRACT_TIMEOUT_MS = 120_000;

/** 降载重试的超时：材料缩到 40% 后重试一次，给更长余量（不无限放大，只此一次） */
const DEGRADE_TIMEOUT_MS = 180_000;

/** 降载重试前的退避：上游 5xx / 超时后立刻重打容易再撞同一波故障 */
const RETRY_BACKOFF_MS = 2_000;

/** 供测试替换的读取与整理实现；生产默认走 lark-cli / meegle 与当前模型 */
export interface CollectorDeps {
  readAuth: typeof readLarkAuthSnapshot;
  /** 群里明确 @ 我的消息 */
  searchGroupMentions: (from: number, to: number) => Promise<RawMessage[]>;
  /** 别人发给我的私聊（本机 open_id 用于剔除自己发出的） */
  searchDms: (selfOpenId: string, from: number, to: number) => Promise<RawMessage[]>;
  searchMinutes: (
    from: number,
    to: number,
  ) => Promise<Array<{ minuteToken: string; title: string; startedAt: number }>>;
  fetchMinuteArtifacts: typeof fetchMinuteArtifacts;
  /** 读文档来源里的飞书文档 / 知识库正文 */
  readFeishuDoc: (url: string) => Promise<FeishuDoc>;
  /**
   * 读飞书项目里与本人相关（负责 + 参与）、未关闭/未完成的需求与缺陷。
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
  /** 降载重试前的退避；测试替换成瞬时实现，不真等 2 秒 */
  sleep: (ms: number) => Promise<void>;
}

const defaultDeps: CollectorDeps = {
  readAuth: readLarkAuthSnapshot,
  searchGroupMentions: searchGroupMentionsViaCli,
  searchDms: searchDmsViaCli,
  searchMinutes: searchMinutesViaCli,
  fetchMinuteArtifacts,
  readFeishuDoc,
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
      "可换一个模型、稍后重试，或缩小回溯窗口后重新收集。",
  );
}

/** 一次收集的原始材料：消息、纪要、文档正文、项目工单 */
interface Materials {
  messages: RawMessage[];
  minutes: RawMinutes[];
  links: RawLink[];
  projectItems: RawProjectItem[];
}

/**
 * 只用于数条数的结构：素材集（Materials）与拼装后的入参（ExtractInput）都满足，
 * 降载重试前后的体积日志才能用同一个函数算。
 */
interface MaterialCounts {
  messages: readonly unknown[];
  minutes: readonly unknown[];
  links?: readonly unknown[];
  projectItems?: readonly unknown[];
}

function materialCountOf(materials: MaterialCounts): number {
  return (
    materials.messages.length +
    materials.minutes.length +
    (materials.links?.length ?? 0) +
    (materials.projectItems?.length ?? 0)
  );
}

/** 出境体积的实际值与条数：条数多时预算已前置换算，日志里核对不会被撑爆 */
function logPromptVolume(materials: MaterialCounts, prompt: string, phase: string): void {
  const count = materialCountOf(materials);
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
 * 顺序很关键：prompt 编号 = 截取后数组的下标，落库映射（sourceRefsOf / linkOffset /
 * projectOffset）也用这份数组算，两边一致才不会把任务来源挂错。
 */
function newestSubset<T>(list: readonly T[], atOf: (item: T) => number, ratio: number): T[] {
  if (list.length <= 1) {
    return [...list];
  }
  const keep = Math.max(1, Math.ceil(list.length * ratio));
  const order = list.map((item, index) => ({ index, at: atOf(item) }));
  // 新 → 旧；同一时刻按原顺序靠后的算更新（链接/工单的 at 相同，取后配置的那条）
  order.sort((left, right) => right.at - left.at || right.index - left.index);
  const kept = new Set(order.slice(0, keep).map((entry) => entry.index));
  return list.filter((_, index) => kept.has(index));
}

/** 降载重试的材料集：每类只留最新 40%（消息按发送时间、纪要按开始时间、链接/工单按配置顺序靠后） */
function degradeMaterials(materials: Materials): Materials {
  return {
    messages: newestSubset(materials.messages, (item) => item.sentAt, DEGRADE_MATERIAL_RATIO),
    minutes: newestSubset(materials.minutes, (item) => item.startedAt, DEGRADE_MATERIAL_RATIO),
    links: newestSubset(materials.links, () => Number.MAX_SAFE_INTEGER, DEGRADE_MATERIAL_RATIO),
    projectItems: newestSubset(
      materials.projectItems,
      (item) => item.updatedAt ?? 0,
      DEGRADE_MATERIAL_RATIO,
    ),
  };
}

/**
 * 来源名：私聊「私聊·李四」/ 群聊「项目群」。
 * 名字缺失或本身就是 ID（oc_/ou_）时显式写「未知…」：界面与提示词里都不出现 ID。
 */
export function chatSourceNameOf(message: Pick<RawMessage, "sourceKind" | "chatName">): string {
  const name =
    displayNameOf(message.chatName) ??
    (message.sourceKind === "dm" ? UNKNOWN_DM_NAME : UNKNOWN_GROUP_NAME);
  return message.sourceKind === "dm" ? `私聊·${name}` : name;
}

/** 设置里的忽略项 → 匹配键集合（大小写与空白折叠；非字符串、空值跳过） */
export function ignoreKeysOf(sources: readonly string[] | undefined): Set<string> {
  const keys = new Set<string>();
  for (const source of sources ?? []) {
    if (typeof source !== "string") {
      continue;
    }
    const key = ignoreMatchKeyOf(source);
    if (key) {
      keys.add(key);
    }
  }
  return keys;
}

/**
 * 忽略项命中：会话名 / 应用名 / 机器人名任一对上就丢掉这条材料（大小写、空格不敏感）。
 * 只作用于「发给模型之前」，已有任务一条都不删。
 */
export function isIgnoredMessage(
  message: Pick<RawMessage, "chatName" | "senderName">,
  ignoreKeys: ReadonlySet<string>,
): boolean {
  if (!ignoreKeys.size) {
    return false;
  }
  return [message.chatName, message.senderName].some((name) => {
    const key = typeof name === "string" ? ignoreMatchKeyOf(name) : "";
    return key !== "" && ignoreKeys.has(key);
  });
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

/** 一个来源都没查成：不调模型，批记录里说明原因 */
const NO_SOURCE_ERROR = "no_granted_source";

/**
 * 项目来源的失败码（含旧的 project_unsupported）：本批只有项目来源且失败时，
 * 整批要按失败记，不能写成「成功 0 条」。
 */
const PROJECT_FAILURE_CODES: ReadonlySet<string> = new Set([
  "project_unsupported",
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
    relation: relationLabel(item.relations),
    ownerSummary: item.ownerSummary,
    updatedAt: item.updatedAt,
    url: item.url,
  };
}

/**
 * 收集一次（手动与定时共用同一套检查）。
 *
 * 权限口径：只使用当前账号已授权的 scope（见 lark/scopes.ts），不申请新授权、不切换身份；
 * 平台侧是否免审不在本门禁结论范围内。缺 scope 或能力未验证的来源在发请求**之前**
 * 就被跳过，不换 bot 身份、不遍历整群。
 * 单个来源不可用不阻断其它合规来源；全部跳过时不调用模型。
 */
export async function collectNow(options: {
  trigger: "auto" | "manual";
  deps?: Partial<CollectorDeps>;
  onEvent?: (event: WorkCollectEvent) => void;
  /**
   * 显式收集窗口（停查补收分段用）；不传就是「回看 lookbackMinutes 到现在」。
   * 消息/纪要按这个窗口读；文档来源仍按自己的到期时间读（与窗口无关）。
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
      // 批记录里写实际读的窗口末（补收分段时早于 now）
      windowEnd,
    });
    const emitRun = (event: Omit<WorkCollectEvent, "runId">) =>
      options.onEvent?.({ runId, ...event } as WorkCollectEvent);
    emitRun({ phase: "started" });

    const granted = new Set(auth.userScopes);
    const materials: Materials = { messages: [], minutes: [], links: [], projectItems: [] };
    const messages = materials.messages;
    const minutes = materials.minutes;
    const sources: WorkSourceStatus[] = [];
    const failureCodes: string[] = [];

    /** 只在 gate 通过后才真的发请求；gate 不通过时调用数为 0 */
    const runSource = async (
      id: WorkSourceId,
      fetch: () => Promise<number>,
    ): Promise<void> => {
      const gate = gateForSource(id, granted, {
        projectKey,
        projectUrl: settings.projectUrl,
      });
      if (!gate.ok) {
        // 缺哪些 scope 一并带上，界面才说得清「缺 search:message」而不是只写「已跳过」
        const reason = gate.missing.length
          ? `${gate.reason}:${gate.missing.join(",")}`
          : gate.reason;
        // 项目来源被挡下时同样给可执行提示（旧链接没迁移成空间等情况）
        const hint = id === "feishu_project" ? projectFailureHint(reason) : null;
        // 只配了旧链接（还没解析成空间）属于「配置了但读不了」：记 failed 而不是 skipped，
        // 否则本批看起来像「成功 0 条」，用户会以为项目里真的没有待办。
        const status: WorkSourceStatus["status"] =
          id === "feishu_project" && reason === "project_unsupported" ? "failed" : "skipped";
        sources.push({ id, status, count: 0, reason, ...(hint ? { hint } : {}) });
        return;
      }
      emitRun({ phase: "fetching", detail: id });
      try {
        const count = await fetch();
        sources.push({ id, status: "ok", count, reason: null });
      } catch (error) {
        const code = errorCodeOf(error);
        failureCodes.push(code);
        // 项目来源失败带上可执行提示（装 CLI / 登录 / 状态口径），界面不用自己维护映射
        const hint = id === "feishu_project" ? projectFailureHint(reasonCodeOf(code)) : null;
        // 权限/登录类才算 denied；超时、CLI 失败等只是「读取失败」，不能引导用户去查权限
        sources.push({
          id,
          status: statusOfError(code),
          count: 0,
          reason: code,
          ...(hint ? { hint } : {}),
        });
      }
    };

    await runSource("group_mention", async () => {
      const found = await deps.searchGroupMentions(windowStart, windowEnd);
      messages.push(...found);
      return found.length;
    });

    await runSource("dm", async () => {
      const found = await deps.searchDms(auth.userOpenId!, windowStart, windowEnd);
      messages.push(...found);
      return found.length;
    });

    // 忽略项：应用/机器人推送在发给模型之前就丢掉（历史任务不动，不删飞书消息）。
    const ignoreKeys = ignoreKeysOf(settings.ignoreSources);
    if (ignoreKeys.size) {
      const kept = messages.filter((message) => !isIgnoredMessage(message, ignoreKeys));
      const dropped = messages.length - kept.length;
      if (dropped) {
        // 只记条数，不记会话名与正文
        console.info(`[work-integration] 忽略项命中，跳过 ${dropped} 条消息`);
        messages.length = 0;
        messages.push(...kept);
      }
    }

    await runSource("meeting_minutes", async () => {
      const found = await deps.searchMinutes(windowStart, windowEnd);
      const artifacts = await deps.fetchMinuteArtifacts(found);
      minutes.push(...artifacts);
      return artifacts.length;
    });

    // 飞书项目：只配了旧链接（还没迁移成 projectKey）时 gate 会跳过并说明原因；
    // 配了 projectKey 才真的读，读到的每条工单作为一条材料进入整理。
    await runSource("feishu_project", async () => {
      if (!projectKey) {
        return 0;
      }
      const items = await deps.readProjectWorkItems(projectKey);
      const projectName = settings.projectName ?? null;
      materials.projectItems.push(...items.map((item) => toRawProjectItem(item, projectName)));
      // 上游状态同步：本轮读到的工单刷新快照；已跟踪但本轮没读到的按工单 ID 有界复查，
      // 以区分「状态变了」与「权限变化 / 查询失败」（复查失败不改快照，不冒充已完成）。
      const upstream = await syncProjectUpstream({
        ownerOpenId: auth.userOpenId ?? "",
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
      return items.length;
    });

    // 内置来源的结局先定格：文档来源的失败只体现在各自那一行，
    // 不能把整批改判成失败（否则每次定时收集都会多一条红色错误）。
    const builtinStatuses = [...sources];

    // 文档来源：按各自间隔判断到期，逐条读飞书文档 / 知识库正文。
    // 单条失败不阻塞其它来源，也不删除任何飞书消息。
    const dueDocs = selectDueDocSources(settings.docSources, now, {
      force: options.trigger === "manual",
    });
    const linkOutcomes = await scanLinks(dueDocs, deps.readFeishuDoc, emitRun, now);
    for (const outcome of linkOutcomes) {
      sources.push(outcome.status);
      if (outcome.material) {
        materials.links.push(outcome.material);
      } else if (outcome.status.status !== "ok") {
        failureCodes.push(outcome.status.reason ?? "unknown");
      }
    }

    // 「查过」= 真的发过请求；成功 0 条也算查过，被拒/失败不算成功。
    // 文档来源一并计入：只配了文档时不能误判成「一个来源都没查」。
    const allStatuses = [...builtinStatuses, ...linkOutcomes.map((outcome) => outcome.status)];
    const queried = allStatuses.filter((source) => source.status !== "skipped");
    const succeeded = allStatuses.filter((source) => source.status === "ok");
    // 本批实际覆盖的会话数（群聊/私聊按 chat_id 去重）；消息为空时就是 0
    const chatCount = new Set(messages.map((message) => message.chatId)).size;
    // 项目读取未接通/口径未验证时的原因码：本批若没有其它可用材料，不能记成「成功 0 条」
    const projectError = sources.find(isProjectFailure)?.reason ?? null;

    // 所有来源都被挡下：明确说明，绝不调模型，也不假装「成功 0 条」
    if (!queried.length) {
      finishRun(runId, { ok: false, error: NO_SOURCE_ERROR, sources });
      emitRun({ phase: "error", detail: NO_SOURCE_ERROR });
      return { ok: false, runId, error: NO_SOURCE_ERROR, itemsNew: 0, itemsMerged: 0, sources };
    }

    // 查了但一个都没查成：整批失败，error 取第一个失败码；每处错在哪只记在 sources 里
    if (!succeeded.length) {
      const firstFailure = failureCodes[0] ?? "lark_cli_failed";
      finishRun(runId, { ok: false, error: firstFailure, sources, chatCount });
      emitRun({ phase: "error", detail: firstFailure });
      return { ok: false, runId, error: firstFailure, itemsNew: 0, itemsMerged: 0, sources };
    }

    const persisted = await persistMaterials({
      runId,
      ownerOpenId: auth.userOpenId,
      selfName: auth.userName ?? null,
      settings,
      materials,
      sources,
      projectError,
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
 * 逐条读取到期文档。单条失败只记自己那一行，不抛给整批；
 * 成功与失败都写 lastScannedAt，否则失败来源会每轮重扫、成功来源会重复扫。
 */
async function scanLinks(
  due: WorkDocSource[],
  readDoc: CollectorDeps["readFeishuDoc"],
  emitRun: (event: Omit<WorkCollectEvent, "runId">) => void,
  now: number,
): Promise<LinkOutcome[]> {
  // 同一链接同一轮只读一次：多个来源填了同一个 URL 时不重复打 CLI
  const pending = new Map<string, Promise<FeishuDoc>>();
  const readOnce = (url: string): Promise<FeishuDoc> => {
    const cached = pending.get(url);
    if (cached) {
      return cached;
    }
    const started = readDoc(url);
    pending.set(url, started);
    return started;
  };
  const outcomes: LinkOutcome[] = [];
  for (const source of due) {
    emitRun({ phase: "fetching", detail: `link:${source.id}` });
    outcomes.push(await readDocSource(source, readOnce));
    markDocSourceScanned(source.id, now);
  }
  return outcomes;
}

/**
 * 材料 → 模型 → 落库（collectNow 与只扫文档来源的 scanDocSources 共用）。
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
  /** 项目读取失败的原因码（meegle_* / state_filter_unverified）；null 表示项目来源正常或未配置 */
  projectError: string | null;
  deps: CollectorDeps;
  emitRun: (event: Omit<WorkCollectEvent, "runId">) => void;
}): Promise<{ ok: boolean; error?: string; itemsNew: number; itemsMerged: number }> {
  const { runId, settings, materials, sources, projectError, deps, emitRun } = args;
  const { messages, minutes } = materials;
  const chatCount = new Set(messages.map((message) => message.chatId)).size;

  emitRun({
    phase: "extracting",
    stats: { minutes: minutes.length, messages: messages.length, items: 0 },
  });

  // 查了但什么也没拿到：成功 0 条（不是失败），也不调模型；
  // 部分来源的失败只体现在 sources，不能写成批级 error。
  // 例外：项目来源没接通且本批没有任何材料 —— 不能报「成功 0 条」。
  if (!materialCountOf(materials)) {
    if (projectError) {
      finishRun(runId, {
        ok: false,
        error: projectError,
        chatCount,
        sources,
      });
      emitRun({ phase: "error", detail: projectError });
      return { ok: false, error: projectError, itemsNew: 0, itemsMerged: 0 };
    }
    finishRun(runId, {
      ok: true,
      chatCount,
      minutesCount: 0,
      messagesScanned: 0,
      sources,
    });
    emitRun({ phase: "done" });
    return { ok: true, itemsNew: 0, itemsMerged: 0 };
  }

  // 跨轮关联：先按「同会话 + 同发送者」召回少量已有任务，作为只读上下文交给模型。
  // 只召回当前账号、未删除未完成的任务（已完成/已删除的事再来一次要新建）。
  const recall = recallItemsForContext({
    ownerOpenId: args.ownerOpenId,
    chats: messages.map((message) => ({
      chatName: chatSourceNameOf(message),
      senderName: message.senderName,
    })),
  });
  /** 编号 → 真实 id：模型只能回这些编号，编造/越权的一律按新任务处理 */
  const recallIdsByAlias = new Map<string, string>(
    recall.map((entry, index) => [recallAliasOf(index), entry.id]),
  );
  const buildInput = (source: Materials): ExtractInput => ({
    selfName: args.selfName,
    messages: source.messages,
    minutes: source.minutes,
    links: source.links,
    projectItems: source.projectItems,
    existingItems: recall,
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
    finishRun(runId, {
      ok: false,
      error: code,
      chatCount,
      minutesCount: minutes.length,
      messagesScanned: messages.length,
      sources,
    });
    emitRun({ phase: "error", detail: code });
    return { ok: false as const, error: code, itemsNew: 0, itemsMerged: 0 };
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
      materials: materialCountOf(input),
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
        materials: materialCountOf(input),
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
      truncated = truncated || (parsed.status === "invalid" && looksTruncated(retried.text, retried.finishReason));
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
      chatCount,
      minutesCount: minutes.length,
      messagesScanned: messages.length,
      sources,
    });
    emitRun({ phase: "error", detail: error });
    return { ok: false, error, itemsNew: 0, itemsMerged: 0 };
  }
  const drafts = parsed.drafts;
  // 映射一律用「实际发出去的那份材料」：降载重试后编号从 0 重排，用同一份数组才不会错位
  const inputMessages = input.messages;
  const inputMinutes = input.minutes;
  const inputLinks = input.links ?? [];
  const inputProjects = input.projectItems ?? [];
  const refs = sourceRefsOf(input);
  // 文档来源的 count 记「本条文档贡献了几条任务」：读到内容但没提取出任务 → 0，不是失败
  const linkCounts = new Map<string, number>();
  const linkOffset = inputMessages.length + inputMinutes.length;
  // 项目材料排在链接之后，下标与 buildExtractPrompt 的编号顺序一致
  const projectOffset = linkOffset + inputLinks.length;
  for (const draft of drafts) {
    for (const index of draft.sourceIndexes) {
      const ref = refs[index];
      const link = ref?.kind === "link" ? inputLinks[ref.index - linkOffset] : undefined;
      if (link) {
        linkCounts.set(link.sourceId, (linkCounts.get(link.sourceId) ?? 0) + 1);
      }
    }
  }
  for (const status of sources) {
    if (status.status === "ok" && status.id.startsWith("link:")) {
      status.count = linkCounts.get(status.id.slice("link:".length)) ?? 0;
    }
  }
  let created = 0;
  let merged = 0;
  let changed = 0;
  let skipped = 0;
  for (const draft of drafts) {
    const draftSources = draft.sourceIndexes
      .map((index) => {
        const ref = refs[index];
        if (!ref) {
          return null;
        }
        if (ref.kind === "chat") {
          const message = inputMessages[ref.index];
          if (!message) {
            return null;
          }
          return {
            kind: "chat" as const,
            sourceId: message.messageId,
            // 来源名区分「群 @我」与「私聊」
            sourceName: chatSourceNameOf(message),
            authorName: message.senderName,
            sentAt: message.sentAt,
            excerpt: sanitizeOutbound(message.text, 200),
            url: null,
          };
        }
        // 文档来源：留住文档地址与标题，推进时才能回读原文（不把整篇正文落库）
        if (ref.kind === "link") {
          const link = inputLinks[ref.index - linkOffset];
          if (!link) {
            return null;
          }
          return {
            kind: "link" as const,
            sourceId: link.url,
            sourceName: `文档·${link.title}`,
            authorName: null,
            sentAt: null,
            excerpt: sanitizeOutbound(link.content, 200),
            url: link.url,
          };
        }
        // 项目工单：只留标题/状态/类型/关联/链接，推进时带的就是这些（不回读正文）
        if (ref.kind === "project") {
          const entry = inputProjects[ref.index - projectOffset];
          if (!entry) {
            return null;
          }
          const kindLabel = entry.kind === "defect" ? "缺陷" : "需求";
          return {
            kind: "project" as const,
            sourceId: entry.key,
            sourceName: `飞书项目·${kindLabel}·${entry.title}`,
            authorName: entry.ownerSummary,
            sentAt: entry.updatedAt,
            excerpt: sanitizeOutbound(
              `状态：${entry.status ?? "未知"}；类型：${kindLabel}；关联：${entry.relation}；链接：${entry.url}`,
              200,
            ),
            url: entry.url,
          };
        }
        const entry = inputMinutes[ref.index - inputMessages.length];
        return entry
          ? {
              kind: "minutes" as const,
              sourceId: entry.minuteToken,
              sourceName: `会议纪要·${entry.title}`,
              authorName: entry.ownerName,
              sentAt: entry.startedAt,
              excerpt: sanitizeOutbound(entry.summary, 200),
              url: null,
            }
          : null;
      })
      .filter((source): source is NonNullable<typeof source> => source !== null);
    // 关联编号必须是本轮召回过的：越权、伪造、已失效的编号一律按新任务落库
    const relatedItemId = draft.relatedItemId
      ? (recallIdsByAlias.get(draft.relatedItemId) ?? null)
      : null;
    // 项目工单：把本轮读到的状态一并落库（只作快照，不代表本地完成）
    const projectRef = draft.sourceIndexes
      .map((index) => refs[index])
      .find((ref) => ref?.kind === "project");
    const projectEntry = projectRef
      ? inputProjects[projectRef.index - projectOffset]
      : undefined;
    const result = upsertItem({
      ownerOpenId: args.ownerOpenId,
      draft: relatedItemId
        ? { ...draft, relatedItemId }
        : { ...draft, relatedItemId: null, relation: "new" as const },
      sources: draftSources,
      selfName: args.selfName,
      ...(projectEntry
        ? { upstream: { status: projectEntry.status, active: true } }
        : {}),
    });
    if (result.skippedDeleted) {
      // 命中已删除项的墓碑：不恢复、不重建，单独计数方便解释「为什么这条没回来」
      skipped += 1;
    } else if (result.created) {
      created += 1;
    } else {
      merged += 1;
      if (result.changed) {
        changed += 1;
      }
    }
  }

  if (changed) {
    // 只记条数：变更摘要已写进任务的 changeNote，日志里不放正文
    console.info(`[work-integration] 任务有变更 ${changed} 条`);
    emitRun({ phase: "saving", detail: `changed:${changed}` });
  }

  // 修复前落下的同源重复项在这里合一次（每次收集一次、幂等），
  // 否则老数据要等用户手动删；只记条数，不记正文。
  mergeDuplicateItems(args.ownerOpenId);

  // 自动推进：覆盖**所有**满足条件的未完成任务（不只本轮新建），每轮有上限；
  // 只在用户明确开启 + 目录已授权时执行；目录/归属/上游已结束等门禁在 advanceItem 里。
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
    stats: { minutes: minutes.length, messages: messages.length, items: created },
  });
  finishRun(runId, {
    ok: true,
    chatCount,
    minutesCount: minutes.length,
    messagesScanned: messages.length,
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

/**
 * 只扫文档来源（定时器用）：内置来源仍按全局 intervalMinutes 走 collectNow，
 * 每条文档按自己的 intervalMinutes 到期即可单独触发，互不拖慢。
 *
 * 没有到期来源时不写收集记录（避免空记录噪声）；有到期来源时如实记录每条结局，
 * 单条失败不阻塞其它来源；读到正文后与 collectNow 共用同一套提取与落库。
 */
export async function scanDocSources(options: {
  trigger: "auto" | "manual";
  now?: number;
  deps?: Partial<CollectorDeps>;
  onEvent?: (event: WorkCollectEvent) => void;
}): Promise<{ ok: boolean; scanned: number; sources: WorkSourceStatus[] }> {
  if (collecting) {
    return { ok: false, scanned: 0, sources: [] };
  }
  collecting = true;
  const deps: CollectorDeps = { ...defaultDeps, ...options.deps };
  const settings = readWorkIntegrationSettings();
  const now = options.now ?? Date.now();
  try {
    const auth = await readLarkAuthSnapshot();
    if (!auth.available || !auth.userOpenId) {
      return { ok: false, scanned: 0, sources: [] };
    }
    const due = selectDueDocSources(settings.docSources, now, {
      force: options.trigger === "manual",
    });
    if (!due.length) {
      return { ok: true, scanned: 0, sources: [] };
    }
    const runId = startRun({
      ownerOpenId: auth.userOpenId,
      trigger: options.trigger,
      windowStart: now,
      windowEnd: now,
    });
    const emitRun = (event: Omit<WorkCollectEvent, "runId">) =>
      options.onEvent?.({ runId, ...event } as WorkCollectEvent);
    emitRun({ phase: "started" });

    const outcomes = await scanLinks(due, deps.readFeishuDoc, emitRun, now);
    const sources = outcomes.map((outcome) => outcome.status);
    // 一条都没读成：整批失败，原因取第一条失败来源（可能是权限、CLI 或类型不支持）
    if (!sources.some((source) => source.status === "ok")) {
      const firstFailure = sources.find((source) => source.reason)?.reason ?? SOURCE_UNSUPPORTED;
      finishRun(runId, { ok: false, error: firstFailure, sources });
      emitRun({ phase: "error", detail: firstFailure });
      return { ok: false, scanned: sources.length, sources };
    }

    const persisted = await persistMaterials({
      runId,
      ownerOpenId: auth.userOpenId,
      selfName: auth.userName ?? null,
      settings,
      materials: {
        messages: [],
        minutes: [],
        links: outcomes.flatMap((outcome) => (outcome.material ? [outcome.material] : [])),
        projectItems: [],
      },
      sources,
      projectError: null,
      deps,
      emitRun,
    });
    return { ok: persisted.ok, scanned: sources.length, sources };
  } finally {
    collecting = false;
  }
}

/** 旧名兼容：定时器/测试仍可能按「链接来源」调用 */
export const scanLinkSources = scanDocSources;
