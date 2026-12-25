/// <reference lib="es2023.array" />
// The embedded core uses Array.findLast, available in the desktop Node runtime.
import {
  Engine, MemoryRepositories, latestAssignment, runningAssignment, threadKey,
} from "./upstream";
import type {
  Assignment, Candidate, Decision, OutboundMessage, Policy, Thread, Ticket, Trigger, TriggerDisposition,
} from "./upstream";

const source = "vela";
const sender = "user";
const directOnly: Policy = {
  version: "vela-direct-v1", paused: false, evalTimeoutMs: 30_000,
  gate(trigger) {
    if (trigger.source !== source || trigger.actor.source !== source || trigger.actor.id !== sender ||
        !trigger.human || trigger.addressed !== "direct" || !trigger.text.trim()) {
      return { admissible: false, reason: "notDirect" };
    }
    return { admissible: true, strength: "explicit", basis: { source, via: "addressed", addressed: "direct", sender } };
  },
  revalidate: mandate => mandate.policyVersion === directOnly.version &&
    mandate.strength === "explicit" && mandate.actor.source === source && mandate.actor.id === sender,
  admitsInferred: () => false,
};

/** A Vela session processes one explicit message at a time. Only an open question
 * carries an assignment across turns. Completed work cannot grant new authority. */
export interface TicketSnapshot {
  thread: Thread;
  ticket: Ticket;
  decision: Decision;
  inputs: { trigger: Trigger; disposition: TriggerDisposition }[];
}

type Job = { ticketId: string; assignmentId: string };

/** Synchronous ports. The model runs only after the Engine transaction commits. */
export class LocalTicket {
  private readonly repo = new MemoryRepositories();
  private readonly engine: Engine;
  private readonly thread;
  private candidate?: Candidate;
  private job?: Job;
  private readonly outbox = new Map<string, OutboundMessage>();

  constructor(sessionId: string, previous?: TicketSnapshot) {
    this.thread = { source, id: sessionId };
    if (previous) {
      const { thread, ticket, decision, inputs } = previous;
      if (thread.key !== threadKey(this.thread) || thread.subscriptions.length !== 1 ||
          thread.subscriptions[0] !== ticket.id || decision.ticketId !== ticket.id ||
          decision.kind !== "accept" || !directOnly.revalidate(ticket.mandate) ||
          !runningAssignment(ticket) || ticket.ended) {
        throw new Error("本地 Super-agent 工单与当前会话不匹配");
      }
      this.repo.threads.save(thread);
      this.repo.tickets.save(ticket);
      this.repo.decisions.save(decision);
      for (const { trigger, disposition } of inputs) {
        this.repo.triggers.save(trigger);
        this.repo.triggers.saveDisposition(trigger.id, disposition);
      }
    }
    const enqueue = (ticket: Ticket, assignment: Assignment) => {
      if (this.job && this.job.assignmentId !== assignment.id) throw new Error("本地工单分派冲突");
      this.job = { ticketId: ticket.id, assignmentId: assignment.id };
    };
    this.engine = new Engine({
      repo: this.repo,
      policy: () => directOnly,
      scope: { scope: input => input.source === source && input.meta.sessionId === sessionId
        ? { listened: true, observed: false } : { listened: false, reason: "wrongSession" } },
      assessor: { request: candidate => { this.candidate = candidate; } },
      executor: {
        start: enqueue, deliver: enqueue,
        stop: (_, assignment) => { if (this.job?.assignmentId === assignment.id) this.job = undefined; },
      },
      outbox: {
        send: message => { if (!this.outbox.has(message.id)) this.outbox.set(message.id, message); },
        status: id => this.outbox.has(id) ? "pending" : undefined,
        withdraw: id => { this.outbox.delete(id); },
      },
    });
  }

  /** Intake wakes the subscribed worker for a follow-up, or queues a new Eval.
   * The caller already chose this framework. Explicit direct requests need no router LLM. */
  dispatch(id: string, text: string) {
    const result = this.engine.receive({
      id, text, at: new Date().toISOString(), source, actor: { source, id: sender }, human: true,
      addressed: "direct", threads: [this.thread], meta: { sessionId: this.thread.id },
      channel: { source, thread: threadKey(this.thread), address: { sessionId: this.thread.id } },
    });
    if (result !== "stored") throw new Error("本地 Super-agent 请求重复或不在当前会话内");
    this.engine.evaluateDue();
    const candidate = this.candidate;
    if (candidate) {
      if (candidate.strength !== "explicit" || candidate.triggers.length !== 1 ||
          candidate.triggers[0]?.id !== id) throw new Error("本地工单需要一条明确的用户请求");
      this.engine.candidateDelivered(candidate.evalId);
      this.engine.decide(id, {
        evalId: candidate.evalId, kind: "accept", title: text.trim().slice(0, 80),
        scope: text, reason: "Explicit Vela request",
      });
    }
    if (!this.job) throw new Error("本地 Super-agent 未分派任务");
    const { ticketId, assignmentId } = this.job;
    const ticket = this.repo.tickets.get(ticketId)!;
    if (latestAssignment(ticket)?.state === "pending") this.engine.assignmentStarted(ticketId, assignmentId);
    if (ticket.undelivered.length) {
      this.engine.inputsDelivered(ticketId, assignmentId, ticket.undelivered);
      this.engine.inputsRead(ticketId, ticket.undelivered);
    }
    const trigger = this.repo.triggers.get(id);
    const delivered = ticket.inputs.some(input => input.kind === "trigger" &&
      input.triggerId === id && ticket.undelivered.includes(input.id));
    if (!trigger || (ticket.origin.triggerId !== id && !delivered)) {
      throw new Error("当前消息未送达本地工单");
    }
    this.engine.report(ticketId, { state: "progress", summary: "Running", question: null });
    return { ...this.job, message: trigger.text };
  }

  finish(job: Job, triggerId: string, outcome: { kind: "ready" | "waiting"; text: string }): string {
    const { ticketId, assignmentId } = job;
    const { text, kind } = outcome;
    if (!text.trim()) throw new Error("本地工单未返回结果");
    this.engine.report(ticketId, {
      state: kind, summary: text.slice(0, 500),
      ...(kind === "waiting" ? { question: text, askedBy: triggerId } : {}),
    });
    this.engine.turnEnded(ticketId, assignmentId);
    const reply = this.engine.reply(kind === "waiting"
      ? { ticketId, purpose: "attention", question: text, text }
      : { ticketId, purpose: "result", text });
    const message = this.outbox.get(reply.id);
    if (message?.ticketId !== ticketId || message.channel.thread !== threadKey(this.thread)) {
      throw new Error("本地工单回复地址不匹配");
    }
    return message.text;
  }

  interrupt(job: Job, cancelled: boolean) {
    if (cancelled) this.engine.stopTicket(job.ticketId, "Cancelled");
    else {
      this.engine.report(job.ticketId, { state: "failed", summary: "Execution interrupted" });
      this.engine.turnEnded(job.ticketId, job.assignmentId);
    }
  }

  snapshot(ticketId: string): TicketSnapshot {
    const ticket = this.repo.tickets.get(ticketId)!;
    const inputIds = [...ticket.origin.triggerIds, ...ticket.inputs.flatMap(
      input => input.kind === "trigger" ? [input.triggerId] : [],
    )];
    return {
      ticket,
      thread: this.repo.threads.get(threadKey(this.thread))!,
      decision: this.repo.decisions.get(ticket.decisionId)!,
      inputs: inputIds.map(id => ({
        trigger: this.repo.triggers.get(id)!, disposition: this.repo.triggers.disposition(id)!,
      })),
    };
  }
}
