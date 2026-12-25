import { referenceSummary } from "@/lib/composer-references";
import { defineStore } from "pinia";
import { uuid } from "rattail";
import { computed, ref, shallowRef, watch } from "vue";

import type {
  AgentFrameworkId,
  AgentDoneReason,
  AgentRunStatus,
  AgentStreamEvent,
  AskUserQuestionEvent,
  AttachmentRef,
  ChatMessage,
  ChatRunSummary,
  CliRuntimeId,
  ReasoningEffort,
  SessionGoal,
  SessionGoalStatus,
  SessionMode,
  SessionRecord,
} from "@vela/shared";
import { chatDefaultFramework } from "./framework-default";
import { explicitTeamPreference } from "@/lib/agent-routing";
import { chooseChatRoute, lastAutoRoute } from "./chat-auto";
import { isAgentFrameworkId, unpackHistoryMessage, restoreRunSummaryFromMessages, normalizeSessionMode, PLAN_APPROVAL_MESSAGE, routeModel, uuidv7 } from "@vela/shared";
import { annotationMessage, type BrowserAnnotation, expandBrowserElementTokens } from "@/lib/browser-element";
import { formatTokens } from "@/lib/format-tokens";
import { parseSessionDraft } from "@/lib/session-draft";
import type { SessionDraftState } from "@/lib/session-draft";
import { toPlain } from "@/lib/utils";
import { useAgentStore } from "@/stores/agent";
import { useAgentProcessesStore } from "@/stores/agent-processes";
import { useAgentsStore } from "@/stores/agents";
import { createChatEventGateway } from "@/stores/chat-events";
import { BackgroundTranscripts, mergeBackgroundTranscript } from "@/stores/chat-background";
import type {
  ComposerAttachment,
  PendingApproval,
  QueuedMessage,
  ReplySuggestion,
  RunPhase,
} from "@/stores/chat-types";
import { buildHistory, estimateHistoryTokens, estimateTokens } from "@/stores/chat-types";
import { createCompressionDomain, nativeTranscript } from "@/stores/chat-compress";
import { createComposerDomain } from "@/stores/chat-composer";
import { createMessageQueue } from "@/stores/chat-queue";
import { useGitStore } from "@/stores/git";
import { useModelsStore } from "@/stores/models";
import { useRightPanelStore } from "@/stores/right-panel";
import { useSessionDraft } from "@/composables/useSessionDraft";
import type { UploadedFileRef } from "@/composables/useComposerTriggers";
import { useSessionInfoStore } from "@/stores/session-info";
import { useSessionStatusStore } from "@/stores/session-status";
import { useSessionWorktreeStore } from "@/stores/session-worktree";
import { useSettingsStore } from "@/stores/settings";
import { useSkillUsageStore } from "@/stores/skill-usage";
import { useTerminalStore } from "@/stores/terminal";
import { useBrowserStore } from "@/stores/browser";
import { useWorkspaceStore } from "@/stores/workspace";
import type { AppInfo } from "@/types/zen-api";
import { i18n } from "@/locales";

/** 后台会话消息缓冲：非响应式普通对象，切走的运行中会话事件持续归约进缓冲 */
const backgroundTranscripts = new BackgroundTranscripts();
const LAST_SESSION_MODEL_KEY = "zen.chat.lastSessionModel";

type SessionModel = { providerId: string; modelId: string };

type SendOptions = {
  approvePlan?: boolean;
  autoGoal?: boolean;
  queued?: { item: QueuedMessage; take: () => boolean };
};

function readLastSessionModel(): SessionModel | null {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(LAST_SESSION_MODEL_KEY) ?? "null");
    if (value && typeof value === "object" && "providerId" in value && "modelId" in value &&
      typeof value.providerId === "string" && value.providerId &&
      typeof value.modelId === "string" && value.modelId) {
      return { providerId: value.providerId, modelId: value.modelId };
    }
  } catch {
    // 本地存储不可用时仍可沿用当前进程中的模型选择
  }
  return null;
}

function rememberSessionModel(model: SessionModel) {
  try {
    window.localStorage.setItem(LAST_SESSION_MODEL_KEY, JSON.stringify(model));
  } catch {
    // 本地存储不可用时不影响当前会话
  }
}

const AUTO_AGENT_KEY = "vela.chat.autoAgent";
const EXPERT_MODE_KEY = "zen.expertMode";
const COLLABORATION_KEY = "zen.collaborationEnabled";
/**
 * 会话切换上限：主进程忙于跑 Agent 时，快照 IPC 可能排在长任务后面。
 * 超时后放弃本次切换并提示，而不是让界面永远停在「点了没反应」。
 */
const SWITCH_TIMEOUT_MS = 6000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("会话切换超时")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function readSessionFlags(key = EXPERT_MODE_KEY): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== "object") return {};
    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, boolean] => typeof entry[1] === "boolean"),
    );
  } catch {
    return {};
  }
}

export const useChatStore = defineStore("chat", () => {
  const messages = ref<ChatMessage[]>([]);
  const input = ref("");
  const status = ref<AgentRunStatus>("idle");
  const phase = ref<RunPhase>("answering");
  const statusText = ref("");
  const lastError = ref("");
  // 会话唯一 key 用 uuidv7：创建即生成，侧栏高亮/事件路由都按它区分
  const sessionId = ref(uuidv7());
  const sessionName = ref(i18n.global.t("app.chat.newSession"));
  /** 会话是否已落库；启动后的本地会话在首发消息前补建，避免 agent:run 报 session not found */
  const sessionPersisted = ref(false);
  // 本地草稿没有主进程记录，首次落库后才允许面板解析执行目录。
  const persistedSessionId = computed(() => sessionPersisted.value ? sessionId.value : "");
  /** 当前会话归属的工作区（'common' = 公共区），决定 agent 工作目录与 git 信息来源 */
  const sessionWorkspaceId = ref<string>(useWorkspaceStore().activeId || "common");
  const appInfo = ref<AppInfo | null>(null);
  const effort = ref<ReasoningEffort>("off");
  /** 会话级模型覆盖；启动时沿用上次选择，历史会话以自身记录为准 */
  const sessionModel = ref<SessionModel | null>(readLastSessionModel());
  const planModel = ref<SessionModel | null>(null);
  const actModel = ref<SessionModel | null>(null);
  /**
   * P/A 双模型模式（会话级）：开启后每轮先由 Plan 模型出计划、再由 Act 模型执行；
   * 关闭时只用会话模型。与「计划模式」相互独立，切换即落库。
   */
  const pairMode = ref(true);
  /** 会话模式（interactive/plan/autopilot）：main 侧按它注入模式指令，切换即落库 */
  const sessionMode = ref<SessionMode>("interactive");
  /**
   * 专家模式（会话级，默认关闭）：开启后本轮把开发工作交给对应专家子 Agent；
   * 只影响之后发出的任务，运行中的 run 不受影响。按会话记忆，存本地。
   */
  const expertModes = ref<Record<string, boolean>>(readSessionFlags());
  const expertMode = computed(() => expertModes.value[sessionId.value] === true);
  const collaborationModes = ref<Record<string, boolean>>(readSessionFlags(COLLABORATION_KEY));
  const autoModes = ref(readSessionFlags(AUTO_AGENT_KEY));
  function rememberAuto(id: string, enabled: boolean) {
    if (enabled) autoModes.value[id] = true;
    else delete autoModes.value[id];
    try { localStorage.setItem(AUTO_AGENT_KEY, JSON.stringify(autoModes.value)); }
    catch { /* Keep the session policy in memory if storage is unavailable. */ }
  }

  const previousAutoRoute = computed(() => lastAutoRoute(messages.value));
  const collaborationEnabled = computed(() => autoAgent.value
    ? previousAutoRoute.value?.collaborationEnabled ?? false
    : collaborationModes.value[sessionId.value] ?? expertModes.value[sessionId.value] === true);

  function setCollaborationEnabled(on: boolean) {
    collaborationModes.value = { ...collaborationModes.value, [sessionId.value]: on };
    try { localStorage.setItem(COLLABORATION_KEY, JSON.stringify(collaborationModes.value)); }
    catch { /* 本地存储不可用时仍保留内存选择。 */ }
  }
  /** 会话底座：本机外部 CLI；null = 走 API 模型（默认，旧会话一律 API） */
  // Auto is a renderer preference. The session and agent IPC always use concrete IDs.
  const initialFramework = chatDefaultFramework(sessionWorkspaceId.value);
  const framework = ref<AgentFrameworkId>(initialFramework === "auto" ? "vela" : initialFramework);
  if (initialFramework === "auto") autoModes.value[sessionId.value] = true;
  const runningFrameworks = ref(new Map<string, AgentFrameworkId | "cli" | "planning">());
  const allowInsert = computed(() => (runningFrameworks.value.get(sessionId.value)
    ?? (sessionRuntimeCli.value ? "cli" : framework.value)) === "vela");
  const sessionRuntimeCli = ref<CliRuntimeId | null>(null);
  const autoAgent = computed(() => framework.value === "vela" && !sessionRuntimeCli.value &&
    autoModes.value[sessionId.value] === true);
  /** 会话目标（Goals 目标模式）：文本 + 状态 + token 预算；null = 未设定 */
  const sessionGoal = ref<SessionGoal | null>(null);
  /** 自动续跑仅由 max_steps 触发；每个会话单独计数，防止目标未达成时无界循环。 */
  const MAX_GOAL_AUTO_RUNS = 3;
  const goalAutoRuns = new Map<string, number>();
  const goalAutoTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const goalUsageBySession = new Map<string, number>();
  const goalTextBySession = new Map<string, string>();
  const runningGoalTextBySession = new Map<string, string>();
  const attachments = ref<ComposerAttachment[]>([]);
  /** 工具写文件后递增，驱动右侧文件面板刷新 */
  const filesRevision = ref(0);
  /** 本 run 是否调用过 updateTasks（done 时决定是否走 checklist 兜底） */
  const usedUpdateTasks = ref(false);
  /** tool_start 入参暂存：tool_end 成功后据此把读写过的项目文件登记进参考 */
  const pendingToolArgs = new Map<string, { toolName: string; args: unknown }>();
  /**
   * 会话级压缩模式：自动压缩生效后置位，之后每次发送都折叠更早对话；
   * 上下文用量超阈值的折叠成功也会保持。切换会话时复位。
   */
  const forceCompress = ref(false);
  /** 压缩焦点：用户为下一次压缩指定的重点方向；随该次压缩消费后清空，切换会话复位 */
  const compressFocus = ref("");
  const pendingApproval = ref<PendingApproval | null>(null);
  /** askUser 提问队列（可多问询并发；展示在输入框上方） */
  const pendingAsks = ref<AskUserQuestionEvent[]>([]);
  /** 已暂存的问询回答（多问询先记本地、统一提交；askId → answer） */
  const askAnswers = ref<Record<string, string>>({});
  /**
   * 非当前会话的挂起问询暂存（含后台会话新到的 ask_user）：
   * 切走的会话保留其问询卡，切回时恢复；主进程仍在等待应答，不能丢。
   */
  const stashedAsks = new Map<string, AskUserQuestionEvent[]>();
  const stashedAnswers = new Map<string, Record<string, string>>();
  /**
   * 非当前会话的挂起审批暂存（含后台会话新到的 approval_request）：
   * 切走时把审批卡按旧 sessionId 暂存，切回时恢复——否则主进程还在等审批决定，
   * UI 却再也拿不回这张卡：会话停在 awaiting-approval，后续发送全被静默拦进队列。
   */
  const stashedApprovals = new Map<string, PendingApproval>();
  /**
   * 建议回复（会话级）：Agent 正常结束一轮后异步生成的一句「下一步」提示。
   * 只是输入框的浅色占位，不是草稿；按 sessionId 分桶，切会话不迁移、不串台。
   */
  const replySuggestions = ref(new Map<string, ReplySuggestion>());
  /**
   * 已作废的建议轮次（每会话最近一条）：Tab 填入 / 开始键入 / 发出新消息时记下。
   * 旧 roundId 的迟到事件据此丢弃，不会把上一轮建议盖到新一轮上。
   */
  const retiredReplyRounds = new Map<string, string>();

  /** 当前会话待消费的建议（占用输入框 placeholder）；无则 null */
  const replySuggestion = computed(() => replySuggestions.value.get(sessionId.value) ?? null);

  /** 作废该会话当前建议：删除并记下轮次，同轮迟到事件随后被丢弃 */
  function retireReplySuggestion(id: string) {
    const current = replySuggestions.value.get(id);
    if (!current) {
      return;
    }
    retiredReplyRounds.set(id, current.roundId);
    replySuggestions.value.delete(id);
  }

  /** 消费当前会话建议（开始键入 / Tab 填入 / 发出新消息）：占位提示不再回来 */
  function consumeReplySuggestion() {
    retireReplySuggestion(sessionId.value);
  }

  /**
   * 接收 reply_suggestion 事件：只接受当前会话、非空文本、未作废的轮次。
   * 后台会话与迟到事件一律丢弃；同会话新一轮直接覆盖上一轮。
   */
  function applyReplySuggestion(forSessionId: string, roundId: string, text: string) {
    const trimmed = text.trim();
    if (!trimmed || !roundId || forSessionId !== sessionId.value) {
      return;
    }
    if (retiredReplyRounds.get(forSessionId) === roundId) {
      return;
    }
    if (replySuggestions.value.get(forSessionId)?.roundId === roundId) {
      return;
    }
    replySuggestions.value.set(forSessionId, { text: trimmed, roundId });
  }

  /** 切走当前会话前：把挂起问询按旧 sessionId 暂存并清空当前队列 */
  function stashPendingAsks() {
    if (pendingAsks.value.length) {
      stashedAsks.set(sessionId.value, pendingAsks.value);
      stashedAnswers.set(sessionId.value, askAnswers.value);
      pendingAsks.value = [];
      askAnswers.value = {};
    }
  }

  /** 切入会话后：恢复该会话的挂起问询（无则清空，防串台） */
  function restorePendingAsks(id: string) {
    pendingAsks.value = stashedAsks.get(id) ?? [];
    askAnswers.value = stashedAnswers.get(id) ?? {};
    stashedAsks.delete(id);
    stashedAnswers.delete(id);
  }

  /** 切走当前会话前：挂起审批按旧 sessionId 暂存（主进程仍在等决定，不能丢） */
  function stashPendingApproval() {
    if (pendingApproval.value) {
      stashedApprovals.set(sessionId.value, pendingApproval.value);
      pendingApproval.value = null;
    }
  }

  /** 切入会话后：恢复该会话的挂起审批卡（无则清空，防串台） */
  function restorePendingApproval(id: string) {
    pendingApproval.value = stashedApprovals.get(id) ?? null;
    stashedApprovals.delete(id);
  }
  /** 兼容单卡视图：队首问询（ChatComposer v-if 用） */
  const pendingAsk = computed(() => pendingAsks.value[0] ?? null);
  const isPaused = ref(false);
  /** 暂停请求在途：点一次就有反馈，重复点击不重复发请求 */
  const pausePending = ref(false);
  const branch = ref("");
  const repo = ref("");
  const lastInputTokens = ref<number | null>(null);
  const lastOutputTokens = ref<number | null>(null);
  /** 最近一次请求的缓存命中输入 tokens（供应商不上报时为 null，与 0% 区分） */
  const lastCachedInputTokens = ref<number | null>(null);
  /** 本会话累计消耗 tokens（每次 usage 事件的 input+output 累加，切会话归零） */
  const sessionTotalTokens = ref(0);
  /** 当前目标的累计消耗；由主进程持久化，切会话时按目标文本恢复。 */
  const goalTotalTokens = ref(0);
  const currentStep = ref<number | null>(null);
  const lastDoneReason = ref<AgentDoneReason | null>(null);
  const runSummary = ref<ChatRunSummary | null>(null);

  // ---------- 输入框域：附件 / 浏览器标注 / 技能 token / 外部插入 ----------
  const composer = createComposerDomain({ input, attachments });
  const {
    elementMarks,
    pendingComposerInsert,
    addAttachment,
    removeAttachment,
    registerAttachmentRef,
    extractSkills,
    insertAtComposerCaret,
    insertBrowserElement,
    removeElementMark,
  } = composer;

  // 草稿三件套随输随存（防抖 400ms，切换前 flushDraft 同步落）
  const { flushDraft } = useSessionDraft({ input, attachments, elementMarks }, sessionId);

  /**
   * 非当前会话的 composer 草稿内存暂存：切走时按旧 sessionId 暂存，切回时优先恢复。
   * 未持久化会话的 setDraft 打到 UPDATE 0 行，只能靠这份兜底；持久化会话以此为最新态。
   */
  const stashedDrafts = new Map<string, SessionDraftState>();

  /**
   * 各会话插入消息队列的内存暂存：切走时入桶、切回时恢复。
   * 队列消息不随 session.setDraft 持久化（草稿只含正文/附件/标注），
   * 不暂存的话切换会话会把「待发送」的消息直接清掉。
   */
  const stashedQueues = new Map<string, QueuedMessage[]>();

  /** 切走当前会话前：插入消息队列快照入桶（只拷贝不清空，目标会话切换时整体替换） */
  function stashQueuedMessages() {
    if (queue.queuedMessages.value.length) {
      stashedQueues.set(sessionId.value, queue.queuedMessages.value.map((item) => ({ ...item })));
    }
  }

  /** 切走当前会话前：composer 现场按旧 sessionId 暂存（正文 + 附件 + 标注） */
  function stashComposerDraft() {
    stashedDrafts.set(sessionId.value, {
      text: input.value,
      attachments: attachments.value.map((item) => ({ ...item })),
      elementMarks: elementMarks.value.map((item) => ({ ...item })),
    });
  }

  /** 切入会话后：暂存优先（含未持久化会话），否则解析库内 draft（旧纯文本按正文恢复） */
  function restoreComposerDraft(id: string, persisted: string | null | undefined) {
    const state = stashedDrafts.get(id) ?? parseSessionDraft(persisted);
    stashedDrafts.delete(id);
    input.value = state.text;
    attachments.value = state.attachments;
    elementMarks.value = state.elementMarks;
  }

  const isRunning = computed(() =>
    insertActive.value ||
    ["thinking", "answering", "tool-running", "awaiting-approval"].includes(status.value),
  );
  // IPC 成功只代表请求已送达，直到 paused 事件或本轮结束才撤掉确认计时器。
  let pauseRequest = 0;
  watch(pausePending, (pending, _, onCleanup) => {
    if (!pending) return;
    const timer = setTimeout(() => {
      pausePending.value = false;
      statusText.value = i18n.global.t("chat.pauseUnconfirmed");
    }, 6000);
    onCleanup(() => clearTimeout(timer));
  }, { flush: "sync" });
  /** 发送入口到用户消息落入时间线之间的等待，按会话隔离。 */
  const preparingSendIds = ref<Set<string>>(new Set());
  const isPreparing = computed(() => preparingSendIds.value.has(sessionId.value));

  function finishPreparing(id: string) {
    if (!preparingSendIds.value.has(id)) return;
    const next = new Set(preparingSendIds.value);
    next.delete(id);
    preparingSendIds.value = next;
  }

  /**
   * 本会话上传过的文件（当前 composer 附件 + 已发送消息 meta.attachments）：
   * 供 @ 文件补全置顶检索，按 path 去重；path 为空（粘贴图未落盘）不可引用，跳过。
   */
  const sessionUploadedFiles = computed<UploadedFileRef[]>(() => {
    const byPath = new Map<string, UploadedFileRef>();
    for (const item of attachments.value) {
      if (item.path) {
        byPath.set(item.path, {
          name: item.name,
          path: item.path,
          size: item.size,
          isImage: item.isImage,
        });
      }
    }
    for (const message of messages.value) {
      const meta = message.meta as { attachments?: Array<{ name: string; path?: string }> } | undefined;
      for (const item of meta?.attachments ?? []) {
        if (item.path && !byPath.has(item.path)) {
          byPath.set(item.path, { name: item.name, path: item.path });
        }
      }
    }
    return [...byPath.values()];
  });

  // ---------- 插入消息队列：运行中入队，run 正常结束后按序续发 ----------
  const queue = createMessageQueue({
    input,
    attachments,
    elementMarks,
    isRunning,
    selection: () => ({
      framework: framework.value, runtimeCli: sessionRuntimeCli.value,
      ...(autoAgent.value ? { ...effectiveSelection.value, autoAgent: true } : activeModelSelection.value),
    }),
    send: (item, take) => send(undefined, { queued: { item, take } }),
  });

  /**
   * 插入执行进行中：原 run 已被打断（checkpoint 保留），插入 run 正在跑。
   * 期间 isRunning 保持 true（暂停落点会短暂发 status=paused，不能让 canSend 变 true），
   * original_resumed 后复位。
   */
  const insertActive = ref(false);

  /**
   * 队列条主按钮：运行中 = 插入执行（打断当前 run，该消息先跑，完成后原任务自动续跑）；
   * 空闲 = 立刻发送这一条（任务已在 cancelled/error 等终态结束，没人会再续发队列）。
   */
  async function insertQueued(id: string) {
    const zen = window.vela;
    const item = queue.queuedMessages.value.find((entry) => entry.id === id);
    // 已有插入在执行：第二条必须留在队列里等它结束，不能并发进入主进程
    if (insertActive.value) {
      return;
    }
    if (!zen || !item) {
      return;
    }
    // 空闲分支：队列卡在终态时没有续发路径，主按钮承担「发这条」——
    // 和自动续发共用队列发送通道，不替换当前编辑或草稿。
    if (!isRunning.value) {
      await queue.dispatch(id);
      return;
    }
    if ((item.selection && (item.selection.autoAgent || item.selection.framework !== "vela" || item.selection.runtimeCli)) ||
        !allowInsert.value) {
      statusText.value = i18n.global.t("framework.noInsert");
      return;
    }
    // 插入通道只传文本：带附件的排队消息不支持插入执行，UI 已禁用按钮，等队列轮到自动发送
    if (item.attachments?.length) {
      return;
    }
    queue.remove(id);
    insertActive.value = true;
    // 本地先展示（带「已插入」徽标）；插入 run 的流事件会另起新助手气泡衔接在后面
    const localMessage: ChatMessage = {
      id: uuid(),
      role: "user",
      content: item.text,
      createdAt: Date.now(),
      meta: { inserted: true, ...(item.elementMarks?.length ? { elementMarks: item.elementMarks } : {}) },
    };
    appendMessage(localMessage);
    status.value = "thinking";
    phase.value = "thinking";
    statusText.value = i18n.global.t("app.chat.insertRunning");
    sessionStatusStore.set(sessionId.value, "running");
    // main 侧会先落库这条插入消息：本地同步 updatedAt，侧栏排序立即置顶
    useWorkspaceStore().touchSessionLocal(sessionId.value);

    // IPC 抛错与 {ok:false} 同路处理：insertActive 必须复位，否则 isRunning 永久为 true，
    // 之后所有发送被队列守卫拦住、侧栏一直「进行中」
    let result: { ok: boolean; error?: string };
    try {
      result = await zen.agent.insert(sessionId.value, expandBrowserElementTokens(item.text, item.elementMarks ?? []));
    } catch (error) {
      result = {
        ok: false,
        error: error instanceof Error ? error.message : i18n.global.t("app.chat.insertFailed"),
      };
    }
    if (!result.ok) {
      // 主进程报告「已有插入在执行」：另一条插入仍在跑，本条的 insertActive 不能清，
      // 否则 isRunning 变 false → 队列立刻续发新 run，把正在执行的插入和原任务一起打断
      const stillInserting = (result.error ?? "").includes("已有插入任务");
      if (stillInserting) {
        const index = messages.value.indexOf(localMessage);
        if (index >= 0) {
          messages.value.splice(index, 1);
        }
        queue.queuedMessages.value = [item, ...queue.queuedMessages.value];
        lastError.value = result.error ?? i18n.global.t("app.chat.insertFailed");
        statusText.value = lastError.value;
        return;
      }
      // 插入失败（如正在等审批/提问）：消息退回队首不丢，气泡撤下，错误走 lastError
      insertActive.value = false;
      const index = messages.value.indexOf(localMessage);
      if (index >= 0) {
        messages.value.splice(index, 1);
      }
      queue.queuedMessages.value = [item, ...queue.queuedMessages.value];
      lastError.value = result.error ?? i18n.global.t("app.chat.insertFailed");
      statusText.value = lastError.value;
      // 运行态复位：插入没发出去（主进程无此 run / run 已结束），不落回的话
      // status 停在 thinking，isRunning 拦住后续发送且队列永不派发（表现为
      // 「只 loading 没反应」）；等审批/提问属真实等待，保持 awaiting-approval
      const error = result.error ?? "";
      if (error.includes("审批") || error.includes("提问")) {
        status.value = "awaiting-approval";
      } else if (
        error === "session not running" ||
        error.includes("没有运行中的任务")
      ) {
        status.value = "idle";
        phase.value = "answering";
        isPaused.value = false;
        sessionStatusStore.set(sessionId.value, "done");
      }
      // 「已有插入任务在执行」：主进程有真实插入 run 在跑，保持 thinking 不动
    }
  }

  /** 本轮运行起点：消息流里展示已运行时长（审批等待计入本轮） */
  const runStartedAt = ref<number | null>(null);
  const sessionStatusStore = useSessionStatusStore();
  watch([sessionId, isRunning], () => { pausePending.value = false; }, { flush: "sync" });
  watch(isRunning, (running) => {
    runStartedAt.value = running ? (runStartedAt.value ?? Date.now()) : null;
    if (running && !pendingApproval.value && !pendingAsks.value.length) {
      sessionStatusStore.set(sessionId.value, "running");
    }
  });
  /**
   * 兜底：会话进入终态（done/error）时，任何挂起问询都随本轮作废。
   * 主链路在 done 处理里已清；这里覆盖终态被插入段、旧 run 归属或后台恢复吞掉的情况，
   * 避免「已取消」的会话在输入框上方继续显示可点击的问询卡。
   */
  watch(
    () => sessionStatusStore.get(sessionId.value),
    (status) => {
      if (status !== "done" && status !== "error") {
        return;
      }
      if (pendingAsks.value.length) {
        pendingAsks.value = [];
      }
      if (Object.keys(askAnswers.value).length) {
        askAnswers.value = {};
      }
      stashedAsks.delete(sessionId.value);
      stashedAnswers.delete(sessionId.value);
    },
  );
  const hasMessages = computed(() => messages.value.length > 0);
  const canSend = computed(
    () => (input.value.trim().length > 0 || attachments.value.length > 0) && !isRunning.value && !isPreparing.value,
  );
  const workspaceRoot = computed(() => appInfo.value?.workspaceRoot ?? "");

  /** 当前会话生效的模型选择：会话覆盖优先，否则全局默认 */
  const effectiveSelection = computed(() => {
    const modelsStore = useModelsStore();
    const override = sessionModel.value;
    if (override?.providerId && override.modelId &&
      (framework.value !== "vela" || !modelsStore.providers.length || modelsStore.findEnabledModel(override.providerId, override.modelId))) {
      return override;
    }
    return {
      providerId: modelsStore.selection.providerId ?? "",
      modelId: modelsStore.selection.modelId ?? "",
    };
  });

  /**
   * 当前生效模型：P/A 双模型开启时走阶段模型（会话阶段覆盖 → 设置页阶段全局默认 →
   * 会话模型），plan 模式取 plan 阶段，interactive/autopilot 取 act 阶段；
   * 未开启时直接用会话模型（阶段配置保留但不生效，与主进程 resolvePhaseModel 一致）。
   */
  const activeModelSelection = computed(() => {
    const modelsStore = useModelsStore();
    if (framework.value !== "vela" || !pairMode.value) {
      return effectiveSelection.value;
    }
    const override = sessionMode.value === "plan" ? planModel.value : actModel.value;
    if (override && modelsStore.findEnabledModel(override.providerId, override.modelId)) {
      return override;
    }
    const settings = useSettingsStore().settings;
    const phaseDefault = sessionMode.value === "plan" ? settings.planModel : settings.actModel;
    if (
      phaseDefault?.providerId && phaseDefault.modelId &&
      modelsStore.findEnabledModel(phaseDefault.providerId, phaseDefault.modelId)
    ) {
      return phaseDefault;
    }
    return effectiveSelection.value;
  });

  /** 当前会话生效的模型对象（含能力），供上下文窗口 / 推理档位读取 */
  const effectiveModel = computed(() => {
    const sel = (autoAgent.value && previousAutoRoute.value) || activeModelSelection.value;
    return useModelsStore().findEnabledModel(sel.providerId, sel.modelId) ?? null;
  });

  const fastMode = shallowRef(false);
  const fastProviderId = computed(() => {
    const provider = effectiveModel.value?.provider;
    return framework.value === "vela" && !autoAgent.value && !sessionRuntimeCli.value && provider?.authMode === "chatgpt-oauth" ? provider.id : null;
  });
  const verifiedFastProviderId = shallowRef<string | null>(null);
  const fastModeAvailable = computed(() =>
    fastProviderId.value !== null && fastProviderId.value === verifiedFastProviderId.value,
  );

  async function hasCodexOAuth(providerId: string) {
    try {
      const auth = await window.vela?.models?.chatgptStatus(providerId);
      return auth?.loggedIn === true && auth.profile === "codex";
    } catch {
      return false;
    }
  }

  watch([sessionId, fastProviderId], () => { fastMode.value = false; }, { flush: "sync" });
  watch(
    [fastProviderId, () => useSettingsStore().settingsOpen],
    async ([providerId, settingsOpen], _previous, onCleanup) => {
      verifiedFastProviderId.value = null;
      if (!providerId || settingsOpen) return;
      let stale = false;
      onCleanup(() => { stale = true; });
      const available = await hasCodexOAuth(providerId);
      if (stale || providerId !== fastProviderId.value) return;
      if (available) verifiedFastProviderId.value = providerId;
      else fastMode.value = false;
    },
    { immediate: true },
  );

  const contextWindowTokens = computed(
    () => effectiveModel.value?.model.capabilities?.contextWindow ?? 0,
  );
  /** 本地估算当前输入 token（消息文本 + 系统/工具固定开销）；API 未回 usage 时兜底 */
  const estimatedInputTokens = computed(() => estimateHistoryTokens(buildHistory(messages.value)));
  // Preview and dispatch share the same policy. A configured Plan/Act pair stays
  // on the native runner so its hand-off and approval gates still execute.
  function resolveAuto(
    selection: SessionModel, text: string, files: ComposerAttachment[], hasElementMarks: boolean,
    continuation = false, approving = text.startsWith(PLAN_APPROVAL_MESSAGE),
  ) {
    const settings = useSettingsStore().settings;
    return chooseChatRoute({
      selection, text, hasAttachments: files.length > 0,
      hasImages: files.some(file => file.isImage), hasElementMarks,
      estimatedTokens: estimatedInputTokens.value + estimateTokens(text),
      previous: editAnchorId.value ? undefined : previousAutoRoute.value, continuation,
      approving, planning: !approving && sessionMode.value === "plan",
      requireNative: sessionGoal.value?.status === "active" || !!editAnchorId.value,
      plan: pairMode.value ? planModel.value ?? settings.planModel : null,
      act: pairMode.value ? actModel.value ?? settings.actModel : null,
    });
  }

  const autoPreview = computed(() => {
    if (!autoAgent.value || !(input.value.trim() || attachments.value.length)) return null;
    return resolveAuto(effectiveSelection.value, input.value.trim(), attachments.value, !!elementMarks.value.length);
  });

  /** 上次请求输入占用（%）：API 上报的 inputTokens（含系统提示/工具/历史），无数据为 null */
  const lastRequestUsage = computed(() => {
    if (!contextWindowTokens.value || lastInputTokens.value == null) {
      return null;
    }
    return Math.min(100, Math.round((lastInputTokens.value / contextWindowTokens.value) * 100));
  });
  /** 估算当前占用（%）：按现有消息粗估的下一次请求输入 */
  const estimatedUsage = computed(() => {
    if (!contextWindowTokens.value) {
      return null;
    }
    return Math.min(100, Math.round((estimatedInputTokens.value / contextWindowTokens.value) * 100));
  });
  /**
   * 上下文用量（%）：优先真实「上次请求输入」，无 API usage 时用本地估算兜底。
   * 两个来源在 EnvInfoSection 分开展示；压缩阈值取两者较大值更稳妥。
   */
  const contextUsage = computed(() => {
    const last = lastRequestUsage.value;
    const estimated = estimatedUsage.value;
    if (last != null && estimated != null) {
      return Math.max(last, estimated);
    }
    return last ?? estimated;
  });

  /** 上下文用量悬浮说明：区分「上次请求输入」与「估算当前」（EnvInfoSection / 输入框底栏共用） */
  const contextUsageTitle = computed(() => {
    const { t } = i18n.global;
    const parts: string[] = [];
    if (lastRequestUsage.value != null && lastInputTokens.value != null) {
      parts.push(
        t("app.chat.context.lastRequestUsage", {
          tokens: lastInputTokens.value,
          usage: lastRequestUsage.value,
        }),
      );
    } else {
      parts.push(t("app.chat.context.lastRequestNoUsage"));
    }
    parts.push(
      t("app.chat.context.estimatedUsage", {
        tokens: estimatedInputTokens.value,
        usage: estimatedUsage.value ?? 0,
      }),
    );
    parts.push(t("app.chat.context.formula"));
    return parts.join("\n");
  });

  /** 缓存命中率（%）：缓存命中的输入 / 上次请求总输入；供应商不上报时为 null */
  const cacheHitRate = computed(() => {
    const input = lastInputTokens.value;
    const cached = lastCachedInputTokens.value;
    if (input == null || input <= 0 || cached == null) {
      return null;
    }
    return Math.min(100, Math.round((cached / input) * 1000) / 10);
  });

  /**
   * 目标预算消耗标签（如 12.3K/50K）：会话累计消耗 vs 目标 token 预算。
   * 预算仅 UI 展示对比；无目标或未设预算时为 null。
   */
  const goalBudgetLabel = computed(() => {
    const goal = sessionGoal.value;
    if (!goal?.tokenBudget) {
      return null;
    }
    return `${formatTokens(goalTotalTokens.value)}/${formatTokens(goal.tokenBudget)}`;
  });

  // ---------- 历史压缩域：发送前折叠 / 摘要卡 ----------
  const compressionDomain = createCompressionDomain({
    messages,
    sessionId,
    statusText,
    forceCompress,
    contextUsage: () => contextUsage.value,
  });

  let refreshGitSequence = 0;
  async function refreshGit() {
    const sequence = ++refreshGitSequence;
    const zen = window.vela;
    if (!zen?.git) {
      return;
    }
    const id = sessionId.value;
    const gitStore = useGitStore();
    const cwd = gitStore.cwd();
    if (!cwd) {
      repo.value = "";
      branch.value = "";
      return;
    }
    const info = await zen.git.info(cwd);
    // 扫描或切换仓库可能比 info IPC 更快，旧仓库结果不能覆盖当前会话。
    if (sequence !== refreshGitSequence || id !== sessionId.value || cwd !== gitStore.cwd()) return;
    repo.value = info.repo;
    branch.value = info.branch;
  }

  function appendMessage(message: ChatMessage) {
    messages.value.push(message);
  }

  // ---------- 自动会话标题：首条消息发送后记下，run 完成时用模型升级 ----------
  const autoTitleSessionId = ref("");
  const autoTitleUserText = ref("");

  async function maybeAutoTitle() {
    const zen = window.vela;
    if (!zen || !autoTitleSessionId.value || autoTitleSessionId.value !== sessionId.value) {
      return;
    }
    const targetId = autoTitleSessionId.value;
    const userText = autoTitleUserText.value;
    // 只升级一次；重复触发直接跳过
    autoTitleSessionId.value = "";
    const titleBefore = sessionName.value;
    // tsconfig lib 低于 es2023，不用 Array.prototype.findLast
    let lastReply: string | undefined;
    for (let i = messages.value.length - 1; i >= 0; i -= 1) {
      const message = messages.value[i];
      if (message?.role === "assistant") {
        lastReply = message.content;
        break;
      }
    }
    const title = await zen.session.autoTitle(userText, lastReply || undefined);
    // 等待期间切换会话或用户手动改过名 → 放弃
    if (!title || sessionId.value !== targetId || sessionName.value !== titleBefore) {
      return;
    }
    sessionName.value = title;
    void zen.session.rename(targetId, title);
    useWorkspaceStore().renameSessionLocal(targetId, title);
  }

  // ---------- 流事件网关：事件归约 + 审批/提问应答 ----------
  /** 切走当前会话前：若其仍在运行，快照消息进后台缓冲，切回时可恢复未落库的流式内容 */
  function stashRunningTranscript() {
    const bgStatus = sessionStatusStore.get(sessionId.value);
    if (
      isRunning.value ||
      bgStatus === "running" ||
      bgStatus === "needs_action"
    ) {
      backgroundTranscripts.stash(sessionId.value, messages.value);
    }
  }

  const {
    handleStreamEvent,
    approve,
    answerAsk,
    submitAsk,
    submitAskAnswers,
    dismissApproval,
    consumeBackgroundDispatch,
  } = createChatEventGateway({
    sessionId,
    messages,
    status,
    phase,
    statusText,
    lastError,
    isRunning,
    runStartedAt,
    isPaused,
    pausePending,
    insertActive,
    runSummary,
    lastDoneReason,
    currentStep,
    lastInputTokens,
    lastOutputTokens,
    lastCachedInputTokens,
    sessionTotalTokens,
    pendingApproval,
    pendingAsks,
    askAnswers,
    stashedAsks,
    stashedAnswers,
    stashedApprovals,
    pendingToolArgs,
    filesRevision,
    usedUpdateTasks,
    replySuggestion: applyReplySuggestion,
    queuedMessages: queue.queuedMessages,
    backgroundTranscripts,
    scheduleQueuedDispatch: queue.scheduleDispatch,
    onActFramework: (id, resolved) => runningFrameworks.value.set(id, resolved),
    refreshGit: () => {
      void refreshGit();
    },
    onRunFinished: (reason) => {
      runningGoalTextBySession.delete(sessionId.value);
      void maybeAutoTitle();
      void scheduleGoalAutoContinue(reason);
    },
    onBackgroundRunFinished: (id, reason) => {
      runningGoalTextBySession.delete(id);
      void (async () => {
        let continuation: "scheduled" | "paused" | "none" = "none";
        try {
          continuation = await scheduleBackgroundGoalAutoContinue(id, reason);
        } catch {
          // 后台目标读取失败仍提醒用户查看会话，不抛到流事件循环。
        }
        if (continuation === "scheduled" || reason === "cancelled") return;
        const key = continuation === "paused"
          ? "goalPaused"
          : reason === "error"
            ? "error"
            : reason === "max_steps"
              ? "stepLimit"
              : "done";
        notifyBackground(id, key);
      })();
    },
    onBackgroundNeedsAction: (id) => notifyBackground(id, "needsAction"),
    onUsage: (id, inputTokens, outputTokens) => {
      const goalText = runningGoalTextBySession.get(id);
      if (!goalText || goalTextBySession.get(id) !== goalText) return;
      const total = (goalUsageBySession.get(id) ?? 0)
        + Math.max(0, inputTokens) + Math.max(0, outputTokens);
      goalUsageBySession.set(id, total);
      if (sessionId.value === id) goalTotalTokens.value = total;
    },
  });

  /**
   * 面板内容绑定：信息卡 / Agent 树 / 进程按 chat 会话分桶（run 归属会话）；
   * 终端 / 浏览器 / 右栏 Tab 按工作区分桶——同一工作目录的会话共享面板现场。
   * 调用点：bootstrap（启动）/ newTask / loadSession（会话切换）/ setSessionWorkspace。
   */
  function bindPanelSessions() {
    useSessionInfoStore().ensureSession(sessionId.value);
    useAgentsStore().ensureSession(sessionId.value);
    useAgentProcessesStore().ensureSession(sessionId.value);
    useTerminalStore().bindWorkspaceScope(sessionWorkspaceId.value);
    // 右栏 Tab 先恢复（浏览器视图对齐依赖当前工作区的 Tab 布局），再恢复浏览器面板状态
    useRightPanelStore().bindWorkspaceScope(sessionWorkspaceId.value || "common", sessionId.value);
    useBrowserStore().bindWorkspaceScope(sessionWorkspaceId.value || "common");
  }

  function bootstrap(): () => void {
    const zen = window.vela;
    if (!zen) {
      status.value = "error";
      lastError.value = i18n.global.t("app.chat.bridgeNotInjected");
      statusText.value = lastError.value;
      return () => undefined;
    }

    void zen.app.info().then((info) => {
      appInfo.value = info;
    });
    void refreshGit();
    void useGitStore().refreshStatus();
    bindPanelSessions();

    return zen.agent.onEvent(handleStreamEvent);
  }

  // ---------- 插入对话（编辑分叉）与重试：从历史某条起重发，其后分支被替换 ----------
  /** 编辑插入锚点：被编辑的用户消息 id；发送前从该消息起截断旧分支 */
  const editAnchorId = ref("");

  /** 从某条消息起截断其后所有分支（内存 + 落库），编辑插入/重试共用 */
  async function truncateFrom(messageId: string) {
    const zen = window.vela;
    const index = messages.value.findIndex((item) => item.id === messageId);
    if (index < 0) {
      return;
    }
    const fromCreatedAt = messages.value[index].createdAt;
    messages.value = messages.value.slice(0, index);
    if (zen) {
      await zen.session.trimMessages(sessionId.value, fromCreatedAt);
    }
  }

  /** 编辑并插入对话：内容与附件/标注回填输入框，发送时从该消息处分叉 */
  function startEditFrom(message: ChatMessage) {
    const meta = message.meta as
      | {
          elementMarks?: Array<{ id: string; label: string; token: string; ref: unknown }>;
          attachments?: Array<{ name: string; path?: string }>;
        }
      | undefined;
    elementMarks.value = (meta?.elementMarks ?? []).map((item) => ({
      id: item.id,
      label: item.label,
      token: item.token,
      ref: item.ref as never,
    })) as typeof elementMarks.value;
    attachments.value = (meta?.attachments ?? []).map((item) => ({
      id: uuid(),
      name: item.name,
      path: item.path ?? "",
      size: 0,
      isImage: /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i.test(item.name),
    }));
    input.value = message.content;
    editAnchorId.value = message.id;
  }

  function cancelEdit() {
    editAnchorId.value = "";
  }

  /** 重试（重新生成）：从该消息所属轮次的用户消息起，同内容分叉重跑 */
  async function retryFrom(messageId: string) {
    if (isRunning.value) {
      return;
    }
    const index = messages.value.findIndex((item) => item.id === messageId);
    if (index < 0) {
      return;
    }
    let userIndex = -1;
    for (let i = index; i >= 0; i -= 1) {
      if (messages.value[i].role === "user") {
        userIndex = i;
        break;
      }
    }
    const origin = messages.value[userIndex];
    if (!origin) {
      return;
    }
    startEditFrom(origin);
    await send();
  }

  /**
   * 从某条消息分叉：主进程新建会话并复制到该消息为止的对话，原会话不变。
   * 返回新会话 id（失败返回空串，原因写进状态行），由调用方负责切过去。
   */
  async function forkFrom(messageId: string): Promise<string> {
    const zen = window.vela;
    if (!zen || !sessionId.value) {
      return "";
    }
    const result = await zen.session.fork(sessionId.value, messageId);
    if (!result.ok || !result.sessionId) {
      statusText.value = result.error || i18n.global.t("app.chat.forkFailed");
      return "";
    }
    return result.sessionId;
  }

  /**
   * 异常终止（失败/取消/步骤上限）后的「继续」：不截断历史，
   * 把之前轮次已完成的工作读进上下文后接着做，而不是像重试那样整轮重跑。
   */
  async function continueRun() {
    if (isRunning.value) {
      return;
    }
    await send(
      "继续。请先回顾上面的历史与已完成进度（必要时查看当前文件状态确认），接着完成剩余工作，不要重复已完成的操作。",
    );
  }

  /**
   * 「继续推进目标」（Goals 目标模式）：run 正常结束且目标 active 时的一键续跑，
   * 复用 continueRun 的保留历史语义并附带目标文本；单次手动触发，不自动循环。
   */
  function goalContinuationText(goal: SessionGoal) {
    return `继续推进目标：${goal.text}\n请先回顾上面的历史与已完成进度（必要时查看当前文件状态确认），接着朝该目标继续推进剩余工作，不要重复已完成的操作。`;
  }

  function trackGoalText(id: string, text: string | null) {
    if (!text) {
      goalTextBySession.delete(id);
      goalUsageBySession.delete(id);
    } else if (goalTextBySession.get(id) !== text) {
      goalTextBySession.set(id, text);
      goalUsageBySession.set(id, 0);
    }
    if (sessionId.value === id) goalTotalTokens.value = goalUsageBySession.get(id) ?? 0;
  }

  async function refreshGoalUsage(id: string, text: string): Promise<number> {
    const cached = goalUsageBySession.get(id) ?? 0;
    const zen = window.vela;
    if (!zen?.session.getGoalRuntime) return cached;
    try {
      const runtime = await zen.session.getGoalRuntime(id);
      // IPC 期间目标可能已被编辑或清除，旧结果不能覆盖新目标。
      if (goalTextBySession.get(id) !== text || runtime?.goalText !== text) return goalUsageBySession.get(id) ?? 0;
      const total = Math.max(goalUsageBySession.get(id) ?? 0, runtime.totalTokens);
      goalUsageBySession.set(id, total);
      if (sessionId.value === id && sessionGoal.value?.text === text) goalTotalTokens.value = total;
      return total;
    } catch {
      // 用当前会话的流式计数继续运行；下次打开会话时再从数据库恢复。
      return goalUsageBySession.get(id) ?? 0;
    }
  }

  async function continueGoal(auto = false) {
    const goal = sessionGoal.value;
    if (isRunning.value || !goal || goal.status !== "active") {
      return;
    }
    await send(goalContinuationText(goal), auto ? { autoGoal: true } : undefined);
  }

  function cancelGoalAutoTimer(id: string) {
    const timer = goalAutoTimers.get(id);
    if (timer === undefined) return;
    clearTimeout(timer);
    goalAutoTimers.delete(id);
  }

  function notifyBackground(id: string, kind: "done" | "error" | "needsAction" | "goalPaused" | "stepLimit") {
    if (sessionId.value === id) return;
    const request = window.vela?.session.notify?.(id, i18n.global.t(`chat.background.${kind}`));
    void request?.catch(() => undefined);
  }

  /** 仅步数上限代表本轮被迫截断；正常 stop 不足以证明目标未完成。 */
  async function scheduleGoalAutoContinue(reason: AgentDoneReason) {
    if (reason !== "max_steps" || queue.queuedMessages.value.length) return;
    const goal = sessionGoal.value;
    const id = sessionId.value;
    if (!goal?.autoContinue || goal.status !== "active") return;
    if (pendingApproval.value || pendingAsks.value.length || lastError.value) return;
    const used = await refreshGoalUsage(id, goal.text);
    const currentGoal = sessionGoal.value;
    if (
      sessionId.value !== id || currentGoal?.text !== goal.text ||
      currentGoal.status !== "active" || !currentGoal.autoContinue
    ) return;
    if (
      (goalAutoRuns.get(id) ?? 0) >= MAX_GOAL_AUTO_RUNS ||
      (currentGoal.tokenBudget != null && used >= currentGoal.tokenBudget)
    ) {
      void setSessionGoal({ ...currentGoal, status: "paused", autoContinue: false });
      return;
    }
    cancelGoalAutoTimer(id);
    const goalText = goal.text;
    goalAutoTimers.set(id, setTimeout(() => {
      goalAutoTimers.delete(id);
      const current = sessionGoal.value;
      if (
        sessionId.value !== id ||
        isRunning.value ||
        queue.queuedMessages.value.length ||
        pendingApproval.value ||
        pendingAsks.value.length ||
        lastError.value ||
        !current?.autoContinue ||
        current.status !== "active" ||
        current.text !== goalText ||
        (current.tokenBudget != null && (goalUsageBySession.get(id) ?? 0) >= current.tokenBudget)
      ) return;
      goalAutoRuns.set(id, (goalAutoRuns.get(id) ?? 0) + 1);
      void continueGoal(true);
    }, 400));
  }

  async function pauseGoalAutomation(id: string, goal: SessionGoal) {
    const paused: SessionGoal = { ...goal, status: "paused", autoContinue: false };
    if (sessionId.value === id) {
      if (sessionGoal.value?.text !== goal.text || sessionGoal.value.status !== "active") return;
      await setSessionGoal(paused);
    } else {
      const latest = await window.vela?.session.snapshot(id);
      if (latest?.session.goal?.text !== goal.text || latest.session.goal.status !== "active") return;
      await window.vela?.session.setGoal(id, paused);
      useWorkspaceStore().updateSessionGoalLocal(id, paused);
    }
  }

  /** 后台会话也按自己的目标、历史与预算续跑；前台状态不被旧会话覆盖。 */
  async function scheduleBackgroundGoalAutoContinue(
    id: string,
    reason: AgentDoneReason,
  ): Promise<"scheduled" | "paused" | "none"> {
    if (reason !== "max_steps" || stashedQueues.get(id)?.length) return "none";
    const zen = window.vela;
    if (!zen) return "none";
    const opened = await zen.session.snapshot(id);
    const goal = opened?.session.goal;
    if (!goal?.autoContinue || goal.status !== "active") return "none";
    if (stashedApprovals.has(id) || stashedAsks.get(id)?.length) return "none";
    trackGoalText(id, goal.text);
    const used = await refreshGoalUsage(id, goal.text);
    if (
      (goalAutoRuns.get(id) ?? 0) >= MAX_GOAL_AUTO_RUNS ||
      (goal.tokenBudget != null && used >= goal.tokenBudget)
    ) {
      await pauseGoalAutomation(id, goal);
      return "paused";
    }
    cancelGoalAutoTimer(id);
    goalAutoTimers.set(id, setTimeout(() => {
      goalAutoTimers.delete(id);
      void runBackgroundGoal(id, goal.text);
    }, 400));
    return "scheduled";
  }

  async function runBackgroundGoal(id: string, expectedGoalText: string) {
    const zen = window.vela;
    if (!zen || stashedQueues.get(id)?.length || stashedApprovals.has(id) || stashedAsks.get(id)?.length) return;
    if (sessionId.value === id) {
      const goal = sessionGoal.value;
      if (goal?.autoContinue && goal.status === "active" && goal.text === expectedGoalText && !isRunning.value) {
        goalAutoRuns.set(id, (goalAutoRuns.get(id) ?? 0) + 1);
        void continueGoal(true);
      }
      return;
    }
    const opened = await zen.session.snapshot(id);
    const goal = opened?.session.goal;
    if (!opened || !goal?.autoContinue || goal.status !== "active" || goal.text !== expectedGoalText) return;
    if (sessionId.value === id || sessionStatusStore.get(id) !== "done") return;
    const used = await refreshGoalUsage(id, goal.text);
    if (goal.tokenBudget != null && used >= goal.tokenBudget) {
      await pauseGoalAutomation(id, goal);
      return;
    }
    const latest = await zen.session.snapshot(id);
    if (
      !latest?.session.goal?.autoContinue || latest.session.goal.status !== "active" ||
      latest.session.goal.text !== expectedGoalText || sessionId.value === id
    ) return;
    const previous = autoModes.value[id] ? lastAutoRoute(latest.messages) : undefined;
    const userMessage = goalContinuationText(goal);
    // Goal runs require native tools. Keep the exact previous model even when
    // another session is active. Never switch providers on an unattended resume.
    if (previous && (previous.framework !== "vela" ||
        !useModelsStore().findEnabledModel(previous.providerId, previous.modelId)?.model.capabilities?.toolCall)) {
      await pauseGoalAutomation(id, goal);
      notifyBackground(id, "goalPaused");
      return;
    }
    goalAutoRuns.set(id, (goalAutoRuns.get(id) ?? 0) + 1);
    runningGoalTextBySession.set(id, goal.text);
    sessionStatusStore.set(id, "running");
    try {
      const result = await zen.agent.run({
        sessionId: id,
        userMessage,
        background: true,
        workspaceId: opened.session.workspaceId ?? "common",
        workspaceRoot: useWorkspaceStore().pathOf(opened.session.workspaceId ?? "common") ?? "",
        providerId: previous?.providerId ?? opened.session.modelProviderId ?? undefined,
        model: previous?.modelId ?? opened.session.modelId ?? undefined,
        ...(previous ? {
          fixedModel: true,
          collaborationEnabled: previous.collaborationEnabled,
          display: { content: userMessage, meta: { autoRoute: {
            ...previous, planModelId: undefined, reason: "continue", rules: [...previous.rules],
          } } },
        } : {}),
        history: buildHistory(nativeTranscript(latest.messages)),
      });
      if (!result.ok) {
        runningGoalTextBySession.delete(id);
        sessionStatusStore.set(id, "error");
        notifyBackground(id, "error");
      }
    } catch {
      runningGoalTextBySession.delete(id);
      sessionStatusStore.set(id, "error");
      notifyBackground(id, "error");
    }
  }

  // 独立消息直接走已有队列。保留输入框草稿、附件和编辑锚点，准备失败时队列仍可重试。
  function sendBrowserAnnotations(items: BrowserAnnotation[], scope: string) {
    if (!items.length || items.some(item => !item.note.trim()) || !window.vela || switchInFlight || scope !== sessionWorkspaceId.value ||
        isPreparing.value || editAnchorId.value) return false;
    const { text, marks } = annotationMessage(items);
    queue.enqueue(text, [], marks);
    if (!isRunning.value && queue.queuedMessages.value.length === 1) {
      void queue.dispatch(queue.queuedMessages.value[0]!.id);
    }
    return true;
  }

  /**
   * 发送消息：重入保护 + 实际发送。
   *
   * 发送流程前面有多次 await（等会话切换、补建会话、刷新模型、分叉截断），这段窗口里
   * 运行态还是 idle，快速重复触发（双击发送按钮、Enter 连按）会各自追加一条内容相同的
   * 用户气泡并各起一次 run。重复触发直接忽略——输入框内容还没被清，重按即可。
   *
   * 准备态按会话 ID 记录：当前会话立即显示反馈，切换后不会把 A 的准备态显示到 B。
   * 消息被接收后改由 isRunning 判断，同会话再发进队列，其它会话可独立发送。
   */
  async function send(overrideText?: string, options?: SendOptions) {
    // 队列属于当前会话，不能等切换结束后再把它发到目标会话。
    if (options?.queued && (switchInFlight || isRunning.value)) return;
    if (switchInFlight) {
      // 计划批准、继续等指令只属于原会话。普通输入也不能在切换失败时误发给原会话，
      // 或把切换后恢复的另一份草稿当作本次提交。
      if (overrideText != null || editAnchorId.value) return;
      const previous = sessionId.value;
      const seq = switchSeq;
      const text = input.value;
      await switchInFlight.catch(() => undefined);
      if (seq !== switchSeq || previous === sessionId.value || text !== input.value ||
          attachments.value.length || elementMarks.value.length) return;
    }
    const id = sessionId.value;
    if (preparingSendIds.value.has(id)) return;
    if (
      !isRunning.value &&
      window.vela &&
      ((options?.queued?.item.text ?? overrideText ?? input.value).trim() ||
        (options?.queued ? options.queued.item.attachments?.length : attachments.value.length))
    ) {
      preparingSendIds.value = new Set(preparingSendIds.value).add(id);
    }
    try {
      await sendOnce(overrideText, options);
    } finally {
      finishPreparing(id);
    }
  }

  /**
   * 发送消息。overrideText 提供时（「继续」续跑 / 计划批准）以该文本为消息内容：
   * 不读输入框草稿、不带附件/技能/元素标注、不清空任何 composer 状态，
   * 且保留全部历史（不截断分叉），让 Agent 读完之前的进度后接着做。
   */
  async function sendOnce(overrideText?: string, options?: SendOptions) {
    const queued = options?.queued;
    const snapshot = queued?.item.selection;
    const selected = snapshot?.framework ?? framework.value;
    const cli = snapshot ? snapshot.runtimeCli : sessionRuntimeCli.value;
    const remote = selected === "deepseek-superagent";
    const auto = !cli && selected === "vela" && (snapshot ? snapshot.autoAgent === true : autoAgent.value);
    const selection = snapshot ?? { ...(auto ? effectiveSelection.value : activeModelSelection.value) };
    // A manual effort can be incompatible with the automatically selected model.
    const requestedEffort = auto ? undefined : effort.value;
    const blocked = (key: string) => {
      lastError.value = i18n.global.t(key);
      statusText.value = lastError.value;
      if (!isRunning.value) status.value = "error";
    };
    const continued = overrideText != null;
    const fromComposer = !queued && !continued;
    const zen = window.vela;
    const seq = switchSeq;
    const text = (queued?.item.text ?? overrideText ?? input.value).trim();
    const messageAttachments = queued ? (queued.item.attachments ?? []) : continued ? [] : attachments.value;
    if (!zen || (!text && !messageAttachments.length)) return;

    const messageMarks = queued ? (queued.item.elementMarks ?? []) : continued ? [] : elementMarks.value;
    if (!isAgentFrameworkId(selected)) return blocked("framework.unknown");
    if (selected !== "vela" && (messageAttachments.length || messageMarks.length)) return blocked("framework.text");
    if (remote && fromComposer && editAnchorId.value) return blocked("framework.noEdit");
    if (remote && options?.autoGoal) return;
    // 历史编辑只能在空闲时显式提交；运行中不把编辑稿变成普通队列消息。
    if (fromComposer && editAnchorId.value && isRunning.value) {
      statusText.value = i18n.global.t("chat.insertEditRunning");
      return;
    }
    // 新一轮开始：上一轮的建议回复（占位提示）随即作废，不会被 Tab 填进新轮次
    retireReplySuggestion(sessionId.value);
    // 运行中默认排队（不打断当前 run，正常结束后按序自动续发）；
    // 「立即插入」由队列条目的插入按钮承担（打断 → 先跑这条 → 自动恢复）
    if (isRunning.value) {
      // 「继续」/计划批准等系统续发只带文本：空文本即无内容可排队；
      // 普通发送的纯附件消息（text 为空）照常入队
      if (!text && (continued || !attachments.value.length)) {
        return;
      }
      if (fromComposer) {
        queue.enqueue(
          text,
          messageAttachments,
          elementMarks.value.filter((mark) => text.includes(mark.token)),
        );
        input.value = "";
        attachments.value = [];
        elementMarks.value = [];
      } else {
        queue.enqueue(text);
      }
      statusText.value = i18n.global.t("chat.queued.hint");
      return;
    }
    // Resolve Auto before changing mode, trimming an edit branch or consuming a
    // queued item. Missing capabilities must leave the user's work intact.
    const modelsStore = useModelsStore();
    if (auto && !modelsStore.providers.length) {
      await modelsStore.refresh();
      if (seq !== switchSeq) return;
    }
    const approving = options?.approvePlan === true || text.startsWith(PLAN_APPROVAL_MESSAGE);
    const route = auto ? resolveAuto(
      selection.providerId ? selection : effectiveSelection.value,
      text, messageAttachments, !!messageMarks.length, continued, approving,
    ) : null;
    if (auto && !route) {
      return blocked(messageAttachments.some(file => file.isImage) ? "framework.autoVision" : "framework.autoUnavailable");
    }
    const awaitingPlan = route?.planner === "pending";
    const editAnchor = fromComposer && editAnchorId.value;
    const engine = awaitingPlan ? "vela" : route?.framework ?? selected;
    const native = engine === "vela" && !cli;
    // 计划批准：主进程识别「批准执行」后会把会话切回 interactive。UI 同步切换，
    // 使本次请求以及上下文窗口按 Act 阶段模型解析——否则批准后仍按 Plan 模型
    // 的窗口算上下文额度（两个模型窗口不同时百分比会明显失真）。
    if (sessionMode.value === "plan" && approving) {
      sessionMode.value = "interactive";
    }
    // 只有用户提交 composer 内的历史编辑才截断分支。队列不读、不清编辑锚点。
    if (fromComposer && editAnchorId.value) {
      await truncateFrom(editAnchorId.value);
      if (seq !== switchSeq) return;
      editAnchorId.value = "";
    } else if (continued) {
      editAnchorId.value = "";
    }
    // 免登录可用：会话与本地 Agent 功能不依赖 GitHub；仅云同步等账号功能需登录

    // 首发消息前补建持久会话（启动后的本地会话此前不在库里，会报 session not found）
    if (!(await ensurePersistedSession())) return;

    if (!auto && !remote && !cli && (!modelsStore.selection.providerId || !modelsStore.selection.modelId)) {
      await modelsStore.refresh();
    }

    // 上述 await 期间用户又切换了会话：放弃本次发送。
    // 此时还没清输入框，消息内容不丢，切换完成后重按发送即可
    if (seq !== switchSeq) {
      return;
    }

    const attachmentRefs: AttachmentRef[] = messageAttachments.map((item) => ({
      name: item.name,
      path: item.path,
    }));

    // 模型自动路由：开启后按本次请求特征（文本/图片/上下文估算）选推荐模型。
    // 仅改内存里的会话级覆盖（不落主进程 IPC），下次发送会重新路由
    if (!auto && !snapshot && native && modelsStore.autoRoute && modelsStore.routingCandidates.length) {
      const decision = routeModel(modelsStore.routingCandidates, {
        text,
        hasImages: messageAttachments.some((item) => item.isImage),
        // Agent 对话默认需要工具调用（模型未启用 toolCall 时路由函数会回退）
        needsTools: true,
        estimatedTokens: estimatedInputTokens.value,
      });
      if (decision) {
        sessionModel.value = { providerId: decision.providerId, modelId: decision.modelId };
        modelsStore.noteRouting(decision);
      }
    }

    const target = route ?? (snapshot || (selection.modelId && !(native && (modelsStore.autoRoute || approving)))
      ? selection : { ...activeModelSelection.value });
    if (engine !== "vela" && !remote) {
      const enabled = modelsStore.findEnabledModel(target.providerId, target.modelId);
      if (!enabled?.model.capabilities?.toolCall || enabled.provider.authMode === "chatgpt-oauth") {
        return blocked("framework.model");
      }
    }
    // 自动路由后再验证实际供应商，避免把已失效的登录状态用于发送。
    const fastProvider = !auto && native && !snapshot && fastMode.value && fastModeAvailable.value ? fastProviderId.value : null;
    let useFast = false;
    if (fastProvider) {
      const available = await hasCodexOAuth(fastProvider);
      if (seq !== switchSeq) return;
      if (fastProvider === fastProviderId.value) {
        if (!available) {
          verifiedFastProviderId.value = null;
          fastMode.value = false;
        }
        useFast = available && fastMode.value && fastModeAvailable.value;
      }
    }

    // 已被编辑/移除的队列条目不再发送；准备未完成时不出队。
    if (queued && (isRunning.value || !queued.take())) return;

    // 技能已以内联 token（/skill:名称）写在正文里，随消息直接发给 Agent；
    // meta.skills 供气泡渲染 tag（正文展示时会隐藏 token）
    const skills = extractSkills(text);
    // 输入框上方「本会话调用」tag：用户随消息携带的技能即刻可见
    if (skills.length) {
      useSkillUsageStore().noteSkills(sessionId.value, skills.map((item) => item.name));
    }
    // `$el:id` 链接展开为完整元素描述，便于 Agent 定位
    const usedMarks = messageMarks.filter((mark) => text.includes(mark.token));
    const agentText = expandBrowserElementTokens(text, usedMarks);

    lastError.value = "";
    lastDoneReason.value = null;
    runSummary.value = null;
    currentStep.value = null;
    // 不清空 lastInputTokens/lastOutputTokens：既是运行中的上下文统计，
    // 也是下一次发送判断超限压缩的依据（清空会让 overThreshold 永远不触发）
    // 系统续发和队列发送都不消费 composer 状态。
    if (fromComposer) {
      input.value = "";
      attachments.value = [];
      elementMarks.value = [];
    }
    sessionStatusStore.set(sessionId.value, "running");
    useAgentsStore().ensureSession(sessionId.value);
    useAgentProcessesStore().ensureSession(sessionId.value);

    // 上传的文件收进悬浮面板「参考 · 用户」（按路径去重）
    if (attachmentRefs.length) {
      const sessionInfo = useSessionInfoStore();
      for (const att of attachmentRefs) {
        sessionInfo.addReference(sessionId.value, {
          id: "",
          title: att.name,
          url: att.path,
          source: "user",
        });
      }
    }

    if (!remote && sessionName.value === i18n.global.t("app.chat.newSession")) {
      const first =
        referenceSummary(text) || skills[0]?.name || attachmentRefs[0]?.name || i18n.global.t("app.chat.newSession");
      sessionName.value = first.slice(0, 24) + (first.length > 24 ? "…" : "");
      // 侧栏标题同步：落库 + 本地分组刷新
      void zen.session.rename(sessionId.value, sessionName.value);
      useWorkspaceStore().renameSessionLocal(sessionId.value, sessionName.value);
      // 首次发送即记录，run 完成后用模型生成更好的标题
      if (text && !remote) {
        autoTitleSessionId.value = sessionId.value;
        autoTitleUserText.value = referenceSummary(text);
      }
    }

    // 用户消息 meta：本地气泡与 main 落库共用（skills/attachments/elementMarks 三段条件拼接）
    const userMeta: Record<string, unknown> = {
      ...(route ? { autoRoute: route } : {}),
      ...(engine !== "vela" ? { framework: engine } : {}),
      ...(skills.length ? { skills } : {}),
      ...(attachmentRefs.length ? { attachments: attachmentRefs } : {}),
      ...(usedMarks.length
        ? {
            elementMarks: usedMarks.map((mark) => ({
              id: mark.id,
              label: mark.label,
              token: mark.token,
              ref: mark.ref,
            })),
          }
        : {}),
    };

    // 该 id 同时交给 main 落库（display.id）：切走再切回运行中的会话时，
    // 数据库前缀与后台缓冲按 id 合并，同一条发送不会出现两个气泡。
    const userMessageId = uuid();
    appendMessage({
      id: userMessageId,
      role: "user",
      content: text,
      createdAt: Date.now(),
      meta: userMeta,
    });
    if (!options?.autoGoal) {
      cancelGoalAutoTimer(sessionId.value);
      goalAutoRuns.delete(sessionId.value);
    }
    // 发起对话即置顶：main 落库时会同步 updated_at，本地侧栏排序也立即跟上
    useWorkspaceStore().touchSessionLocal(sessionId.value);

    status.value = "thinking";
    isPaused.value = false;
    usedUpdateTasks.value = false;
    pendingApproval.value = null;
    phase.value = "thinking";
    statusText.value = i18n.global.t("app.chat.thinking");
    const runSessionId = sessionId.value;
    runningFrameworks.value.set(runSessionId, cli ? "cli" : awaitingPlan ? "planning" : engine);
    if (!remote && sessionGoal.value?.status === "active") {
      trackGoalText(runSessionId, sessionGoal.value.text);
      runningGoalTextBySession.set(runSessionId, sessionGoal.value.text);
    } else {
      runningGoalTextBySession.delete(runSessionId);
    }
    finishPreparing(runSessionId);

    // 滚动摘要 + 超限双保险：上下文用量达到阈值（或已开启压缩）时折叠旧轮次
    const focus = compressFocus.value.trim();
    const compression = native || cli
      ? compressionDomain.prepareCompression(focus || undefined).compression
      : { compressed: false, turns: [] };
    // 焦点一次性：仅随真正发生的这次压缩消费；本次未触发则留给下次
    if (compression.compressed && focus) {
      compressFocus.value = "";
    }

    // IPC 抛错与 {ok:false} 同路处理：不复位的话 status 会卡在 thinking，
    // 之后发送全被 isRunning 守卫拦进队列（无反馈），侧栏也一直「进行中」
    let result: { ok: boolean; error?: string; code?: string };
    try {
      result = await zen.agent.run({
        sessionId: runSessionId,
        userMessage: agentText,
        workspaceRoot: workspaceRoot.value,
        workspaceId: sessionWorkspaceId.value,
        ...(engine !== "vela" ? { framework: engine } : {}),
        ...(snapshot && !auto && native && target.providerId && target.modelId ? { fixedModel: true } : {}),
        providerId: remote || cli ? undefined : target.providerId || undefined,
        model: remote || cli ? undefined : target.modelId || undefined,
        expertMode: native && !auto && expertModes.value[runSessionId] === true,
        ...(awaitingPlan ? {
          planRouting: { nativeOnly: !!editAnchor || sessionGoal.value?.status === "active", team: explicitTeamPreference(text) },
        } : route?.reason === "continue" ? { autoPlan: false } : {}),
        collaborationEnabled: native && (route?.collaborationEnabled ?? collaborationModes.value[runSessionId] ?? expertModes.value[runSessionId] === true),
        reasoningEffort: requestedEffort,
        ...(useFast ? { fastMode: true } : {}),
        attachments: attachmentRefs.length ? attachmentRefs : undefined,
        history: compression.turns,
        // 展示版消息（原始正文 + meta）：main 落库优先用它，气泡 tag（元素/技能/附件）
        // 切会话/重启后才能恢复；「继续」等系统续发不带 composer 状态。
        // Auto 的系统续发也持久化选择结果。过桥前转为普通对象，避免 Proxy 无法克隆。
        display: continued && !auto
          ? undefined
          : {
              id: userMessageId,
              content: text,
              meta: JSON.parse(JSON.stringify(userMeta)) as Record<string, unknown>,
            },
        // 计划模式批准标记：main 侧识别后把会话切回 interactive 再继续执行
        approvePlan: options?.approvePlan === true ? true : undefined,
        // 会话底座：null 不传 = main 走 API；外部 CLI 由 main 校验安装与权限模式
        ...(cli ? { runtimeCli: cli } : {}),
      });
    } catch (error) {
      result = {
        ok: false,
        error: error instanceof Error ? error.message : i18n.global.t("app.chat.runFailed"),
      };
    }

    if (!result.ok) {
      runningGoalTextBySession.delete(runSessionId);
      if (sessionId.value === runSessionId) {
        if (result.code === "remote_not_sent") {
          messages.value = messages.value.filter((item) => item.id !== userMessageId);
          if (queued) queue.queuedMessages.value.unshift(queued.item);
          else if (!input.value && fromComposer) input.value = text;
        }
        status.value = "error";
        lastError.value = result.error ?? i18n.global.t("app.chat.runFailed");
        statusText.value = lastError.value;
      }
      // run 未启动就没有 done 事件兜底，侧栏运行态必须在此落终态
      sessionStatusStore.set(runSessionId, "error");
    }
  }

  async function cancel() {
    const zen = window.vela;
    if (!zen || !isRunning.value) {
      return;
    }
    const id = sessionId.value;
    let result: { ok: boolean; error?: string };
    try { result = await zen.agent.cancel(id); }
    catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : i18n.global.t("app.chat.runFailed") };
    }
    if (sessionId.value !== id) return;
    if (!result.ok) {
      // 主进程已无此 run（渲染层重载后状态失联等）：本地直接落终态，
      // 否则会话永远停在「运行中」，停止按钮看似失灵
      const failed = !!result.error && result.error !== "session not running";
      status.value = failed ? "error" : "idle";
      phase.value = "answering";
      isPaused.value = false;
      insertActive.value = false;
      if (failed) lastError.value = result.error ?? "";
      statusText.value = failed ? lastError.value : i18n.global.t("app.chat.stopped");
      sessionStatusStore.set(id, failed ? "error" : "done");
    }
  }

  function handleControlFailure(error?: string) {
    if (error !== "session not running") {
      // 通信失败不代表任务已停止，保留真实状态供用户重试。
      statusText.value = error || i18n.global.t("app.chat.runFailed");
      return;
    }
    status.value = "idle";
    phase.value = "answering";
    isPaused.value = false;
    insertActive.value = false;
    statusText.value = i18n.global.t("app.chat.stopped");
    sessionStatusStore.set(sessionId.value, "done");
  }

  async function pause() {
    const zen = window.vela;
    if (!zen || !isRunning.value || pausePending.value) return;
    const id = sessionId.value;
    const request = ++pauseRequest;
    pausePending.value = true;
    statusText.value = i18n.global.t("chat.pausing");
    let result;
    try {
      result = await zen.agent.pause(id);
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : undefined };
    }
    if (result.ok || request !== pauseRequest || id !== sessionId.value || !pausePending.value) return;
    pausePending.value = false;
    handleControlFailure(result.error);
  }

  async function resume() {
    const zen = window.vela;
    if (!zen || !isPaused.value) {
      return;
    }
    const id = sessionId.value;
    let result;
    try {
      result = await zen.agent.resume(id);
    } catch (error) {
      result = { ok: false, error: error instanceof Error ? error.message : undefined };
    }
    if (!result.ok && id === sessionId.value && isPaused.value) handleControlFailure(result.error);
  }

  /**
   * 会话切换序号：loadSession/newTask 是多步异步（open/create 在前、状态赋值在后），
   * 快速连续点击时慢的那个后返回会覆盖新会话的选中态与草稿（选中异常、输入内容丢失）。
   * 每次切换递增，await 返回后序号不一致说明已有更新的切换，本次结果整体丢弃。
   */
  let switchSeq = 0;
  /** 进行中的会话切换：send 期间若正在切会话，需等待其完成再读当前会话状态 */
  let switchInFlight: Promise<unknown> | null = null;

  /**
   * 切换/新建会话时的运行态复位（消息、输入、队列由调用方各自处理：
   * 队列随会话暂存/恢复，不在复位里清空）
   */
  function resetRunState() {
    status.value = "idle";
    phase.value = "answering";
    isPaused.value = false;
    insertActive.value = false;
    editAnchorId.value = "";
    usedUpdateTasks.value = false;
    pendingApproval.value = null;
    pendingAsks.value = [];
    askAnswers.value = {};
    statusText.value = "";
    lastError.value = "";
    lastInputTokens.value = null;
    lastOutputTokens.value = null;
    lastCachedInputTokens.value = null;
    sessionTotalTokens.value = 0;
    goalTotalTokens.value = 0;
    currentStep.value = null;
    lastDoneReason.value = null;
    runSummary.value = null;
    forceCompress.value = false;
    compressFocus.value = "";
    pendingToolArgs.clear();
  }

  /** 首发消息前补建持久会话：沿用当前 id，避免 agent:run 因会话不在库里报 session not found */
  async function ensurePersistedSession(): Promise<boolean> {
    const zen = window.vela;
    if (!zen) return false;
    if (sessionPersisted.value) return true;
    const id = sessionId.value;
    const workspaceId = sessionWorkspaceId.value;
    const model = sessionModel.value;
    // 建库期间可切换会话，所有要补写的值都必须来自发起创建的草稿。
    const plan = planModel.value;
    const act = actModel.value;
    const paired = pairMode.value;
    const runtime = sessionRuntimeCli.value;
    const engine = framework.value;
    const mode = sessionMode.value;
    const goal = sessionGoal.value;
    try {
      const record = await zen.session.create(workspaceId, id);
      if (sessionId.value === id) {
        sessionPersisted.value = true;
        if (autoAgent.value) rememberAuto(id, true);
      }
      useWorkspaceStore().appendSessionLocal(workspaceId, record);
      // 首发补建时，把此前仅在内存里的会话模型覆盖一并落库
      if (model) {
        await zen.session.setModel(
          id,
          model.providerId,
          model.modelId,
        );
      }
      if (plan) await zen.session.setPhaseModel(id, "plan", plan.providerId, plan.modelId);
      if (act) await zen.session.setPhaseModel(id, "act", act.providerId, act.modelId);
      // 补建时保留用户在本地草稿会话中切换的 P/A 状态
      if (!paired) await zen.session.setPairMode(id, false);
      // 未持久化阶段切过的会话模式同样补落库（interactive 是缺省，无需写）
      if (mode !== "interactive") {
        await zen.session.setMode(id, mode);
      }
      // 未持久化阶段选过的外部 CLI 底座同样补落库
      if (runtime) {
        await zen.session.setRuntimeCli(id, runtime);
      } else if (engine !== "vela") {
        await zen.session.setRuntimeCli(id, null, engine);
      }
      // 未持久化阶段设定的会话目标同样补落库（过桥前先序列化成纯对象，防响应式 Proxy）
      if (goal) {
        await zen.session.setGoal(id, toPlain(goal));
      }
      return true;
    } catch (error) {
      if (sessionId.value === id) {
        lastError.value = i18n.global.t("app.chat.createSessionFailed", {
          error: error instanceof Error ? error.message : i18n.global.t("app.chat.unknownError"),
        });
        statusText.value = lastError.value;
      }
      return false;
    }
  }

  /** 新会话：正常入口立即建库；删除当前会话后仅重置为空白草稿 */
  async function newTask(workspaceId?: string, persist = true) {
    const run = doNewTask(workspaceId, persist);
    switchInFlight = run;
    try {
      await run;
    } finally {
      if (switchInFlight === run) {
        switchInFlight = null;
      }
    }
  }

  async function doNewTask(workspaceId?: string, persist = true) {
    const workspaceStore = useWorkspaceStore();
    const target = workspaceId || sessionWorkspaceId.value;
    const preference = chatDefaultFramework(target);
    const preferred = preference === "auto" ? "vela" : preference;
    const zen = window.vela;
    const inheritedModel = sessionModel.value ? { ...sessionModel.value } : null;
    // 正常新建时保留旧会话现场；删除后的重置不再保存已删除会话的草稿。
    if (persist) flushDraft();
    const seq = ++switchSeq;
    const inputAtSwitch = input.value;
    if (persist) {
      stashComposerDraft();
      stashQueuedMessages();
    }

    // 先建库再切状态：创建失败时保留当前现场并提示。
    // 会话 id 由渲染层生成（uuidv7），保证每个会话有唯一 key，不依赖 DB 兜底
    const newId = uuidv7();
    let record: SessionRecord | undefined;
    if (zen && persist) {
      try {
        record = await zen.session.create(target, newId);
        if (preferred !== "vela") {
          await zen.session.setRuntimeCli(record.id, null, preferred);
          record.framework = preferred;
        }
      } catch (error) {
        if (seq !== switchSeq) return;
        lastError.value = i18n.global.t("app.chat.createSessionFailed", {
          error: error instanceof Error ? error.message : i18n.global.t("app.chat.unknownError"),
        });
        statusText.value = lastError.value;
        return;
      }
    }
    // 创建期间用户又点了其他会话：丢弃本次新建，避免覆盖新的选中态
    if (seq !== switchSeq) {
      return;
    }
    if (record && inheritedModel && zen) {
      try {
        await zen.session.setModel(record.id, inheritedModel.providerId, inheritedModel.modelId);
        record = { ...record, modelProviderId: inheritedModel.providerId, modelId: inheritedModel.modelId };
      } catch (error) {
        if (seq !== switchSeq) return;
        lastError.value = i18n.global.t("app.chat.createSessionFailed", {
          error: error instanceof Error ? error.message : i18n.global.t("app.chat.unknownError"),
        });
        statusText.value = lastError.value;
        return;
      }
      if (seq !== switchSeq) return;
    }
    // 切换窗口内用户继续输入：保留刚输入的内容，不被新会话的清空覆盖
    const typedDuringSwitch = input.value !== inputAtSwitch;

    if (persist) {
      // 正常切走时保留后台运行现场；删除时丢弃已删除会话的本地缓存。
      stashRunningTranscript();
      stashPendingAsks();
      stashPendingApproval();
    } else {
      const deletedId = sessionId.value;
      cancelGoalAutoTimer(deletedId);
      stashedDrafts.delete(deletedId);
      stashedQueues.delete(deletedId);
      runningFrameworks.value.delete(deletedId);
      if (autoModes.value[deletedId]) rememberAuto(deletedId, false);
      stashedAsks.delete(deletedId);
      stashedAnswers.delete(deletedId);
      stashedApprovals.delete(deletedId);
      replySuggestions.value.delete(deletedId);
      retiredReplyRounds.delete(deletedId);
      backgroundTranscripts.drop(deletedId);
      sessionStatusStore.clear(deletedId);
      // 已删除的会话不再有 run：丢弃它的 Agent 树，避免子任务节点残留在面板
      useAgentsStore().dropSession(deletedId);
    }

    messages.value = [];
    if (!typedDuringSwitch) {
      input.value = "";
    }
    attachments.value = [];
    elementMarks.value = [];
    queue.queuedMessages.value = [];
    resetRunState();
    sessionName.value = i18n.global.t("app.chat.newSession");
    sessionModel.value = inheritedModel;
    planModel.value = null;
    actModel.value = null;
    pairMode.value = true;
    sessionMode.value = "interactive";
    sessionRuntimeCli.value = null;
    framework.value = preferred;
    sessionGoal.value = null;

    sessionWorkspaceId.value = target;
    workspaceStore.setActive(target);
    if (record) {
      sessionId.value = record.id || newId;
      sessionPersisted.value = true;
      workspaceStore.appendSessionLocal(target, record);
    } else {
      sessionId.value = newId;
      sessionPersisted.value = false;
    }
    if (preference === "auto") rememberAuto(sessionId.value, true);
    // 面板状态分桶切换：旧会话面板内容入桶，新会话恢复初始态
    // （不能用 clear()：那会清掉全部会话的桶，切回旧会话就恢复不了了）
    bindPanelSessions();
    restorePendingAsks(sessionId.value);
    restorePendingApproval(sessionId.value);
    void refreshGit();
    void useGitStore().refreshStatus();
  }

  /** 打开历史会话：运行中的会话切到后台继续跑，事件按 sessionId 过滤不会串流 */
  async function loadSession(record: SessionRecord) {
    const run = doLoadSession(record);
    switchInFlight = run;
    try {
      await run;
    } finally {
      if (switchInFlight === run) {
        switchInFlight = null;
      }
    }
  }

  async function doLoadSession(record: SessionRecord) {
    const zen = window.vela;
    if (!zen) {
      return;
    }
    if (record.id === sessionId.value) {
      // 慢请求还在等待时点回当前会话，用户最后一次选择仍应生效。
      if (switchInFlight) switchSeq++;
      return;
    }
    // 切换前先同步落草稿：此时 sessionId 还是旧会话，输入内容归属正确；
    // 原实现放在 await session.open 之后，快速连续切换时会把输入写串
    flushDraft();
    const seq = ++switchSeq;
    const inputAtSwitch = input.value;
    // 旧会话的草稿与插入队列在此刻入桶（切换异步窗口内用户可能继续输入，
    // 那部分内容保留给目标会话，不进旧会话暂存）
    stashComposerDraft();
    stashQueuedMessages();

    // 先读无副作用快照，等会话工作树加载完成后再切可见会话与浏览器 scope。
    let found: Awaited<ReturnType<typeof zen.session.open>> | null = null;
    const deadline = Date.now() + SWITCH_TIMEOUT_MS;
    try {
      if (zen.session.history) {
        const history = await withTimeout(zen.session.history(record.id), SWITCH_TIMEOUT_MS);
        // 快速切换时，过时的数 MB 工具结果不必再解析。
        if (!history || seq !== switchSeq) return;
        found = { session: history.session, messages: history.messages.map(unpackHistoryMessage) };
      } else {
        found = await withTimeout(
          zen.session.snapshot ? zen.session.snapshot(record.id) : zen.session.open(record.id),
          SWITCH_TIMEOUT_MS,
        );
      }
      if (!found || seq !== switchSeq) return;
      trackGoalText(record.id, found.session.goal?.text ?? null);
      // 快照、工作树和目标读取共用同一个超时预算，避免任一 IPC 卡住后锁死发送。
      await withTimeout(Promise.all([
        useSessionWorktreeStore().load(record.id),
        found.session.goal ? refreshGoalUsage(record.id, found.session.goal.text) : undefined,
      ]), Math.max(0, deadline - Date.now()));
    } catch (error) {
      // 主进程繁忙/超时：保留当前会话，明确告诉用户没切过去，不静默卡住
      if (seq === switchSeq) {
        lastError.value = error instanceof Error ? error.message : i18n.global.t("app.chat.unknownError");
        statusText.value = lastError.value;
      }
      return;
    }
    if (seq !== switchSeq) return;
    // 切换窗口内用户继续输入：保留刚输入的内容，不被目标会话草稿覆盖
    const typedDuringSwitch = input.value !== inputAtSwitch;
    // 切走前快照：旧会话（此时 sessionId.value 还是旧 id）仍在后台运行时，
    // 把未落库的流式消息存进后台缓冲
    stashRunningTranscript();
    stashPendingAsks();
    stashPendingApproval();
    sessionId.value = record.id;
    sessionPersisted.value = true;
    // 重新打开即视为已读：清除侧栏「已完成 / 失败」结果圆点
    sessionStatusStore.markSeen(record.id);
    sessionName.value = found.session.title;
    sessionWorkspaceId.value = found.session.workspaceId ?? "common";
    // 恢复该会话的模型覆盖；无覆盖时跟随全局默认
    sessionModel.value =
      found.session.modelProviderId && found.session.modelId
        ? { providerId: found.session.modelProviderId, modelId: found.session.modelId }
        : null;
    if (sessionModel.value) rememberSessionModel(sessionModel.value);
    planModel.value = found.session.planModelProviderId && found.session.planModelId
      ? { providerId: found.session.planModelProviderId, modelId: found.session.planModelId } : null;
    actModel.value = found.session.actModelProviderId && found.session.actModelId
      ? { providerId: found.session.actModelProviderId, modelId: found.session.actModelId } : null;
    // 恢复该会话的 P/A 双模型开关（旧数据缺省关闭 → 单模型）
    pairMode.value = found.session.pairMode === true;
    // 恢复该会话的模式（interactive/plan/autopilot；旧数据缺省 interactive）
    sessionMode.value = normalizeSessionMode(found.session.mode);
    // 恢复该会话的底座（null = API 模型，旧会话一律 API）
    sessionRuntimeCli.value = found.session.runtimeCli ?? null;
    framework.value = found.session.framework ?? "vela";
    // 恢复该会话的目标（Goals 目标模式；未设定为 null）
    sessionGoal.value = found.session.goal ?? null;
    // 目标会话仍在后台运行且缓冲存在 → 缓冲优先（含切走后未落库的流式内容；
    // 从未在前台打开过的后台运行如计划任务，缓冲里只有流式增量，已落库前缀
    // 由数据库补上）；否则用数据库恢复，并清掉过期缓冲
    const bgStatus = sessionStatusStore.get(record.id);
    const bgResumable = bgStatus === "running" || bgStatus === "needs_action";
    const buffered = bgResumable ? backgroundTranscripts.take(record.id) : undefined;
    if (!buffered) {
      backgroundTranscripts.drop(record.id);
    }
    messages.value = buffered
      ? mergeBackgroundTranscript(found.messages, buffered)
      : found.messages;
    // 恢复该会话 composer 草稿：内存暂存优先（未持久化会话兜底），否则解析库内 draft。
    // 切换窗口内用户继续输入 → 正文保留刚输入的内容，只恢复附件与标注
    if (typedDuringSwitch) {
      const state = stashedDrafts.get(record.id) ?? parseSessionDraft(found.session.draft);
      stashedDrafts.delete(record.id);
      attachments.value = state.attachments;
      elementMarks.value = state.elementMarks;
    } else {
      restoreComposerDraft(record.id, found.session.draft);
    }
    // 恢复该会话的插入消息队列（切走时暂存的待发送消息不丢）
    queue.queuedMessages.value = stashedQueues.get(record.id) ?? [];
    stashedQueues.delete(record.id);
    resetRunState();
    goalTotalTokens.value = goalUsageBySession.get(record.id) ?? 0;
    // 切回仍在后台运行的会话：恢复运行态（isRunning=true），
    // 让 send() 走队列而不是再次 agent:run 顶掉后台 run；后续流事件正常流入展示
    if (bgResumable) {
      status.value = bgStatus === "needs_action" ? "awaiting-approval" : "thinking";
      phase.value = "answering";
      isPaused.value = false;
    }
    // 会话 run 是在后台正常结束的（stop/max_steps）：done 走后台分支没能当场
    // 调度队列续发——队列已恢复且会话空闲，这里补调度，排队消息才能自动发出
    const backgroundDispatch = consumeBackgroundDispatch(record.id);
    if (backgroundDispatch && !bgResumable && queue.queuedMessages.value.length) {
      queue.scheduleDispatch();
    }
    // 恢复该会话挂起的 askUser 问询（切走时暂存 / 后台新到的），否则问询卡不显示
    restorePendingAsks(record.id);
    // 恢复该会话挂起的审批卡（切走时暂存 / 后台新到的），否则主进程等不到决定、会话卡死
    restorePendingApproval(record.id);
    // 面板状态分桶切换：旧会话面板内容入桶，目标会话有桶则恢复（不能用 clear() 清全部桶）
    bindPanelSessions();
    // 任务清单：目标会话无内存态（本次运行内首次打开）时才从落库数据重建，
    // 避免覆盖分桶恢复的后台实时更新（tasks_updated 事件已按会话落桶）
    if (!useSessionInfoStore().versions.length) {
      useSessionInfoStore().restoreFromSession(found);
    }
    // 从最后一条 assistant 的 meta.run 恢复 run summary
    const restored = restoreRunSummaryFromMessages(found.messages);
    if (restored) {
      runSummary.value = restored;
      if (restored.reason) lastDoneReason.value = restored.reason;
      if (restored.step != null) currentStep.value = restored.step;
      if (restored.usage) {
        lastInputTokens.value = restored.usage.inputTokens;
        lastOutputTokens.value = restored.usage.outputTokens;
      }
      if (restored.error) lastError.value = restored.error;
    }
    useGitStore().reset();
    void refreshGit();
    void useGitStore().refreshStatus();
  }

  /** 设置当前会话的模型覆盖并持久化；modelId 为空表示清空（回落到全局默认） */
  async function setSessionModel(providerId: string | null, modelId: string | null) {
    const model = providerId && modelId ? { providerId, modelId } : null;
    sessionModel.value = model;
    const zen = window.vela;
    if (zen && sessionPersisted.value) {
      await zen.session.setModel(sessionId.value, providerId, modelId);
    }
    if (model) rememberSessionModel(model);
  }

  async function setPhaseModel(phase: "plan" | "act", providerId: string | null, modelId: string | null) {
    const model = providerId && modelId ? { providerId, modelId } : null;
    if (window.vela && sessionPersisted.value) {
      const id = sessionId.value;
      await window.vela.session.setPhaseModel(id, phase, providerId, modelId);
      if (sessionId.value !== id) return;
    }
    if (phase === "plan") planModel.value = model;
    else actModel.value = model;
  }

  /**
   * P/A 双模型开关：开启后本会话按计划/执行两段选模，关闭回落到会话单模型。
   * 阶段模型配置保留在库里，重新开启时直接复用。
   */
  async function setPairMode(enabled: boolean) {
    if (enabled === pairMode.value) {
      return;
    }
    pairMode.value = enabled;
    const zen = window.vela;
    if (zen && sessionPersisted.value) {
      await zen.session.setPairMode(sessionId.value, enabled);
    }
  }

  /** 会话模式切换（interactive/plan/autopilot）；未持久化会话先记内存，首发补建时落库 */
  async function setSessionMode(mode: SessionMode) {
    if (mode === sessionMode.value) {
      return;
    }
    sessionMode.value = mode;
    const zen = window.vela;
    if (zen && sessionPersisted.value) {
      await zen.session.setMode(sessionId.value, mode);
    }
  }

  /** 会话底座切换：null = 回到 API 模型；未落库会话先记内存，首发补建时一并落库 */
  async function setSessionRuntimeCli(runtimeCli: CliRuntimeId | null) {
    return setSessionFramework("vela", runtimeCli);
  }

  async function setSessionFramework(choice: AgentFrameworkId | "auto", runtimeCli: CliRuntimeId | null = null) {
    if (runtimeCli && choice !== "vela") return;
    const next = choice === "auto" ? "vela" : choice;
    if (!isAgentFrameworkId(next)) return;
    const id = sessionId.value;
    const previous = framework.value;
    const oldRuntime = sessionRuntimeCli.value;
    const wasAuto = autoAgent.value;
    const nextAuto = choice === "auto";
    if (wasAuto !== nextAuto) rememberAuto(id, nextAuto);
    if (previous === next && runtimeCli === oldRuntime) return;
    framework.value = next;
    sessionRuntimeCli.value = runtimeCli;
    const zen = window.vela;
    if (!zen || !sessionPersisted.value) return;
    try {
      if (next === "vela") await zen.session.setRuntimeCli(id, runtimeCli);
      else await zen.session.setRuntimeCli(id, null, next);
    } catch (error) {
      if (id !== sessionId.value || framework.value !== next || runtimeCli !== sessionRuntimeCli.value || autoAgent.value !== nextAuto) return;
      if (wasAuto !== nextAuto) rememberAuto(id, wasAuto);
      framework.value = previous;
      sessionRuntimeCli.value = oldRuntime;
      lastError.value = error instanceof Error ? error.message : i18n.global.t("app.chat.runFailed");
      statusText.value = lastError.value;
    }
  }

  /**
   * 设置/更新会话目标（Goals 目标模式）并持久化；goal 为 null 表示清除。
   * 未落库的新会话先补建会话再写目标——只记内存的话，切走会话目标就丢了。
   * 过桥前 JSON 序列化成纯对象：ref 可能被 popover 表单包成响应式 Proxy，直接
   * 传 IPC 会抛 "An object could not be cloned"（zen-005）。
   */
  async function setSessionGoal(goal: SessionGoal | null) {
    const id = sessionId.value;
    const previous = sessionGoal.value;
    if (!goal?.autoContinue || goal.status !== "active" || previous?.text !== goal.text || !previous.autoContinue) {
      cancelGoalAutoTimer(sessionId.value);
      goalAutoRuns.delete(sessionId.value);
    }
    const value = toPlain(goal);
    sessionGoal.value = value;
    trackGoalText(sessionId.value, sessionGoal.value?.text ?? null);
    const zen = window.vela;
    if (zen) {
      if (sessionPersisted.value) {
        await zen.session.setGoal(id, value);
      } else if (sessionGoal.value) {
        // 未落库的新会话先建库：否则目标只存在内存里，切走会话就丢了；
        // ensurePersistedSession 会把当前目标一并写库
        if (!(await ensurePersistedSession())) return;
      }
    }
    useWorkspaceStore().updateSessionGoalLocal(id, value);
  }

  /** 仅切换目标状态（active/paused/blocked/complete），保留文本与预算 */
  async function updateGoalStatus(status: SessionGoalStatus) {
    const goal = sessionGoal.value;
    if (!goal || goal.status === status) {
      return;
    }
    await setSessionGoal({ ...goal, status });
  }

  /** 计划模式批准：以用户消息「批准执行」继续，main 侧识别后切回 interactive 并落库 */
  async function approvePlan() {
    if (sessionMode.value !== "plan" || isRunning.value) {
      return;
    }
    await send(PLAN_APPROVAL_MESSAGE, { approvePlan: true });
  }

  /** composer 底栏：把当前会话切到工作区目录或公共区（决定 agent 工作目录与侧栏分组） */
  async function setSessionWorkspace(workspaceId: string) {
    if (workspaceId === sessionWorkspaceId.value) {
      return;
    }
    const zen = window.vela;
    const workspace = useWorkspaceStore();
    if (zen && sessionPersisted.value) {
      const id = sessionId.value;
      await zen.session.setWorkspace(id, workspaceId);
      workspace.moveSessionLocal(id, workspaceId);
      if (id !== sessionId.value) return;
    }
    // 先阻断旧执行目录的读取，等主进程返回新根再更新 Git。
    const id = sessionId.value;
    const pendingRoot = persistedSessionId.value && zen?.session?.root ? useSessionWorktreeStore().load(id) : undefined;
    sessionWorkspaceId.value = workspaceId;
    workspace.setActive(workspaceId);
    void pendingRoot?.then(() => {
      if (sessionId.value !== id || sessionWorkspaceId.value !== workspaceId) return;
      void refreshGit();
      void useGitStore().refreshStatus();
    }).catch(() => undefined);
    void refreshGit();
    void useGitStore().refreshStatus();
    // 面板按工作区分桶：切换工作目录后右栏/终端/浏览器切到新工作区的现场
    bindPanelSessions();
  }

  function setExpertMode(on: boolean) {
    const next = { ...expertModes.value };
    if (on) next[sessionId.value] = true;
    else delete next[sessionId.value];
    expertModes.value = next;
    try {
      localStorage.setItem(EXPERT_MODE_KEY, JSON.stringify(next));
    } catch {
      // quota / 隐私模式：只保留内存态
    }
  }

  return {
    messages,
    input,
    compressFocus,
    status,
    phase,
    statusText,
    lastError,
    sessionId,
    persistedSessionId,
    sessionName,
    sessionWorkspaceId,
    appInfo,
    effort,
    sessionModel,
    planModel,
    actModel,
    pairMode,
    activeModelSelection,
    sessionMode,
    expertMode,
    collaborationEnabled,
    setCollaborationEnabled,
    setExpertMode,
    sessionRuntimeCli,
    sessionGoal,
    goalBudgetLabel,
    effectiveSelection,
    effectiveModel,
    fastMode,
    fastModeAvailable,
    setSessionModel,
    setPhaseModel,
    setPairMode,
    setSessionMode,
    framework,
    autoAgent,
    autoPreview,
    setSessionFramework,
    setSessionRuntimeCli,
    setSessionGoal,
    updateGoalStatus,
    approvePlan,
    attachments,
    elementMarks,
    sendBrowserAnnotations,
    insertBrowserElement,
    removeElementMark,
    pendingApproval,
    pendingAsk,
    pendingAsks,
    askAnswers,
    replySuggestion,
    applyReplySuggestion,
    consumeReplySuggestion,
    pendingComposerInsert,
    insertAtComposerCaret,
    isPaused,
    isRunning,
    isPreparing,
    queuedMessages: queue.queuedMessages,
    editQueued: (id: string) => {
      if (queue.edit(id)) cancelEdit();
    },
    removeQueued: queue.remove,
    promoteQueued: queue.promote,
    insertQueued,
    allowInsert,
    insertActive,
    runStartedAt,
    hasMessages,
    canSend,
    workspaceRoot,
    branch,
    repo,
    contextUsage,
    contextUsageTitle,
    contextWindowTokens,
    lastRequestUsage,
    estimatedUsage,
    estimatedInputTokens,
    lastInputTokens,
    lastOutputTokens,
    lastCachedInputTokens,
    sessionTotalTokens,
    goalTotalTokens,
    cacheHitRate,
    currentStep,
    lastDoneReason,
    runSummary,
    filesRevision,
    bootstrap,
    handleStreamEvent,
    refreshGit,
    addAttachment,
    removeAttachment,
    registerAttachmentRef,
    sessionUploadedFiles,
    send,
    cancel,
    pause,
    resume,
    startEditFrom,
    cancelEdit,
    retryFrom,
    forkFrom,
    continueRun,
    continueGoal,
    editAnchorId,
    approve,
    answerAsk,
    submitAsk,
    submitAskAnswers,
    dismissApproval,
    newTask,
    loadSession,
    setSessionWorkspace,
  };
});
