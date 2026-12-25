import { uuidLike } from "../agent-parts";
import type { FrameworkTurn } from "../framework-run";
import { LocalTicket, type TicketSnapshot } from "./ticket";
import { key, latestAssignment, ticketStage } from "./upstream";
import { runWorker } from "./worker";

type Line = { role: "user" | "assistant"; content: string };
interface Checkpoint {
  version: 1;
  sessionId: string;
  recentIds: string[];
  history: Line[];
  current: TicketSnapshot;
}

function restore(raw: string | undefined, sessionId: string): Checkpoint | undefined {
  if (raw === undefined) return;
  try {
    const state: Checkpoint = JSON.parse(raw);
    if (state.version === 1 && state.sessionId === sessionId &&
        Array.isArray(state.recentIds) && state.recentIds.every(id => typeof id === "string") &&
        Array.isArray(state.history) && state.history.every((line, i) =>
          line.role === (i % 2 ? "assistant" : "user") && typeof line.content === "string") &&
        state.history.length % 2 === 0 && state.current.thread.ref.id === sessionId &&
        latestAssignment(state.current.ticket)?.report) return state;
  } catch {
    // Never log a malformed checkpoint. It can contain private conversation text.
  }
  throw new Error("本地 Super-agent 工单存档无效，请核实上次运行结果后新建会话");
}

/** Limit prior conversational text, keeping complete turn pairs and the latest
 * question. Tool outputs and internal reasoning stay inside their own invocation. */
function tail(history: Line[], window: number | undefined): Line[] {
  let remaining = Math.min(96_000, window || 96_000);
  let start = history.length;
  while (start >= 2 && history.length - start < 32) {
    remaining -= history[start - 1]!.content.length + history[start - 2]!.content.length;
    if (remaining < 0 && start !== history.length) break;
    start -= 2;
  }
  return history.slice(start);
}

export async function run(turn: FrameworkTurn): Promise<string> {
  const { modelHistoryStore: store, frameworkRunId, contextWindow } = turn.config;
  const sessionId = turn.sessionId;
  const user = turn.history().at(-1);
  if (user?.role !== "user" || !user.content.trim()) throw new Error("本地 Super-agent 需要明确的用户请求");
  const triggerId = key("vela", sessionId, frameworkRunId || uuidLike());
  const previous = restore(await store?.loadFrameworkState?.(), sessionId);
  await turn.boundary();
  const stage = previous && ticketStage(previous.current.ticket);
  const save = async (state: Checkpoint) => store?.saveFrameworkState?.(JSON.stringify(state));

  // A process may have died between an approved write and its result. Reconcile
  // once, explicitly, before accepting any new work. Never restart a lost worker.
  if (previous && stage?.stage === "working") {
    const ticketId = previous.current.ticket.id;
    const interrupted = new LocalTicket(sessionId, previous.current);
    interrupted.interrupt({ ticketId, assignmentId: latestAssignment(previous.current.ticket)!.id }, false);
    await save({ ...previous, current: interrupted.snapshot(ticketId) });
    throw new Error("上次本地 Super-agent 工单意外中断。本次未执行，请先核实文件和工具结果再发送");
  }
  if (previous?.recentIds.includes(triggerId)) throw new Error("本地 Super-agent 已处理过这条消息，未重复执行");

  const resume = stage?.stage === "person" && stage.action === "answer" ? previous?.current : undefined;
  const local = new LocalTicket(sessionId, resume);
  const job = local.dispatch(triggerId, user.content);
  const previousLines = tail(previous?.history ?? [], contextWindow);
  const messages: Line[] = [...previousLines, { role: "user", content: job.message }];
  const recentIds = [...(previous?.recentIds ?? []).slice(-127), triggerId];
  const checkpoint = (history: Line[]) => save({
    version: 1, sessionId, recentIds, history, current: local.snapshot(job.ticketId),
  });

  // The host encrypts and commits this snapshot before any model or tool runs.
  await checkpoint(previousLines);
  let answer: string;
  try {
    await turn.boundary();
    const outcome = await runWorker(turn, { messages, resuming: !!resume });
    await turn.boundary();
    answer = local.finish(job, triggerId, outcome);
  } catch (error) {
    local.interrupt(job, turn.signal.aborted);
    await checkpoint(previousLines);
    throw error;
  }
  await checkpoint(tail([...messages, { role: "assistant", content: answer }], contextWindow));
  return answer;
}
