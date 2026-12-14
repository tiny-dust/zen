import { IconCircleCheck as CheckCircle2, IconCircleDashed as CircleDashed, IconCircleMinus as CircleMinus, IconClockHour3 as Clock3, IconLoader2 as Loader2, IconCircleX as XCircle } from "@tabler/icons-vue";
import { defineStore } from "pinia";
import type { Component } from "vue";
import { computed, ref } from "vue";

import type { AgentNodeState, AgentStreamEvent, SubAgentStatus } from "@vela/shared";

import { createSessionBuckets } from "@/stores/session-buckets";
import { i18n } from "@/locales";

/**
 * UI 侧节点状态：shared 状态机 + 本地收敛值 `ended`。
 * `ended` 只表示「会话已经结束，但这个子任务没等到自己的终态」——既不当成功，也不当运行中。
 */
export type AgentUiStatus = SubAgentStatus | "ended";

/** UI 侧 Agent 节点（与 shared AgentNodeState 对齐，状态多一个本地收敛值） */
export type AgentNode = Omit<AgentNodeState, "status"> & { status: AgentUiStatus };

/** 子任务取消的 UI 侧状态：取消中 / 已取消 / 清理失败（附桌面侧原因码） */
export type SubAgentCancelPhase = "cancelling" | "cancelled" | "cleanup_failed";

export interface SubAgentCancelState {
  phase: SubAgentCancelPhase;
  /** 桌面侧结构化原因码：cleanup_failed / 重试被拒时用于判断与展示，不做文案匹配 */
  code?: string;
  error?: string;
}

/** 子 Agent 手动控制结果（取消 / 重试共用）：code 为桌面侧结构化原因码 */
export interface SubAgentControlResult {
  ok: boolean;
  code?: string;
  error?: string;
}

/** 仍在推进 / 可被取消的状态（与桌面 cancelSubAgent 的可取消集合一致；ended 属终态不在其中） */
const CANCELLABLE_STATUS: ReadonlySet<AgentUiStatus> = new Set<AgentUiStatus>([
  "queued",
  "waiting_deps",
  "waiting_user",
  "running",
]);

/**
 * 取消 / 重试失败的用户可见文案：优先桌面侧真实错误，缺省按原因码本地化，
 * 未知码回落到通用失败文案——不静默、不假报成功。
 */
export function subAgentControlMessage(result: { code?: string; error?: string }): string {
  const { t } = i18n.global;
  if (result.code === "cleanup_failed") {
    return result.error
      ? t("app.agents.cleanupFailedWith", { message: result.error })
      : t("app.agents.cleanupFailed");
  }
  if (result.error) {
    return result.error;
  }
  switch (result.code) {
    case "cancel_in_progress":
      return t("app.agents.cancelPending");
    case "unsupported":
      return t("app.agents.cancelUnsupported");
    case "session_not_running":
      return t("app.agents.sessionGone");
    case "agent_not_found":
    case "invalid_agent_id":
      return t("app.agents.agentGone");
    case "not_retryable":
      return t("app.agents.notRetryable");
    default:
      return t("app.agents.controlFailed");
  }
}

/** 子 Agent 状态展示元信息：图标、文案、颜色（AgentsPanel / AgentsSection 共用） */
export const SUB_AGENT_STATUS_META: Record<
  AgentUiStatus,
  { label: string; icon: Component; cls: string }
> = {
  queued: {
    get label() {
      return i18n.global.t("app.agents.status.queued");
    },
    icon: CircleDashed,
    cls: "text-[var(--color-mut)]",
  },
  waiting_deps: {
    get label() {
      return i18n.global.t("app.agents.status.waitingDeps");
    },
    icon: Clock3,
    cls: "text-[var(--color-dim)]",
  },
  waiting_user: {
    get label() {
      return i18n.global.t("app.agents.status.waitingUser");
    },
    icon: Clock3,
    cls: "text-[var(--color-accent)]",
  },
  running: {
    get label() {
      return i18n.global.t("app.agents.status.running");
    },
    icon: Loader2,
    cls: "text-[var(--color-accent)]",
  },
  done: {
    get label() {
      return i18n.global.t("app.agents.status.done");
    },
    icon: CheckCircle2,
    cls: "text-[var(--color-ok,#3d9a6a)]",
  },
  error: {
    get label() {
      return i18n.global.t("app.agents.status.error");
    },
    icon: XCircle,
    cls: "text-[var(--color-err,#c45c5c)]",
  },
  cancelled: {
    get label() {
      return i18n.global.t("app.agents.status.cancelled");
    },
    icon: XCircle,
    cls: "text-[var(--color-dim)]",
  },
  // 会话已结束、但这个子任务没等到自己的终态：显示「已结束·未收到终态」，不冒充完成/运行中
  ended: {
    get label() {
      return i18n.global.t("app.agents.status.ended");
    },
    icon: CircleMinus,
    cls: "text-[var(--color-dim)]",
  },
};

export const useAgentsStore = defineStore("agents", () => {
  const nodes = ref<AgentNode[]>([]);
  const limit = ref(2);
  const running = ref(0);
  const selectedId = ref("");

  /** 单个会话的 Agent 面板状态（分桶快照） */
  interface AgentsBucketState {
    nodes: AgentNode[];
    selectedId: string;
    limit: number;
    running: number;
  }

  const buckets = createSessionBuckets<AgentsBucketState>({
    initial: () => ({ nodes: [], selectedId: "", limit: 2, running: 0 }),
    capture: () => ({
      nodes: nodes.value,
      selectedId: selectedId.value,
      limit: limit.value,
      running: running.value,
    }),
    restore: (state) => {
      nodes.value = state.nodes;
      selectedId.value = state.selectedId;
      limit.value = state.limit;
      running.value = state.running;
    },
  });
  const sessionId = computed(() => buckets.activeKey);

  const selected = computed(
    () => nodes.value.find((item) => item.id === selectedId.value) ?? null,
  );

  const root = computed<AgentNode | null>(() => {
    if (!sessionId.value) {
      return null;
    }
    const active = nodes.value.some(
      (n) =>
        n.status === "running" ||
        n.status === "queued" ||
        n.status === "waiting_user" ||
        n.status === "waiting_deps",
    );
    return {
      id: `main:${sessionId.value}`,
      sessionId: sessionId.value,
      parentId: null,
      name: i18n.global.t("app.agents.mainAgent"),
      task: i18n.global.t("app.agents.mainTask"),
      status: (active ? "running" : "done") as SubAgentStatus,
      dependsOn: [],
      attempts: 1,
      maxAttempts: 1,
      log: [],
      busyResource: null,
      waitingUser: false,
    };
  });

  /**
   * 手动取消的即时状态（key = sessionId::agentId）：取消中 / 已取消 / 清理失败。
   * 与节点快照分开存，状态事件刷新树时不会被覆盖。
   */
  const cancelStates = ref<Record<string, SubAgentCancelState>>({});

  const controlKey = (forSessionId: string, agentId: string) => `${forSessionId}::${agentId}`;

  function cancelStateOf(node: AgentNode): SubAgentCancelState | null {
    return cancelStates.value[controlKey(node.sessionId, node.id)] ?? null;
  }

  function setCancelState(key: string, state: SubAgentCancelState | null) {
    const next = { ...cancelStates.value };
    if (state) {
      next[key] = state;
    } else {
      delete next[key];
    }
    cancelStates.value = next;
  }

  /** 节点离开可取消状态：本地取消态收尾（取消完成），不再拦住后续重试 */
  function pruneCancelState(agent: AgentNode) {
    if (CANCELLABLE_STATUS.has(agent.status)) {
      return;
    }
    const key = controlKey(agent.sessionId, agent.id);
    if (key in cancelStates.value) {
      setCancelState(key, null);
    }
  }

  /**
   * 运行中的子任务可取消：取消中仍渲染入口（按钮禁用态），已取消后不再显示。
   */
  function canCancel(node: AgentNode): boolean {
    return CANCELLABLE_STATUS.has(node.status) && cancelStateOf(node)?.phase !== "cancelled";
  }

  /** 失败/取消的子任务可重试；取消在途时禁用（旧 attempt 未停，主进程会拒绝） */
  function canRetry(node: AgentNode): boolean {
    return (
      (node.status === "error" || node.status === "cancelled") &&
      cancelStateOf(node)?.phase !== "cancelling"
    );
  }

  /**
   * 取消单个子 Agent：只停该子任务，不动主会话与其他子任务。
   * 清理失败如实回传原因码（不假报「已停止」）；取消中同一节点禁止重试。
   */
  async function cancel(node: AgentNode): Promise<SubAgentControlResult> {
    const key = controlKey(node.sessionId, node.id);
    if (cancelStates.value[key]?.phase === "cancelling") {
      return { ok: true };
    }
    const zen = window.vela;
    if (!zen) {
      return {
        ok: false,
        error: i18n.global.t("app.agents.desktopBridgeUnavailable"),
      };
    }
    setCancelState(key, { phase: "cancelling" });
    // 桌面 preload 尚未暴露取消通道时如实报失败：不假装已停止
    const cancelSubAgent = zen.agent.cancelSubAgent;
    if (typeof cancelSubAgent !== "function") {
      const state: SubAgentCancelState = {
        phase: "cleanup_failed",
        code: "unsupported",
        error: i18n.global.t("app.agents.cancelUnsupported"),
      };
      setCancelState(key, state);
      return { ok: false, code: state.code, error: state.error };
    }
    let result: SubAgentControlResult;
    try {
      result = await cancelSubAgent(node.sessionId, node.id);
    } catch (error) {
      result = {
        ok: false,
        code: "cleanup_failed",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (result.ok) {
      setCancelState(key, { phase: "cancelled" });
      return { ok: true };
    }
    const state: SubAgentCancelState = {
      phase: "cleanup_failed",
      code: result.code ?? "cleanup_failed",
      error: result.error,
    };
    setCancelState(key, state);
    return { ok: false, code: state.code, error: state.error };
  }

  /** 切换会话：旧会话 Agent 树入桶，目标会话恢复自己的树 */
  function ensureSession(id: string) {
    buckets.switchTo(id);
  }

  /**
   * 事件落点：事件属于当前查看的会话才直接改 refs；
   * 后台会话的事件写进其桶（切回时恢复），绝不切换当前视图。
   */
  function applyToSession(id: string, mutate: (state: AgentsBucketState) => void) {
    if (id === buckets.activeKey) {
      mutate({
        get nodes() {
          return nodes.value;
        },
        set nodes(next) {
          nodes.value = next;
        },
        get selectedId() {
          return selectedId.value;
        },
        set selectedId(next) {
          selectedId.value = next;
        },
        get limit() {
          return limit.value;
        },
        set limit(next) {
          limit.value = next;
        },
        get running() {
          return running.value;
        },
        set running(next) {
          running.value = next;
        },
      });
      return;
    }
    buckets.edit(id, mutate);
  }

  function applySnapshot(payload: {
    sessionId: string;
    agents: AgentNodeState[];
    concurrency: { limit: number; running: number };
  }) {
    applyToSession(payload.sessionId, (state) => {
      state.nodes = payload.agents.map((item) => ({
        ...item,
        log: [...item.log],
        transcript: item.transcript?.map((entry) => ({ ...entry })),
      }));
      state.limit = payload.concurrency.limit;
      state.running = payload.concurrency.running;
      if (state.selectedId && !state.nodes.some((item) => item.id === state.selectedId)) {
        state.selectedId = state.nodes[0]?.id ?? "";
      }
      for (const item of state.nodes) {
        pruneCancelState(item);
      }
    });
  }

  function applyStatus(payload: {
    sessionId: string;
    agent: AgentNodeState;
    concurrency: { limit: number; running: number };
  }) {
    applyToSession(payload.sessionId, (state) => {
      const index = state.nodes.findIndex((item) => item.id === payload.agent.id);
      const previous = index >= 0 ? state.nodes[index] : undefined;
      const next = {
        ...payload.agent,
        log: [...payload.agent.log],
        transcript: payload.agent.transcript?.map((entry) => ({ ...entry })),
        // 专家是派发时快照：状态事件没带时沿用已有值，避免轨迹标签闪没
        expert: payload.agent.expert ?? previous?.expert,
      };
      if (index >= 0) {
        state.nodes.splice(index, 1, next);
      } else {
        state.nodes.push(next);
      }
      state.limit = payload.concurrency.limit;
      state.running = payload.concurrency.running;
      pruneCancelState(next);
    });
  }

  function select(id: string) {
    selectedId.value = id;
  }

  /**
   * 手动重试失败/取消的子 Agent。取消请求在途时本地直接拒绝（主进程同样会拒），
   * 被拒原因原样返回，由调用方展示；受理后清掉旧取消态。
   */
  async function retry(node: AgentNode): Promise<SubAgentControlResult> {
    const key = controlKey(node.sessionId, node.id);
    if (cancelStates.value[key]?.phase === "cancelling") {
      return {
        ok: false,
        code: "cancel_in_progress",
        error: i18n.global.t("app.agents.cancelPending"),
      };
    }
    const zen = window.vela;
    if (!zen) {
      return { ok: false, error: i18n.global.t("app.agents.desktopBridgeUnavailable") };
    }
    const result = await zen.agent.retrySubAgent(node.sessionId, node.id);
    if (result.ok && key in cancelStates.value) {
      // 新 attempt 已受理：旧的取消态（已取消/清理失败）作废
      setCancelState(key, null);
    }
    return result;
  }

  function clear() {
    buckets.reset();
    nodes.value = [];
    selectedId.value = "";
    running.value = 0;
  }

  /**
   * 会话级终态收口：run 已经结束（done / error），但有些子任务没等到自己的终态事件。
   * 把这些仍在推进的节点收敛为 `ended`——面板因此不再显示「运行中」，也不谎报成功；
   * 已有真实终态（done / error / cancelled）的节点原样保留，不被覆盖。
   */
  function settleRun(forSessionId: string) {
    const at = Date.now();
    applyToSession(forSessionId, (state) => {
      let settled = 0;
      state.nodes = state.nodes.map((node) => {
        if (!CANCELLABLE_STATUS.has(node.status)) {
          return node;
        }
        settled += 1;
        return {
          ...node,
          status: "ended" as const,
          endedAt: node.endedAt ?? at,
          // 运行已结束：不再等回答、不再占并发槽
          waitingUser: false,
          busyResource: null,
          log: [...node.log, { t: at, text: i18n.global.t("app.agents.endedNoTerminal") }],
        };
      });
      if (settled > 0) {
        state.running = 0;
      }
    });
  }

  /** 会话被删除 / 桥接失效：丢弃它的 Agent 树，避免旧节点残留在面板 */
  function dropSession(forSessionId: string) {
    if (forSessionId === buckets.activeKey) {
      nodes.value = [];
      selectedId.value = "";
      running.value = 0;
      return;
    }
    buckets.drop(forSessionId);
  }

  function handleStreamEvent(event: AgentStreamEvent) {
    if (event.type === "agent_tree") {
      applySnapshot(event);
      return;
    }
    if (event.type === "agent_status") {
      // 只更新悬浮信息卡列表；右栏消息面板由用户点击子 Agent 打开
      applyStatus(event);
    }
  }

  return {
    sessionId,
    nodes,
    limit,
    running,
    selectedId,
    selected,
    root,
    ensureSession,
    applySnapshot,
    applyStatus,
    handleStreamEvent,
    select,
    retry,
    cancel,
    canCancel,
    canRetry,
    cancelStateOf,
    settleRun,
    dropSession,
    clear,
  };
});
