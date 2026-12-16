import { randomUUID } from "node:crypto";

import type {
  CreateDiscussionInput,
  Discussion,
  DiscussionConclusion,
  DiscussionMember,
  DiscussionMemberState,
  DiscussionPost,
  DiscussionStatus,
  DiscussionSummary,
  ExpertProfile,
  PhaseModelRef,
} from "@vela/shared";
import {
  DISCUSSION_DEFAULT_ROUNDS,
  DISCUSSION_MAX_MEMBERS,
  DISCUSSION_MAX_ROUNDS,
  DISCUSSION_MIN_MEMBERS,
  DISCUSSION_MIN_ROUNDS,
  DISCUSSION_POST_MAX_CHARS,
  DISCUSSION_TOPIC_MAX_CHARS,
} from "@vela/shared";

import { mapWithLimit, raceAbort } from "./discussion-concurrency";
import {
  buildMemberPrompt,
  buildMemberSystemPrompt,
  buildRoundSummaryPrompt,
  buildSummaryPrompt,
  buildTranscript,
  charLength,
  errorText,
  normalizeConclusion,
  normalizeRoundSummary,
  summarizeParticipation,
  truncateChars,
} from "./discussion-prompts";
import {
  claimGeneration,
  getDiscussion,
  hasSession,
  insertDiscussion,
  insertPostsGuarded,
  listActiveDiscussions,
  listDiscussions,
  updateGuarded,
} from "./discussion-store";
import { loadExperts } from "./expert-store";
import { completeOnce } from "./model-api";

/**
 * 群聊讨论编排：成员只讨论、不执行工具。
 * - 每轮成员并行（受并发上限约束）、互相看不到本轮他人发言；轮与轮串行，
 *   第 N+1 轮的输入 = 议题 + 前 N 轮已完成发言；
 * - 唯一的外部调用是 model-api 的 completeOnce（无 tools、无仓库、无审批），
 *   发言与结论都不写 session_model_messages，因此不进主会话上下文；
 * - 取消 / 提前结束都会自增 generation，迟到结果在库层被拒绝（不补发言、不改状态、不补总结）。
 */

/** 单轮内并行的成员上限（成员最多 5 人，留一点余量给供应商限流） */
const DEFAULT_MEMBER_CONCURRENCY = 5;
/** 单次发言/总结的超时（reasoning 模型偏慢） */
const MODEL_TIMEOUT_MS = 120_000;

const ACTIVE_STATUSES: readonly DiscussionStatus[] = ["running", "summarizing"];

/** 成员发言请求（模型侧契约） */
export interface DiscussionCompletion {
  system: string;
  prompt: string;
  providerId?: string;
  modelId?: string;
}

export interface DiscussionServiceDeps {
  /** 单次无工具补全；默认走当前选中模型 */
  complete: (input: DiscussionCompletion, output?: { jsonObject: boolean; maxTokens: number }) => Promise<string>;
  /** 已启用专家来源（默认读 ~/.zen/experts.json） */
  experts: () => Promise<ExpertProfile[]>;
  /** 状态摘要出口（渲染层面板刷新）；异常被吞掉，不影响讨论 */
  emit: (summary: DiscussionSummary) => void;
  memberConcurrency?: number;
}

interface RunHandle {
  discussionId: string;
  generation: number;
  controller: AbortController;
  /** 某些兼容网关明确拒绝 response_format，本场后续调用只使用提示词约束。 */
  promptOnly?: boolean;
  /** 取消/提前结束后置 false：这一代的结果一律丢弃 */
  active: boolean;
}

function normalizeRounds(value: unknown): number {
  if (value == null) {
    return DISCUSSION_DEFAULT_ROUNDS;
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error("轮次必须是整数");
  }
  if (value < DISCUSSION_MIN_ROUNDS || value > DISCUSSION_MAX_ROUNDS) {
    throw new Error(`轮次需在 ${DISCUSSION_MIN_ROUNDS}–${DISCUSSION_MAX_ROUNDS} 之间`);
  }
  return value;
}

function normalizeMemberIds(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error("缺少讨论成员");
  }
  const ids: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error("成员 id 必须是非空字符串");
    }
    if (!ids.includes(entry.trim())) {
      ids.push(entry.trim());
    }
  }
  return ids;
}

function toSummary(discussion: Discussion): DiscussionSummary {
  const host = discussion.members.find((member) => member.id === discussion.hostId);
  return {
    id: discussion.id,
    sessionId: discussion.sessionId,
    topic: discussion.topic,
    status: discussion.status,
    hostId: discussion.hostId,
    hostName: host?.name ?? "",
    members: discussion.members,
    rounds: discussion.rounds,
    completedRounds: discussion.completedRounds,
    postCount: discussion.posts.length,
    failedPostCount: discussion.posts.filter((post) => post.status === "failed").length,
    roundSummaries: discussion.roundSummaries ?? [],
    memberStates: discussion.memberStates ?? [],
    conclusion: discussion.conclusion,
    ...(discussion.error ? { error: discussion.error } : {}),
    createdAt: discussion.createdAt,
    updatedAt: discussion.updatedAt,
    ...(discussion.finishedAt != null ? { finishedAt: discussion.finishedAt } : {}),
  };
}

/**
 * 讨论编排器：run 在后台跑（fire-and-forget），控制面动作（取消/提前结束/重试总结）
 * 随时可以插入；测试通过 whenSettled 等待编排结束。
 */
export class DiscussionService {
  private readonly runs = new Map<string, RunHandle>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly states = new Map<string, Map<string, DiscussionMemberState>>();
  private emitFn: (summary: DiscussionSummary) => void;

  constructor(private readonly deps: DiscussionServiceDeps) {
    this.emitFn = deps.emit;
  }

  /** 装配期替换状态出口（main 进程把 broadcast 接进来） */
  setEmitter(emit: (summary: DiscussionSummary) => void): void {
    this.emitFn = emit;
  }

  async createDiscussion(
    input: CreateDiscussionInput,
    sessionExperts: ExpertProfile[] = [],
    runModel?: PhaseModelRef,
  ): Promise<Discussion> {
    const sessionId = typeof input?.sessionId === "string" ? input.sessionId.trim() : "";
    if (!sessionId) {
      throw new Error("缺少会话 id");
    }
    if (!hasSession(sessionId)) {
      throw new Error("会话不存在，无法发起讨论");
    }
    const topic = typeof input.topic === "string" ? input.topic.trim() : "";
    if (!topic) {
      throw new Error("讨论议题不能为空");
    }
    if (charLength(topic) > DISCUSSION_TOPIC_MAX_CHARS) {
      throw new Error(`议题不能超过 ${DISCUSSION_TOPIC_MAX_CHARS} 字`);
    }
    const rounds = normalizeRounds(input.rounds);
    const memberIds = normalizeMemberIds(input.memberIds);
    if (memberIds.length < DISCUSSION_MIN_MEMBERS || memberIds.length > DISCUSSION_MAX_MEMBERS) {
      throw new Error(
        `讨论成员（含主持人）需 ${DISCUSSION_MIN_MEMBERS}–${DISCUSSION_MAX_MEMBERS} 人（当前 ${memberIds.length}）`,
      );
    }
    const hostId = typeof input.hostId === "string" ? input.hostId.trim() : "";
    if (!hostId) {
      throw new Error("请指定主持人");
    }
    if (!memberIds.includes(hostId)) {
      throw new Error("主持人必须是讨论成员之一");
    }

    // 成员必须来自已启用专家（禁用/已删除的一律拒绝，不做静默替换）
    // sessionExperts 仅由宿主已校验的会话团队注入，renderer IPC 不接受此参数。
    const experts = [...await this.deps.experts(), ...sessionExperts];
    const enabled = new Map(
      experts.filter((expert) => expert.enabled).map((expert) => [expert.id, expert]),
    );
    const missing = memberIds.filter((id) => !enabled.has(id));
    if (missing.length) {
      throw new Error(`成员未启用或不存在：${missing.join("、")}`);
    }
    const members: DiscussionMember[] = memberIds.map((id) => {
      const expert = enabled.get(id)!;
      const role = expert.scope?.trim();
      // 将实际阶段模型写入成员快照，主持人评估、总结及重试复用同一选择。
      // 用户手动发起且未指定模型时仍沿用原有的全局默认行为。
      const model = expert.model ?? runModel;
      return { id, name: expert.name, ...(role ? { role } : {}), ...(model ? { model } : {}) };
    });

    // 每会话仅一场讨论；其他会话独立运行，不相互占用。
    const active = listActiveDiscussions();
    if (active.some((item) => item.sessionId === sessionId)) {
      throw new Error("本会话已有讨论进行中，请等待结束或先取消");
    }

    const now = Date.now();
    const discussion: Discussion = {
      id: randomUUID(),
      sessionId,
      topic,
      status: "running",
      hostId,
      members,
      rounds,
      completedRounds: 0,
      generation: 1,
      posts: [],
      roundSummaries: [],
      memberStates: [],
      conclusion: null,
      createdAt: now,
      updatedAt: now,
    };
    insertDiscussion(discussion, now);
    this.emitSummary(discussion.id);
    this.launch(this.newHandle(discussion.id, discussion.generation), (handle) => this.run(handle));
    return getDiscussion(discussion.id) ?? discussion;
  }

  /** 取消：不产结论，已有发言保留只读；迟到结果按新 generation 丢弃 */
  async cancelDiscussion(id: string): Promise<Discussion> {
    const discussion = this.requireDiscussion(id);
    if (!ACTIVE_STATUSES.includes(discussion.status)) {
      return discussion;
    }
    this.stopRun(id);
    claimGeneration(id, discussion.generation + 1, "cancelled", Date.now());
    this.emitSummary(id);
    return getDiscussion(id) ?? discussion;
  }

  /** 提前结束并总结：用已完成轮次的发言出结论，状态 summarized_early */
  async finishDiscussion(id: string): Promise<Discussion> {
    const discussion = this.requireDiscussion(id);
    if (discussion.status === "summarizing") {
      return discussion;
    }
    if (discussion.status !== "running") {
      throw new Error("只有进行中的讨论可以提前结束并总结");
    }
    if (!discussion.posts.some((post) => post.status === "ok" && post.text.trim())) {
      throw new Error("还没有已完成的发言，无法提前结束");
    }
    // 在途轮次的结果直接作废（不让「提前结束」被迟到发言拖住）
    this.stopRun(id);
    const generation = discussion.generation + 1;
    claimGeneration(id, generation, "summarizing", Date.now());
    this.emitSummary(id);
    this.launch(this.newHandle(id, generation), (handle) => this.summarize(handle));
    return getDiscussion(id) ?? discussion;
  }

  /** 重试只使用原讨论记录，不重跑成员。与新建会议共用每会话一个活动讨论的约束。 */
  async retrySummary(id: string): Promise<Discussion> {
    const discussion = this.requireDiscussion(id);
    if (discussion.status !== "summary_failed") {
      throw new Error("只有总结失败的讨论可以重试总结");
    }
    if (this.runs.has(id)) {
      return discussion;
    }
    if (listActiveDiscussions().some(item => item.sessionId === discussion.sessionId)) {
      throw new Error("本会话已有讨论进行中，请等待结束或先取消");
    }
    const generation = discussion.generation + 1;
    claimGeneration(id, generation, "summarizing", Date.now());
    this.emitSummary(id);
    this.launch(this.newHandle(id, generation), (handle) => this.summarize(handle));
    return getDiscussion(id) ?? discussion;
  }

  getDiscussion(id: string): Discussion | null {
    const discussion = getDiscussion(id);
    return discussion ? this.withStates(discussion) : null;
  }

  /** 会话内的讨论摘要（新→旧）：面板列表用，不含发言正文 */
  listDiscussions(sessionId: string): DiscussionSummary[] {
    if (!sessionId) {
      return [];
    }
    return listDiscussions(sessionId).map((item) => toSummary(this.withStates(item)));
  }

  /** 等待某场讨论的后台编排结束（无在途 run 时立刻 resolve） */
  whenSettled(id: string): Promise<void> {
    return this.pending.get(id) ?? Promise.resolve();
  }

  private requireDiscussion(id: string): Discussion {
    const discussion = getDiscussion(String(id ?? "").trim());
    if (!discussion) {
      throw new Error("讨论不存在");
    }
    return discussion;
  }

  private newHandle(discussionId: string, generation: number): RunHandle {
    return { discussionId, generation, controller: new AbortController(), active: true };
  }

  /** 作废当前这一代运行：标记失效 + 打断等待（模型请求本身无法中断，结果会被丢弃） */
  private stopRun(discussionId: string): void {
    const handle = this.runs.get(discussionId);
    if (!handle) {
      return;
    }
    handle.active = false;
    handle.controller.abort();
    this.runs.delete(discussionId);
    this.states.delete(discussionId);
  }

  private launch(handle: RunHandle, task: (handle: RunHandle) => Promise<void>): void {
    this.runs.set(handle.discussionId, handle);
    const running = task(handle)
      .catch((error: unknown) => {
        // 编排本身的异常不该让讨论永远卡在 running：兜底标 failed
        this.settle(handle, { status: "failed", error: errorText(error) });
      })
      .finally(() => {
        if (this.runs.get(handle.discussionId) === handle) {
          this.runs.delete(handle.discussionId);
        }
        if (this.pending.get(handle.discussionId) === running) this.pending.delete(handle.discussionId);
      });
    this.pending.set(handle.discussionId, running);
  }

  private isCurrent(handle: RunHandle): boolean {
    return handle.active && this.runs.get(handle.discussionId) === handle;
  }

  private withStates(discussion: Discussion): Discussion {
    const live = this.states.get(discussion.id);
    const round = Math.min(discussion.completedRounds + 1, discussion.rounds);
    return { ...discussion, memberStates: discussion.members.map((member) => {
      if (discussion.status === "cancelled" || discussion.status === "interrupted") {
        return { memberId: member.id, status: "failed", round,
          error: discussion.status === "cancelled" ? "讨论已取消" : "讨论因进程重启中断" };
      }
      const active = live?.get(member.id);
      if (active) return active;
      const post = [...discussion.posts].reverse().find((item) => item.memberId === member.id);
      if (post?.status === "failed") return { memberId: member.id, status: "failed", round: post.round, error: post.error };
      if (post && discussion.status === "running") return { memberId: member.id, status: "exchanging", round: post.round };
      if (post) return { memberId: member.id, status: "done", round: post.round };
      if (!["running", "summarizing"].includes(discussion.status)) {
        return { memberId: member.id, status: "failed", round, error: discussion.error ?? "讨论已停止" };
      }
      return { memberId: member.id, status: "waiting", round };
    }) };
  }

  private markMember(handle: RunHandle, state: DiscussionMemberState): void {
    if (!this.isCurrent(handle)) return;
    let states = this.states.get(handle.discussionId);
    if (!states) { states = new Map(); this.states.set(handle.discussionId, states); }
    states.set(state.memberId, state);
    this.emitSummary(handle.discussionId);
  }

  private async completeHost(handle: RunHandle, request: DiscussionCompletion, maxTokens = 4096): Promise<string> {
    const invoke = () => raceAbort(
      this.deps.complete(request, { maxTokens, jsonObject: !handle.promptOnly }),
      handle.controller.signal,
    );
    try {
      return await invoke();
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (!this.isCurrent(handle) || handle.promptOnly || (status !== 400 && status !== 422) ||
          !/response[_ ]format|json_object/i.test(errorText(error))) throw error;
      handle.promptOnly = true;
      return invoke();
    }
  }

  /** 轮次循环：每轮并行发言 → 落库 → 下一轮；全轮失败或结束就交给 summarize */
  private async run(handle: RunHandle): Promise<void> {
    const discussion = getDiscussion(handle.discussionId);
    if (!discussion) {
      return;
    }
    for (let round = 1; round <= discussion.rounds; round += 1) {
      if (!this.isCurrent(handle)) {
        return;
      }
      const current = getDiscussion(handle.discussionId);
      if (!current) {
        return;
      }
      const posts = await this.speakRound(current, round, buildTranscript(current.posts), handle);
      // 迟到的整轮结果：取消/提前结束/换代后这里直接丢弃，不补发言、不改状态
      if (!this.isCurrent(handle)) {
        return;
      }
      if (!insertPostsGuarded(handle.discussionId, handle.generation, posts)) {
        return;
      }
      const succeeded = posts.filter((post) => post.status === "ok").length;
      if (succeeded === 0) {
        this.settle(handle, {
          status: "failed",
          error: `第 ${round} 轮全部成员发言失败，讨论终止`,
        });
        return;
      }
      const fallbackSummary = posts.filter((post) => post.status === "ok")
        .map((post) => `${post.memberName}：${truncateChars(post.text.replace(/\s+/g, " "), 150).text}`)
        .join("；");
      let roundSummary = fallbackSummary;
      let consensusReached = false;
      let consensus: string[] = [];
      try {
        const generated = await this.completeHost(handle, buildRoundSummaryPrompt(current, round, posts));
        const assessment = normalizeRoundSummary(generated);
        if (assessment.summary) roundSummary = assessment.summary;
        consensus = assessment.consensus;
        // 有缺席或失败成员时，主持人的判断不能冒充全员已达成共识。
        consensusReached = assessment.consensusReached && succeeded === current.members.length;
      } catch {
        // 阶段总结失败不抹去已经落库的成员观点，保留可回看的摘要。
      }
      if (!this.isCurrent(handle)) return;
      updateGuarded(handle.discussionId, handle.generation, {
        completedRounds: round,
        roundSummaries: [...(current.roundSummaries ?? []), { round, summary: roundSummary, consensusReached, consensus, createdAt: Date.now() }],
      });
      for (const post of posts) if (post.status === "ok") {
        this.markMember(handle, { memberId: post.memberId, status: round < discussion.rounds ? "exchanging" : "done", round });
      }
      this.emitSummary(handle.discussionId);
      if (consensusReached) {
        await this.summarize(handle);
        return;
      }
    }
    if (!this.isCurrent(handle)) {
      return;
    }
    await this.summarize(handle);
  }

  /** 一轮发言：成员并行（并发上限），单成员失败只记 failed，不重试 */
  private async speakRound(
    discussion: Discussion,
    round: number,
    transcript: string,
    handle: RunHandle,
  ): Promise<DiscussionPost[]> {
    const now = Date.now();
    const limit = this.deps.memberConcurrency ?? DEFAULT_MEMBER_CONCURRENCY;
    const results = await mapWithLimit(discussion.members, limit, async (member) => {
      this.markMember(handle, { memberId: member.id, status: "thinking", round });
      try {
        const raw = await raceAbort(
          this.deps.complete({
          system: buildMemberSystemPrompt(member),
          prompt: buildMemberPrompt({
            topic: discussion.topic,
            round,
            rounds: discussion.rounds,
            transcript,
          }),
          ...(member.model ? { providerId: member.model.providerId, modelId: member.model.modelId } : {}),
        }),
        handle.controller.signal,
      );
      const text = raw.trim();
      if (!text) {
        throw new Error("模型未返回内容");
      }
      this.markMember(handle, { memberId: member.id, status: "done", round });
      return text;
      } catch (error) {
        this.markMember(handle, { memberId: member.id, status: "failed", round, error: errorText(error) });
        throw error;
      }
    });
    return results.map((result, index) => {
      const member = discussion.members[index]!;
      if (result.status === "fulfilled") {
        const { text, truncated } = truncateChars(result.value, DISCUSSION_POST_MAX_CHARS);
        return {
          id: randomUUID(),
          round,
          memberId: member.id,
          memberName: member.name,
          status: "ok" as const,
          text,
          ...(truncated ? { truncated: true } : {}),
          createdAt: now,
        };
      }
      return {
        id: randomUUID(),
        round,
        memberId: member.id,
        memberName: member.name,
        status: "failed" as const,
        text: "",
        error: errorText(result.reason),
        createdAt: now,
      };
    });
  }

  /** 仅修复空正文或结构异常，不重跑专家，不重复请求被拒绝、超时或中断的调用。 */
  private async conclude(handle: RunHandle, discussion: Discussion): Promise<DiscussionConclusion> {
    const request = buildSummaryPrompt(discussion);
    const context = {
      coveredRounds: discussion.completedRounds,
      participation: summarizeParticipation(discussion.members, discussion.posts),
    };
    const parse = (raw: string) => normalizeConclusion(raw, { ...context, now: Date.now() });
    let raw: string;
    try {
      raw = await this.completeHost(handle, request);
    } catch (error) {
      if (!this.isCurrent(handle) || !/未返回文本内容/.test(errorText(error)) ||
          (error as { status?: number } | null)?.status) throw error;
      raw = "";
    }
    try {
      return parse(raw);
    } catch (error) {
      // 非结构化的拒答留给用户手动处理，不能通过改写指令反复请求。
      if (!this.isCurrent(handle) || (raw.trim() && !raw.includes("{"))) throw error;
      const repaired = await this.completeHost(handle, {
        ...request,
        prompt: request.prompt + "\n\n上次输出未通过校验，原因是" + errorText(error) +
          "。请从原始发言重新提取共同判断，优先写各方明确认可的原则或限制。每项一句话。只返回四个指定字段组成的 JSON 对象，不要用 summary 代替 consensus。若没有共同判断，请如实保留分歧，不要编造。",
      }, 8192);
      return parse(repaired);
    }
  }

  /** 只有有效结论才能完成。确实无法总结时保留发言，允许手动重试。 */
  private async summarize(handle: RunHandle): Promise<void> {
    const discussion = getDiscussion(handle.discussionId);
    if (!discussion) {
      return;
    }
    const finalStatus: DiscussionStatus =
      discussion.completedRounds < discussion.rounds ? "summarized_early" : "completed";
    if (!updateGuarded(handle.discussionId, handle.generation, { status: "summarizing" })) {
      return;
    }
    this.emitSummary(handle.discussionId);
    let conclusion: DiscussionConclusion;
    try {
      conclusion = await this.conclude(handle, discussion);
    } catch (error) {
      // 取消/提前结束导致的打断：不改状态、不补总结
      if (!this.isCurrent(handle)) {
        return;
      }
      this.settle(handle, { status: "summary_failed", error: errorText(error) });
      return;
    }
    if (!this.isCurrent(handle)) {
      return;
    }
    this.settle(handle, { status: finalStatus, conclusion });
  }

  /** 终结一次运行：带 generation 守卫，已换代（取消/中断）时不覆盖状态 */
  private settle(
    handle: RunHandle,
    patch: { status: DiscussionStatus; conclusion?: DiscussionConclusion; error?: string },
  ): void {
    const now = Date.now();
    const updated = updateGuarded(handle.discussionId, handle.generation, {
      status: patch.status,
      ...(patch.conclusion ? { conclusion: patch.conclusion } : {}),
      // 成功终结时清掉上一次失败留下的错误摘要（重试总结的场景）
      error: patch.error ?? null,
      finishedAt: now,
      updatedAt: now,
    });
    if (updated) {
      this.states.delete(handle.discussionId);
      this.emitSummary(handle.discussionId);
    }
  }

  private emitSummary(discussionId: string): void {
    const discussion = this.getDiscussion(discussionId);
    if (!discussion) {
      return;
    }
    try {
      this.emitFn(toSummary(discussion));
    } catch {
      // 渲染层订阅异常不影响讨论本身
    }
  }
}

/** 生产用实例：模型走 completeOnce（无 tools），专家来自 ~/.zen/experts.json */
export const discussions = new DiscussionService({
  complete: ({ prompt, system, providerId, modelId }, output) =>
    completeOnce(prompt, { system, providerId, modelId, ...output, timeoutMs: MODEL_TIMEOUT_MS, reasoningEffort: "lowest", finalTextOnly: true }),
  experts: () => loadExperts(),
  emit: () => {
    // 由 discussion-ipc 注册真实出口（broadcast 到渲染层）
  },
});

/** 状态摘要出口在装配期注入（discussion-ipc 注册时接上 broadcast） */
export function setDiscussionEmitter(emit: (summary: DiscussionSummary) => void): void {
  discussions.setEmitter(emit);
}

export function createDiscussion(input: CreateDiscussionInput): Promise<Discussion> {
  return discussions.createDiscussion(input);
}

export function cancelDiscussion(id: string): Promise<Discussion> {
  return discussions.cancelDiscussion(id);
}

export function finishDiscussion(id: string): Promise<Discussion> {
  return discussions.finishDiscussion(id);
}

export function retrySummary(id: string): Promise<Discussion> {
  return discussions.retrySummary(id);
}

export function readDiscussion(id: string): Discussion | null {
  return discussions.getDiscussion(id);
}

export function readDiscussions(sessionId: string): DiscussionSummary[] {
  return discussions.listDiscussions(sessionId);
}
