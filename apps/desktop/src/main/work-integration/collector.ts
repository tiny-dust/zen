import type {
  WorkCollectEvent,
  WorkDocSource,
  WorkIntegrationSettings,
  WorkSourceId,
  WorkSourceStatus,
} from "@zen/shared";

import { readLarkAuthSnapshot } from "../lark/auth";
import {
  fetchMinuteArtifacts,
  readFeishuDoc,
  searchDms as searchDmsViaCli,
  searchGroupMentions as searchGroupMentionsViaCli,
  searchMinutes as searchMinutesViaCli,
  SOURCE_UNSUPPORTED,
} from "../lark/read";
import type { FeishuDoc } from "../lark/read";
import { gateForSource } from "../lark/scopes";
import { completeOnce } from "../model-api";
import {
  buildExtractPrompt,
  parseExtractResultStrict,
  sanitizeOutbound,
  sourceRefsOf,
} from "./extract";
import type { ExtractInput, RawLink, RawMessage, RawMinutes, RawProjectItem } from "./extract";
import {
  projectFailureHint,
  projectWorkItemKey,
  readProjectWorkItems,
  relationLabel,
} from "./project";
import type { ProjectWorkItem } from "./project";
import { markDocSourceScanned, readWorkIntegrationSettings } from "./settings";
import {
  errorCodeOf,
  readDocSource,
  selectDueDocSources,
  statusOfError,
} from "./sources";
import type { LinkOutcome } from "./sources";
import { finishRun, mergeDuplicateItems, startRun, upsertItem } from "./store";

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
  extract: (prompt: string) => Promise<string>;
}

const defaultDeps: CollectorDeps = {
  readAuth: readLarkAuthSnapshot,
  searchGroupMentions: searchGroupMentionsViaCli,
  searchDms: searchDmsViaCli,
  searchMinutes: searchMinutesViaCli,
  fetchMinuteArtifacts,
  readFeishuDoc,
  readProjectWorkItems: (projectKey) => readProjectWorkItems({ projectKey }),
  extract: (prompt) => completeOnce(prompt, { maxTokens: 2000, timeoutMs: 120_000 }),
};

/** 一次收集的原始材料：消息、纪要、文档正文、项目工单 */
interface Materials {
  messages: RawMessage[];
  minutes: RawMinutes[];
  links: RawLink[];
  projectItems: RawProjectItem[];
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
}): Promise<CollectResult> {
  if (collecting) {
    return { ok: false, error: "already_running", itemsNew: 0, itemsMerged: 0, sources: [] };
  }
  collecting = true;
  const deps: CollectorDeps = { ...defaultDeps, ...options.deps };
  const settings = readWorkIntegrationSettings();
  const projectKey = settings.projectKey ?? null;
  const now = Date.now();
  const windowStart = now - settings.lookbackMinutes * 60_000;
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
      windowEnd: now,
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
      const found = await deps.searchGroupMentions(windowStart, now);
      messages.push(...found);
      return found.length;
    });

    await runSource("dm", async () => {
      const found = await deps.searchDms(auth.userOpenId!, windowStart, now);
      messages.push(...found);
      return found.length;
    });

    await runSource("meeting_minutes", async () => {
      const found = await deps.searchMinutes(windowStart, now);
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
  const { messages, minutes, links, projectItems } = materials;
  const chatCount = new Set(messages.map((message) => message.chatId)).size;

  emitRun({
    phase: "extracting",
    stats: { minutes: minutes.length, messages: messages.length, items: 0 },
  });

  // 查了但什么也没拿到：成功 0 条（不是失败），也不调模型；
  // 部分来源的失败只体现在 sources，不能写成批级 error。
  // 例外：项目来源没接通且本批没有任何材料 —— 不能报「成功 0 条」。
  if (!messages.length && !minutes.length && !links.length && !projectItems.length) {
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

  const input: ExtractInput = {
    selfName: args.selfName,
    messages,
    minutes,
    links,
    projectItems,
    maxItems: settings.maxItemsPerRun,
  };
  let raw = "";
  try {
    raw = await deps.extract(buildExtractPrompt(input));
  } catch {
    finishRun(runId, {
      ok: false,
      error: "extract_failed",
      chatCount,
      minutesCount: minutes.length,
      messagesScanned: messages.length,
      sources,
    });
    emitRun({ phase: "error", detail: "extract_failed" });
    return { ok: false, error: "extract_failed", itemsNew: 0, itemsMerged: 0 };
  }

  // 模型输出解析不出 items：这是整理失败，不是「成功 0 条」
  const parsed = parseExtractResultStrict(raw, settings.maxItemsPerRun);
  if (parsed.status === "invalid") {
    finishRun(runId, {
      ok: false,
      error: "extract_invalid_response",
      chatCount,
      minutesCount: minutes.length,
      messagesScanned: messages.length,
      sources,
    });
    emitRun({ phase: "error", detail: "extract_invalid_response" });
    return { ok: false, error: "extract_invalid_response", itemsNew: 0, itemsMerged: 0 };
  }
  const drafts = parsed.drafts;
  const refs = sourceRefsOf(input);
  // 文档来源的 count 记「本条文档贡献了几条任务」：读到内容但没提取出任务 → 0，不是失败
  const linkCounts = new Map<string, number>();
  const linkOffset = messages.length + minutes.length;
  // 项目材料排在链接之后，下标与 buildExtractPrompt 的编号顺序一致
  const projectOffset = linkOffset + links.length;
  for (const draft of drafts) {
    for (const index of draft.sourceIndexes) {
      const ref = refs[index];
      const link = ref?.kind === "link" ? links[ref.index - linkOffset] : undefined;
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
  let skipped = 0;
  const createdIds: string[] = [];
  for (const draft of drafts) {
    const draftSources = draft.sourceIndexes
      .map((index) => {
        const ref = refs[index];
        if (!ref) {
          return null;
        }
        if (ref.kind === "chat") {
          const message = messages[ref.index];
          if (!message) {
            return null;
          }
          return {
            kind: "chat" as const,
            sourceId: message.messageId,
            // 来源名区分「群 @我」与「私聊」
            sourceName:
              message.sourceKind === "dm" ? `私聊·${message.chatName}` : message.chatName,
            authorName: message.senderName,
            sentAt: message.sentAt,
            excerpt: sanitizeOutbound(message.text, 200),
            url: null,
          };
        }
        // 文档来源：留住文档地址与标题，推进时才能回读原文（不把整篇正文落库）
        if (ref.kind === "link") {
          const link = links[ref.index - linkOffset];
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
          const entry = projectItems[ref.index - projectOffset];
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
        const entry = minutes[ref.index - messages.length];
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
    const result = upsertItem({
      ownerOpenId: args.ownerOpenId,
      draft,
      sources: draftSources,
      selfName: args.selfName,
    });
    if (result.skippedDeleted) {
      // 命中已删除项的墓碑：不恢复、不重建，单独计数方便解释「为什么这条没回来」
      skipped += 1;
    } else if (result.created) {
      created += 1;
      createdIds.push(result.itemId);
    } else {
      merged += 1;
    }
  }

  // 修复前落下的同源重复项在这里合一次（每次收集一次、幂等），
  // 否则老数据要等用户手动删；只记条数，不记正文。
  mergeDuplicateItems(args.ownerOpenId);

  // 自动推进：只在用户明确开启 + 目录已授权时执行；目录/归属问题由 advanceItem
  // 写 blocked_reason 并停下，不在这里兜底猜路径。
  if (settings.autoAdvance && settings.workspacePath && createdIds.length) {
    emitRun({ phase: "advancing", detail: `${createdIds.length}` });
    const { advanceItem } = await import("./advance");
    for (const itemId of createdIds) {
      // 这里是「自动推进」而不是用户点某一条的「推进」：负责人/意图不明的条目仍不接手
      await advanceItem({ ownerOpenId: args.ownerOpenId, itemId, trigger: "auto" });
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
