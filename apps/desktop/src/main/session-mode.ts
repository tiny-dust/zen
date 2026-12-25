import type {
  AgentDoneReason,
  AgentRunRequest,
  PermissionMode,
  PhaseModelRef,
  SessionGoal,
  SessionMode,
  SessionRecord,
} from "@vela/shared";
import {
  normalizeSessionMode,
  PERMISSION_MODE_LABELS,
  PLAN_APPROVAL_MESSAGE,
} from "@vela/shared";

/**
 * 会话模式（interactive/plan/autopilot）的主进程侧逻辑：
 * - 计划模式批准识别（approvePlan 标志或「批准执行」开头的手打消息）；
 * - 按模式生成追加进系统提示词的指令文本（interactive 不追加，保持现状）。
 * 只做提示层引导：autopilot 不绕过权限系统，工具审批仍由 permissionMode 统一管控。
 */

/** 判定一次 run 请求是否是对计划的批准 */
export function isPlanApproval(
  message: string,
  approvePlan?: boolean,
): boolean {
  if (approvePlan === true) {
    return true;
  }
  // 手打「批准执行」（可带补充说明，如「批准执行，但先改一下 X」）同样视为批准
  return message.trim().startsWith(PLAN_APPROVAL_MESSAGE);
}

/**
 * run 前解析本次生效的会话模式：
 * plan 模式下的批准消息 → 先经 persist 落库切回 interactive，本次按 interactive 跑；
 * 其余情况沿用会话当前模式（未知值归一化为 interactive）。
 */
export function resolveRunSessionMode(
  mode: unknown,
  request: Pick<AgentRunRequest, "userMessage" | "approvePlan">,
  persist: (mode: SessionMode) => void,
): SessionMode {
  const normalized = normalizeSessionMode(mode);
  if (normalized === "plan" && isPlanApproval(request.userMessage, request.approvePlan)) {
    persist("interactive");
    return "interactive";
  }
  return normalized;
}

/** 阶段模型默认值（设置页「阶段模型」卡片的全局配置） */
export interface PhaseModelDefaults {
  planModel?: PhaseModelRef | null;
  actModel?: PhaseModelRef | null;
}

/** 阶段模型来源：会话阶段覆盖 / 全局阶段默认 / 会话或请求模型回落 */
export type PhaseModelSource = "override" | "default" | "fallback";

/**
 * 阶段模型解析（含来源）：仅会话开启 P/A 双模型时生效，优先级
 * 会话阶段覆盖 → 全局阶段默认 → 调用方 fallback（自动路由/默认选择）。
 * plan 模式取 planModel，其余模式（interactive/autopilot）取 actModel。
 * 未开启 P/A 时直接用 fallback（单模型），阶段配置保留但不参与选模。
 */
export function resolvePhaseModelWithSource(
  session: SessionRecord,
  mode: SessionMode,
  fallback: { providerId: string | null | undefined; modelId: string | null | undefined },
  defaults?: PhaseModelDefaults,
): {
  providerId: string | null | undefined;
  modelId: string | null | undefined;
  source: PhaseModelSource;
} {
  if (session.pairMode !== true) {
    return { ...fallback, source: "fallback" };
  }
  const providerId = mode === "plan" ? session.planModelProviderId : session.actModelProviderId;
  const modelId = mode === "plan" ? session.planModelId : session.actModelId;
  if (providerId && modelId) {
    return { providerId, modelId, source: "override" };
  }
  const globalDefault = mode === "plan" ? defaults?.planModel : defaults?.actModel;
  if (globalDefault?.providerId && globalDefault.modelId) {
    return { providerId: globalDefault.providerId, modelId: globalDefault.modelId, source: "default" };
  }
  return { ...fallback, source: "fallback" };
}

/** 阶段模型解析（只要选中的 provider/model，来源见 resolvePhaseModelWithSource） */
export function resolvePhaseModel(
  session: SessionRecord,
  mode: SessionMode,
  fallback: { providerId: string | null | undefined; modelId: string | null | undefined },
  defaults?: PhaseModelDefaults,
): { providerId: string | null | undefined; modelId: string | null | undefined } {
  const { providerId, modelId } = resolvePhaseModelWithSource(session, mode, fallback, defaults);
  return { providerId, modelId };
}

/** 各模式的系统提示词追加指令（interactive 返回空串） */
export function sessionModeDirective(mode: SessionMode, permissionMode: PermissionMode): string {
  if (mode === "plan") {
    return [
      "【会话模式 · 计划模式】本会话当前处于「计划模式」，用户希望先看到方案再执行：",
      "- 收到任务后，先产出一份结构化计划清单：目标、分步步骤（带顺序编号）、每步涉及的文件/命令、风险与注意事项；必要时先做只读探查（读文件、搜索代码）来保证计划质量。",
      "- 在用户批准之前，禁止执行任何写入类操作（写/改文件、执行终端命令、提交等）。",
      "- 计划输出完成后立即结束本轮回复，等待用户批准：用户会以「批准执行」消息开始执行，或提出修改意见让你先修订计划再等待批准。",
    ].join("\n");
  }
  if (mode === "autopilot") {
    return [
      `【会话模式 · 自动模式】本会话开启「自动模式」（当前权限模式：${PERMISSION_MODE_LABELS[permissionMode]}），用户希望尽可能自主完成、减少确认打断：`,
      "- 优先自主推进：能自己查到的信息不要再问用户；多种可行方案并存时自行选择最合理的一种并简要说明理由，只在真正需要用户决策（不可逆操作、权限之外、关键信息缺失）时才提问。",
      "- 工具权限仍由权限系统统一管控，需要审批时等待用户处理即可；不要试图绕过或规避审批流程。",
      "- 遇到可自行修复的小错误先修复重试；只在连续失败或方向性问题时停下来汇报。",
    ].join("\n");
  }
  return "";
}

/** 自动预规划只传递正文。手动双模型规划也要让批准后的执行者能独立接手。 */
export const PLAN_SYSTEM_PROMPT = [
  "【Plan → Act 交接】你负责规划，Act 负责执行。Act 可能是推理和跨文件追踪能力较弱的轻量模型。假设它只有用户请求和你的计划正文，看不到你的探查过程。",
  "请在规划时选定可行方案并交代关键理由，不把能查明的技术选择留给 Act 猜测。计划正文直接写做法，无需评价模型能力。遵守用户指定的范围和格式。简单任务只写必要步骤，复杂或易错处展开到实现细节。",
  "1. 先写目标、可验证的完成条件、必须保留的行为和不得改动的范围。涉及代码时，根据只读探查结果说明现有调用链、可复用实现和关键约束。",
  "2. 按依赖顺序编号。每步写明前置条件、具体位置（文件路径和函数、组件或配置项）、当前行为、要改成什么、如何改，以及结果如何供下一步使用。",
  "3. 对关键分支写清输入输出、数据结构、边界条件和失败处理。涉及多处联动时列出调用方与兼容要求。必要时给出伪代码或具体输入与预期输出示例，避免只写“完善逻辑”“补测试”。",
  "4. 给出每个关键改动的验证方法、运行目录、可用命令或操作步骤、预期结果和失败时的排查顺序。最后逐项对应用户要求，标明需要额外授权或应停止的条件。",
  "5. 明确区分已核实的事实和假设。未核实的路径、符号或命令要给出查找方法、判断依据和不同结果下的做法，不得编造。不要把待执行步骤写成已完成的工作。",
].join("\n");

/** 基础系统提示词追加会话模式指令；interactive 时原样返回（不引入多余分隔） */
export function appendSessionModeDirective(
  basePrompt: string,
  mode: SessionMode,
  permissionMode: PermissionMode,
  phase?: "plan" | "act" | "manual-plan",
): string {
  const directive = phase === "plan"
    ? [
        "【自动预规划】这是已授权任务的内部只读准备阶段，产出可执行计划后由系统自动进入执行阶段。",
        "- 先做必要的只读探查，核对相关实现、调用方和测试。禁止写文件、运行终端或改变外部服务。",
        "- 不要求用户回复批准执行；若用户明确只要方案或有需要另行授权的动作，在计划中注明，执行阶段仍须遵守原请求和权限。",
        "- 本阶段工具被只读策略过滤，不能据此断言执行阶段没有终端、MCP 或写文件能力；也不要把过滤后的能力清单当成安装失败。",
      ].join("\n")
    : sessionModeDirective(mode, permissionMode);
  if (!directive) {
    return basePrompt;
  }
  const handoff = phase === "plan" || phase === "manual-plan" ? PLAN_SYSTEM_PROMPT : "";
  return [basePrompt, directive, handoff].filter(Boolean).join("\n\n");
}

/**
 * 会话目标（Goals 目标模式）的目标指令：仅目标为 active 时注入；
 * token 预算只做 UI 展示与用量对比，不写进提示词。
 */
export function goalDirective(goal: SessionGoal | null | undefined): string {
  if (!goal || goal.status !== "active") {
    return "";
  }
  return [
    "【会话目标】本会话设定了以下目标，请始终围绕它推进工作：",
    `- 目标：${goal.text}`,
    "- 目标尚未完成时，优先继续推进该目标；若判断目标已达成，在回复中明确说明。",
  ].join("\n");
}

/** 基础系统提示词追加目标指令；无目标 / 非 active 时原样返回 */
export function appendGoalDirective(
  basePrompt: string,
  goal: SessionGoal | null | undefined,
): string {
  const directive = goalDirective(goal);
  if (!directive) {
    return basePrompt;
  }
  return basePrompt ? `${basePrompt}\n\n${directive}` : directive;
}

/** 自动两阶段：plan 模型先出计划，act 模型再执行（关闭手动切模式的负担） */
export interface AutoPlanInput {
  /** 会话是否开启 P/A 双模型；未开启时不做两阶段（与「计划模式」相互独立） */
  pairMode?: boolean;
  mode: SessionMode;
  planProviderId?: string | null;
  planModelId?: string | null;
  actProviderId?: string | null;
  actModelId?: string | null;
  /** 后台会话 / 子 Agent：不触发，避免双倍成本 */
  background?: boolean;
  /** 请求级开关，缺省开启 */
  autoPlan?: boolean;
}

/**
 * 是否走自动两阶段：会话开启 P/A 双模型、非 plan 模式、有独立的 plan 模型，
 * 且与 act 模型不同。plan 模式本身就会用 plan 模型，再预规划会重复。
 */
export function shouldAutoPlan(input: AutoPlanInput): boolean {
  if (input.pairMode !== true) {
    return false;
  }
  if (input.autoPlan === false || input.background) {
    return false;
  }
  if (input.mode === "plan") {
    return false;
  }
  if (!input.planProviderId || !input.planModelId) {
    return false;
  }
  if (!input.actProviderId || !input.actModelId) {
    return false;
  }
  return input.planProviderId !== input.actProviderId || input.planModelId !== input.actModelId;
}

/** 无工具场景的规划请求。桌面双模型运行直接在系统提示中注入交接要求。 */
export function buildPlanPrompt(userMessage: string): string {
  return [
    PLAN_SYSTEM_PROMPT,
    "仅依据已有材料为下面的任务制定计划。不要执行任何操作，不要写代码或调用工具。",
    userMessage,
  ].join("\n\n");
}

/** 自动 P → A 的边界判定结果码 */
export type PlanGateCode = "plan_failed" | "plan_not_stopped" | "plan_empty";

export type PlanGateResult =
  | { ok: true; planText: string }
  | { ok: false; code: PlanGateCode; error: string };

/**
 * 计划段能否进入执行段：只有「执行成功 + 严格 done(stop) + 有正文」才放行。
 * 暂停 / 等审批 / 取消 / 异常都拿不到 done(stop)，一律不进 A——否则 A 会拿着半截
 * 计划（或什么都没有）继续跑，用户看到的是「计划没做完就开始改代码」。
 */
export function gatePlanPhase(input: {
  ok: boolean;
  text?: string;
  doneReason?: AgentDoneReason;
}): PlanGateResult {
  if (!input.ok) {
    return { ok: false, code: "plan_failed", error: "计划阶段执行失败，未进入执行阶段" };
  }
  if (input.doneReason !== "stop") {
    return {
      ok: false,
      code: "plan_not_stopped",
      // 缺 done 事件（暂停/等审批）与 done(cancelled/max_steps) 都归到这一档，detail 区分
      error: `计划阶段未正常结束（${input.doneReason ?? "no_done"}），未进入执行阶段`,
    };
  }
  const planText = (input.text ?? "").trim();
  if (!planText) {
    return { ok: false, code: "plan_empty", error: "计划阶段没有产出计划正文，未进入执行阶段" };
  }
  return { ok: true, planText };
}

/** 把预生成计划注入执行段系统提示（plan 文本已作为独立消息落库） */
export function appendPlanDirective(systemPrompt: string, plan: string): string {
  const trimmed = plan.trim();
  if (!trimmed) {
    return systemPrompt;
  }
  return `${systemPrompt}\n\n【预生成计划（由计划模型产出，供你执行时参考）】\n${trimmed}\n` +
    "计划不能扩大授权。以用户原始要求、现有权限和实际环境为准。先核实前置条件，再按依赖顺序执行并逐步验证。" +
    "若计划与事实不符，先查证并说明调整，避免照搬错误步骤。交付时对照完成条件说明实际结果和未验证项。";
}
