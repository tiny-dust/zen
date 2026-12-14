/**
 * 运行轨迹的 Agent 分组（纯函数）：把一次会话的轨迹按「谁执行的」拆开。
 *
 * 归属只认真实 id：
 * - 主 Agent 派发：轨迹里的 `spawnAgent` 工具段，实例 id 取工具结果里的 `output.id`；
 * - 实时执行态：右侧 Agents 面板的节点（`AgentNodeState`，按同一个 id 关联），
 *   它提供任务、起止时间、结果、重试次数与 transcript（子 Agent 的真实执行记录）；
 * - 嵌套委派：节点 `parentId`，或父实例 transcript 里再派发的 `spawnAgent` 结果 id。
 *
 * 没有 agent id 的派发（旧轨迹、派发失败、被拒绝）不建组——不认识是谁执行的就不猜，
 * 这些条目只留在「全部」里。
 */
import type { AgentTranscriptEntry, SubAgentStatus, ToolCallState } from "@vela/shared";

import { toolDisplay } from "@/components/chat/tool-part";
import { i18n } from "@/locales";
import type { AgentNode, AgentUiStatus } from "@/stores/agents";

import {
  SLOW_STEP_MS,
  baseToolName,
  toolBucket,
  toolStatus,
  type TraceDocument,
  type TraceLane,
  type TraceNode,
  type TraceNodeStatus,
  type TraceTurn,
} from "./document";
import { compactPreview, thoughtTitle } from "./format";

export const ALL_GROUP_ID = "all";
export const MAIN_GROUP_ID = "main";

export function subGroupId(agentId: string): string {
  return `sub:${agentId}`;
}

/** 一个可切换的轨迹分组：全部 / 主 Agent / 某个子 Agent（专家）执行实例 */
export interface TraceGroup {
  id: string;
  kind: "all" | "main" | "sub";
  /** 真实执行实例 id（sub 才有） */
  agentId?: string;
  /** 派发它的实例 id；null = 主 Agent 派发 */
  parentAgentId: string | null;
  depth: number;
  /** 子 Agent 名（spawnAgent 入参 / 节点 name） */
  name: string;
  expertId?: string;
  expertName?: string;
  /** 同一专家（或同名子 Agent）第 N 次派发，从 1 开始；重复派发时 UI 才显示 */
  ordinal?: number;
  /** 用同一个标签的实例总数（> 1 时显示「第 N 次」） */
  labelTotal?: number;
  task?: string;
  status: TraceNodeStatus;
  /** 原始子 Agent 状态机取值，状态文案比 TraceNodeStatus 更细（排队 / 等依赖 / 等回答 / 已结束未收到终态） */
  agentStatus?: AgentUiStatus;
  start?: number;
  end?: number;
  durationMs?: number;
  toolCount?: number;
  attempts?: number;
  maxAttempts?: number;
  result?: string;
  error?: string;
  nodeCount: number;
}

export interface TraceGroupsResult {
  /** 展示顺序：全部、主 Agent、再按派发顺序（父在前、子紧随） */
  groups: TraceGroup[];
  /** 全部：主 Agent + 所有能确定归属的子 Agent 条目 */
  allDoc: TraceDocument;
  /** 主 Agent：原会话轨迹（保持既有行为） */
  mainDoc: TraceDocument;
  docsByGroup: Record<string, TraceDocument>;
}

interface DelegateInstance {
  agentId: string;
  name: string;
  expertId?: string;
  expertName?: string;
  task: string;
  agentStatus?: AgentUiStatus;
  dispatchState?: ToolCallState;
  start?: number;
  end?: number;
  result?: string;
  error?: string;
  attempts?: number;
  maxAttempts?: number;
  tokens?: { input: number; output: number };
  parentAgentId: string | null;
  /** 主轨迹里派发它的 spawnAgent 节点（用于排序与定位） */
  dispatchNodeId?: string;
  transcript: AgentTranscriptEntry[];
}

/** 节点用量字段（input/output）→ 轨迹轮次用量字段（inputTokens/outputTokens） */
function usageOf(tokens: { input: number; output: number } | undefined): {
  inputTokens: number;
  outputTokens: number;
} | undefined {
  return tokens ? { inputTokens: tokens.input, outputTokens: tokens.output } : undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    const text = value.trim();
    if (!text.startsWith("{") && !text.startsWith("[")) {
      return {};
    }
    try {
      return asRecord(JSON.parse(text));
    } catch {
      return {};
    }
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function textOf(record: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return "";
}

function isSpawnCall(name: string | undefined): boolean {
  return name !== undefined && baseToolName(name) === "spawnagent";
}

function subStatusOf(value: unknown): SubAgentStatus | undefined {
  const allowed: SubAgentStatus[] = [
    "queued",
    "waiting_deps",
    "waiting_user",
    "running",
    "done",
    "error",
    "cancelled",
  ];
  return typeof value === "string" && (allowed as string[]).includes(value)
    ? (value as SubAgentStatus)
    : undefined;
}

/** 子 Agent 状态机 → 轨迹状态（排队/等回答仍算运行中，不假装完成） */
export function traceStatusOfSubAgent(status: AgentUiStatus | undefined): TraceNodeStatus {
  if (status === "error") {
    return "error";
  }
  if (status === "cancelled") {
    return "stopped";
  }
  // 会话已结束但没收到该子任务终态：算「已停止」而不是「运行中」，也不冒充完成
  if (status === "ended") {
    return "stopped";
  }
  if (status === "done") {
    return "done";
  }
  return "running";
}

/** 子 Agent transcript 条目 → 轨迹节点（只映射真实字段，没有耗时就留空） */
function transcriptNodes(instance: DelegateInstance): TraceNode[] {
  const { t } = i18n.global;
  const laneId = `lane:${instance.agentId}`;
  const turnId = `turn:agent:${instance.agentId}`;
  const nodes: TraceNode[] = [];

  for (const entry of instance.transcript) {
    const id = `g:${instance.agentId}:${entry.id}`;
    const base = {
      id,
      laneId,
      turnId,
      depth: 0,
      start: entry.t,
      end: entry.t,
    };
    if (entry.kind === "reasoning") {
      if (!entry.text.trim()) {
        continue;
      }
      const summary = thoughtTitle(entry.text) || t("trace.thinkingProcess");
      nodes.push({
        ...base,
        kind: "thinking",
        title: summary,
        subtitle: t("trace.thinkingProcess"),
        status: "done",
        text: entry.text,
        searchText: [t("trace.thinkingProcess"), summary, entry.text].join(" ").toLowerCase(),
      });
      continue;
    }
    if (entry.kind === "tool") {
      const name = entry.toolName ?? "";
      const display = toolDisplay(name, entry.args);
      const target = display.target?.text;
      const state: ToolCallState = entry.state ?? "ok";
      const failed = state === "error" || state === "denied" || state === "interrupted";
      nodes.push({
        ...base,
        kind: "tool",
        title: target ? `${display.label} · ${compactPreview(target, 60)}` : display.label,
        subtitle: name || undefined,
        bucket: name ? toolBucket(name) : "other",
        status: toolStatus(state),
        call: {
          id: entry.id,
          name,
          state,
          args: entry.args,
          output: entry.output,
          summary: entry.summary,
          error: failed ? entry.text : undefined,
        },
        searchText: [display.label, target, name, entry.summary, entry.text, entry.output]
          .filter((part): part is string => typeof part === "string" && part !== "")
          .join(" ")
          .toLowerCase(),
      });
      continue;
    }
    if (entry.kind === "error") {
      nodes.push({
        ...base,
        kind: "error",
        title: t("trace.failed"),
        subtitle: compactPreview(entry.text, 80),
        status: "error",
        text: entry.text,
        searchText: [t("trace.failed"), entry.text].join(" ").toLowerCase(),
      });
      continue;
    }
    if (entry.kind === "ask") {
      nodes.push({
        ...base,
        kind: "reply",
        title: t("trace.groupAsk"),
        subtitle: compactPreview(entry.text, 72),
        status: "done",
        text: entry.text,
        searchText: [t("trace.groupAsk"), entry.text].join(" ").toLowerCase(),
      });
      continue;
    }
    // text：子 Agent 的正文（含最终结论）
    nodes.push({
      ...base,
      kind: "reply",
      title: t("trace.assistantReply"),
      subtitle: compactPreview(entry.text, 72),
      status: "done",
      text: entry.text,
      searchText: [t("trace.assistantReply"), entry.text].join(" ").toLowerCase(),
    });
  }

  return nodes;
}

function cloneTurn(turn: TraceTurn): TraceTurn {
  return {
    ...turn,
    nodeIds: [...turn.nodeIds],
    requestNodeIds: [...turn.requestNodeIds],
    waves: turn.waves.map((wave) => ({ ...wave, nodeIds: [...wave.nodeIds] })),
  };
}

interface ComposeInput {
  title: string;
  lanes: TraceLane[];
  turns: TraceTurn[];
  nodesById: Record<string, TraceNode>;
  fallbackFrom: number;
  fallbackTo: number;
}

/** 用一组轮次重新组装文档（重算序号、统计、泳道汇总），供分组视图复用同一套 UI */
function composeDoc(input: ComposeInput): TraceDocument {
  const lanes = input.lanes.map((lane) => ({ ...lane }));
  const lanesById: Record<string, TraceLane> = {};
  for (const lane of lanes) {
    lanesById[lane.id] = lane;
  }

  const turns = input.turns.map(cloneTurn);
  const turnsById: Record<string, TraceTurn> = {};
  const orderedNodeIds: string[] = [];
  let thinkingCount = 0;
  let toolCount = 0;
  let failedCount = 0;
  let slowCount = 0;
  let inputTokens = 0;
  let outputTokens = 0;

  turns.forEach((turn, index) => {
    turn.index = index + 1;
    turnsById[turn.id] = turn;
    for (const id of turn.nodeIds) {
      orderedNodeIds.push(id);
      const node = input.nodesById[id];
      if (!node) {
        continue;
      }
      if (node.kind === "thinking") {
        thinkingCount += 1;
      } else if (node.kind === "tool") {
        toolCount += 1;
      }
      if (node.status === "error") {
        failedCount += 1;
      }
      if (node.durationMs !== undefined && node.durationMs >= SLOW_STEP_MS) {
        slowCount += 1;
      }
    }
    if (turn.usage) {
      inputTokens += turn.usage.inputTokens;
      outputTokens += turn.usage.outputTokens;
    }
  });

  for (const lane of lanes) {
    const laneTurns = turns.filter((turn) => turn.laneId === lane.id);
    lane.stepCount = laneTurns.reduce((sum, turn) => sum + turn.nodeIds.length, 0);
    lane.status = laneTurns.some((turn) => turn.status === "error")
      ? "error"
      : laneTurns.some((turn) => turn.status === "running")
        ? "running"
        : laneTurns.some((turn) => turn.status === "stopped")
          ? "stopped"
          : "done";
    const starts = laneTurns
      .map((turn) => turn.startedAt)
      .filter((value): value is number => value !== undefined);
    const ends = laneTurns
      .map((turn) => turn.endedAt)
      .filter((value): value is number => value !== undefined);
    const laneFrom = starts.length ? Math.min(...starts) : undefined;
    const laneTo = ends.length ? Math.max(...ends) : undefined;
    lane.durationMs =
      laneFrom !== undefined && laneTo !== undefined && laneTo >= laneFrom
        ? laneTo - laneFrom
        : undefined;
  }

  const starts = turns
    .map((turn) => turn.startedAt)
    .filter((value): value is number => value !== undefined);
  const ends = turns
    .map((turn) => turn.endedAt ?? turn.startedAt)
    .filter((value): value is number => value !== undefined);
  const nodeEnds = orderedNodeIds
    .map((id) => input.nodesById[id]?.end ?? input.nodesById[id]?.start)
    .filter((value): value is number => value !== undefined);
  const from = starts.length
    ? Math.min(...starts)
    : nodeEnds.length
      ? Math.min(...nodeEnds)
      : input.fallbackFrom;
  const to = [...ends, ...nodeEnds].length
    ? Math.max(...ends, ...nodeEnds)
    : Math.max(from, input.fallbackTo);

  return {
    scope: "session",
    title: input.title,
    from,
    to,
    lanes,
    lanesById,
    turns,
    turnsById,
    nodesById: input.nodesById,
    orderedNodeIds,
    rootTurnIds: turns.map((turn) => turn.id),
    stats: {
      turns: turns.length,
      thinkingCount,
      toolCount,
      failedCount,
      slowCount,
      requestCount: 0,
      inputTokens,
      outputTokens,
    },
  };
}

interface DispatchRef {
  nodeId: string;
  name: string;
  task: string;
  outputName: string;
  status?: SubAgentStatus;
  state: ToolCallState;
  expertId?: string;
  expertName?: string;
  order: number;
}

/** 主轨迹里的 spawnAgent 派发点：只取带真实 agent id 的那些 */
function collectDispatches(doc: TraceDocument): Map<string, DispatchRef> {
  const dispatches = new Map<string, DispatchRef>();
  let order = 0;
  for (const id of doc.orderedNodeIds) {
    const node = doc.nodesById[id];
    const call = node?.kind === "tool" ? node.call : undefined;
    if (!node || !call || !isSpawnCall(call.name)) {
      continue;
    }
    order += 1;
    const args = asRecord(call.args);
    const output = asRecord(call.output);
    const agentId = textOf(output, ["id"]);
    if (!agentId || dispatches.has(agentId)) {
      continue;
    }
    const expert = asRecord(output.expert);
    dispatches.set(agentId, {
      nodeId: node.id,
      name: textOf(args, ["name"]),
      task: textOf(args, ["task"]),
      outputName: textOf(output, ["name"]),
      status: subStatusOf(output.status),
      state: call.state,
      expertId: textOf(expert, ["id"]) || undefined,
      expertName: textOf(expert, ["name"]) || undefined,
      order,
    });
  }
  return dispatches;
}

/**
 * 组装分组：实例集合 = 有真实 id 的 spawnAgent 派发 ∪ 右侧面板里真实存在的节点。
 * 两者用同一个 id 关联；节点字段优先（它有实时状态、起止时间、结果与 transcript）。
 */
function collectInstances(
  doc: TraceDocument,
  agents: readonly AgentNode[],
): DelegateInstance[] {
  const dispatches = collectDispatches(doc);
  const liveById = new Map(agents.map((agent) => [agent.id, agent]));
  const ids = [
    ...dispatches.keys(),
    ...agents.map((agent) => agent.id).filter((id) => !dispatches.has(id)),
  ];

  const instances: DelegateInstance[] = [];
  for (const agentId of ids) {
    const dispatch = dispatches.get(agentId);
    const live = liveById.get(agentId);
    if (!dispatch && !live) {
      continue;
    }
    const expertName = live?.expert?.name?.trim() || dispatch?.expertName;
    const expertId = live?.expert?.id ?? dispatch?.expertId;
    instances.push({
      agentId,
      name: live?.name?.trim() || dispatch?.outputName || dispatch?.name || "",
      expertId,
      expertName,
      task: live?.task?.trim() || dispatch?.task || "",
      agentStatus: live?.status ?? dispatch?.status,
      dispatchState: dispatch?.state,
      start: live?.startedAt,
      end: live?.endedAt,
      result: live?.result,
      error: live?.error,
      attempts: live?.attempts,
      maxAttempts: live?.maxAttempts,
      tokens: live?.tokens,
      parentAgentId: null,
      dispatchNodeId: dispatch?.nodeId,
      transcript: live?.transcript ? live.transcript.map((entry) => ({ ...entry })) : [],
    });
  }

  const known = new Set(instances.map((instance) => instance.agentId));
  // 父子：节点 parentId（多 Agent 管理器写入的真实字段）
  for (const instance of instances) {
    const parentId = liveById.get(instance.agentId)?.parentId;
    if (parentId && parentId !== instance.agentId && known.has(parentId)) {
      instance.parentAgentId = parentId;
    }
  }
  // 父子：父实例 transcript 里再次派发（嵌套委派），同样只认结果里的 id
  for (const instance of instances) {
    for (const entry of instance.transcript) {
      if (entry.kind !== "tool" || !isSpawnCall(entry.toolName)) {
        continue;
      }
      const childId = textOf(asRecord(entry.output), ["id"]);
      if (!childId || childId === instance.agentId || !known.has(childId)) {
        continue;
      }
      const child = instances.find((item) => item.agentId === childId);
      if (child && !child.parentAgentId) {
        child.parentAgentId = instance.agentId;
      }
    }
  }

  // 派发顺序：主轨迹里的先后；没有派发点的按开始时间排在后面
  const orderOf = (instance: DelegateInstance): number =>
    dispatches.get(instance.agentId)?.order ?? Number.MAX_SAFE_INTEGER;
  instances.sort(
    (a, b) => orderOf(a) - orderOf(b) || (a.start ?? Infinity) - (b.start ?? Infinity),
  );
  return instances;
}

function groupStatusOf(instance: DelegateInstance): TraceNodeStatus {
  if (instance.agentStatus) {
    return traceStatusOfSubAgent(instance.agentStatus);
  }
  if (instance.dispatchState) {
    return toolStatus(instance.dispatchState);
  }
  return "done";
}

function labelKeyOf(instance: DelegateInstance): string {
  return (instance.expertId ?? instance.expertName ?? instance.name) || "sub";
}

function depthOf(instance: DelegateInstance, byId: Map<string, DelegateInstance>): number {
  let depth = 0;
  let current = instance.parentAgentId;
  const seen = new Set<string>([instance.agentId]);
  while (current && !seen.has(current)) {
    seen.add(current);
    depth += 1;
    current = byId.get(current)?.parentAgentId ?? null;
  }
  return depth;
}

export function buildTraceGroups(input: {
  doc: TraceDocument;
  agents?: readonly AgentNode[];
}): TraceGroupsResult {
  const { doc } = input;
  const { t } = i18n.global;
  const baseLane = doc.lanes[0] ?? {
    id: "main",
    name: t("trace.laneMain"),
    kind: "main" as const,
    status: "done" as TraceNodeStatus,
    stepCount: 0,
  };

  const instances = collectInstances(doc, input.agents ?? []);
  const byId = new Map(instances.map((instance) => [instance.agentId, instance]));

  // 同标签实例的序号：同一专家（或同名子 Agent）被派发多次时按执行实例区分
  const totalByLabel = new Map<string, number>();
  for (const instance of instances) {
    const key = labelKeyOf(instance);
    totalByLabel.set(key, (totalByLabel.get(key) ?? 0) + 1);
  }
  const seenByLabel = new Map<string, number>();

  const nodesById: Record<string, TraceNode> = { ...doc.nodesById };
  const delegateNodes = new Map<string, TraceNode[]>();
  const delegateTurns = new Map<string, TraceTurn>();
  const delegateLanes = new Map<string, TraceLane>();
  const groups = new Map<string, TraceGroup>();

  for (const instance of instances) {
    const key = labelKeyOf(instance);
    const ordinal = (seenByLabel.get(key) ?? 0) + 1;
    seenByLabel.set(key, ordinal);
    const labelTotal = totalByLabel.get(key) ?? 1;
    const label = instance.expertName || instance.name || t("trace.groupSubAgent");
    const nodes = transcriptNodes(instance);
    const laneId = `lane:${instance.agentId}`;
    const turnId = `turn:agent:${instance.agentId}`;
    const status = groupStatusOf(instance);
    const firstNodeAt = nodes[0]?.start;
    const startedAt = instance.start ?? firstNodeAt;
    const toolCount = nodes.filter((node) => node.kind === "tool").length;

    for (const node of nodes) {
      nodesById[node.id] = node;
    }
    delegateNodes.set(instance.agentId, nodes);
    delegateLanes.set(instance.agentId, {
      id: laneId,
      name: label,
      kind: "subagent",
      status,
      stepCount: nodes.length,
    });
    delegateTurns.set(instance.agentId, {
      id: turnId,
      laneId,
      index: 0,
      label: labelTotal > 1 ? `${label} · ${t("trace.groupRunN", { n: ordinal })}` : label,
      startedAt,
      endedAt: instance.end,
      durationMs:
        startedAt !== undefined && instance.end !== undefined && instance.end >= startedAt
          ? instance.end - startedAt
          : undefined,
      status,
      usage: usageOf(instance.tokens),
      nodeIds: nodes.map((node) => node.id),
      requestNodeIds: [],
      waves: nodes.map((node, index) => ({
        id: `w-${turnId}-${index}`,
        kind: "single" as const,
        nodeIds: [node.id],
      })),
    });
    groups.set(subGroupId(instance.agentId), {
      id: subGroupId(instance.agentId),
      kind: "sub",
      agentId: instance.agentId,
      parentAgentId: instance.parentAgentId,
      depth: depthOf(instance, byId),
      name: instance.name || t("trace.groupSubAgent"),
      expertId: instance.expertId,
      expertName: instance.expertName,
      ordinal,
      labelTotal,
      task: instance.task || undefined,
      status,
      agentStatus: instance.agentStatus,
      start: startedAt,
      end: instance.end,
      durationMs:
        startedAt !== undefined && instance.end !== undefined && instance.end >= startedAt
          ? instance.end - startedAt
          : undefined,
      toolCount,
      attempts: instance.attempts,
      maxAttempts: instance.maxAttempts,
      result: instance.result || undefined,
      error: instance.error || undefined,
      nodeCount: nodes.length,
    });
  }

  // 「全部」的轮次顺序：主轮次后紧跟该轮派发的实例，嵌套实例紧随其父
  const mainTurnOfNode = new Map<string, string>();
  for (const turn of doc.turns) {
    for (const id of turn.nodeIds) {
      mainTurnOfNode.set(id, turn.id);
    }
  }
  const emitted = new Set<string>();
  const delegateTurnsOf = (parentAgentId: string | null): string[] =>
    instances
      .filter((instance) => instance.parentAgentId === parentAgentId && !emitted.has(instance.agentId))
      .map((instance) => instance.agentId);

  const allTurns: TraceTurn[] = [];
  const pushDelegate = (agentId: string) => {
    const instance = byId.get(agentId);
    const turn = delegateTurns.get(agentId);
    if (!instance || !turn || emitted.has(agentId)) {
      return;
    }
    emitted.add(agentId);
    allTurns.push(turn);
    for (const childId of delegateTurnsOf(agentId)) {
      pushDelegate(childId);
    }
  };

  for (const turnId of doc.rootTurnIds) {
    const turn = doc.turnsById[turnId];
    if (!turn) {
      continue;
    }
    allTurns.push(cloneTurn(turn));
    const dispatchedHere = instances.filter(
      (instance) =>
        instance.parentAgentId === null &&
        instance.dispatchNodeId !== undefined &&
        mainTurnOfNode.get(instance.dispatchNodeId) === turnId,
    );
    for (const instance of dispatchedHere) {
      pushDelegate(instance.agentId);
    }
  }
  // 没有派发点的实例（旧轨迹只剩实时节点）与残留嵌套：追加在末尾
  for (const instance of instances) {
    if (instance.parentAgentId === null) {
      pushDelegate(instance.agentId);
    }
  }
  for (const instance of instances) {
    pushDelegate(instance.agentId);
  }

  const allLanes: TraceLane[] = [
    {
      id: baseLane.id,
      name: baseLane.name,
      kind: baseLane.kind,
      status: baseLane.status,
      stepCount: 0,
    },
    ...[...delegateLanes.values()],
  ];

  const allDoc = composeDoc({
    title: doc.title,
    lanes: allLanes,
    turns: allTurns,
    nodesById,
    fallbackFrom: doc.from,
    fallbackTo: doc.to,
  });

  const docsByGroup: Record<string, TraceDocument> = {
    [ALL_GROUP_ID]: allDoc,
    [MAIN_GROUP_ID]: doc,
  };

  const mainStatus: TraceNodeStatus = doc.lanes[0]?.status ?? "done";
  const orderedGroups: TraceGroup[] = [
    {
      id: ALL_GROUP_ID,
      kind: "all",
      parentAgentId: null,
      depth: 0,
      name: t("trace.groupsAll"),
      status: allDoc.lanes[0]?.status ?? mainStatus,
      start: allDoc.from,
      end: allDoc.to,
      durationMs: allDoc.to > allDoc.from ? allDoc.to - allDoc.from : undefined,
      toolCount: allDoc.stats.toolCount,
      nodeCount: allDoc.orderedNodeIds.length,
    },
    {
      id: MAIN_GROUP_ID,
      kind: "main",
      parentAgentId: null,
      depth: 0,
      name: t("trace.groupsMain"),
      status: mainStatus,
      start: doc.from,
      end: doc.to,
      durationMs: doc.to > doc.from ? doc.to - doc.from : undefined,
      toolCount: doc.stats.toolCount,
      nodeCount: doc.orderedNodeIds.length,
    },
  ];

  // 分组展示顺序与「全部」里的轮次顺序一致（父在前、子紧随）
  for (const turn of allTurns) {
    if (!turn.id.startsWith("turn:agent:")) {
      continue;
    }
    const agentId = turn.id.slice("turn:agent:".length);
    const group = groups.get(subGroupId(agentId));
    if (!group) {
      continue;
    }
    orderedGroups.push(group);
    docsByGroup[group.id] = composeDoc({
      title: group.name,
      lanes: [delegateLanes.get(agentId)!].map((lane) => ({ ...lane })),
      turns: [delegateTurns.get(agentId)!],
      nodesById: Object.fromEntries(
        (delegateNodes.get(agentId) ?? []).map((node) => [node.id, node]),
      ),
      // 空组不借用会话时长：没有起止时间就显示 0，不编造耗时
      fallbackFrom: group.start ?? doc.from,
      fallbackTo: group.end ?? group.start ?? doc.from,
    });
  }

  return { groups: orderedGroups, allDoc, mainDoc: doc, docsByGroup };
}
