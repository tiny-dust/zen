import { randomUUID } from "node:crypto";
import type { AgentDoneReason, AgentRunRequest } from "@vela/shared";
import { AgentPreparationError, isAgentPreparing, type AgentPreparationLease } from "./agent-preparation";
import type { AgentRunResult, RunAgentOptions } from "./agent-runner";
import { frameworkStateStore } from "./framework-state";
import { appendMessage, ensureSessionTitle, getSession, getWorkspace } from "./workspace-db";
import { loadAgentSettings } from "./zen-dir";
import {
  followupSuperAgent, getSuperAgentConnection, getSuperAgentRun, runSuperAgent, stopSuperAgent,
  SuperAgentUnconfirmedError, SuperAgentWaitingError, type SuperAgentStatus,
} from "./super-agent";

const active = new Map<string, { controller: AbortController; finished: Promise<AgentRunResult> }>();
export const isRemoteRunActive = (sessionId: string) => active.has(sessionId);

export async function cancelRemoteRun(sessionId: string) {
  const run = active.get(sessionId);
  if (!run) return { ok: false, error: "未找到正在运行的远端任务" };
  run.controller.abort();
  return run.finished;
}

export function interruptRemoteRuns() {
  for (const run of active.values()) run.controller.abort();
}

function project(sessionId: string) {
  const session = getSession(sessionId)?.session;
  if (!session?.workspaceId || session.workspaceId === "common") throw new Error("请先选择已连接仓库的项目会话");
  const root = getWorkspace(session.workspaceId)?.path;
  if (!root) throw new Error("项目目录不可用");
  return { root, session };
}

interface RemoteRef {
  runId: string;
  connectionId: string;
  ticketId?: string;
  messageId?: string;
  pending: boolean;
}

function binding(sessionId: string, root: string, current: () => boolean) {
  const store = frameworkStateStore(sessionId, ["deepseek-superagent", root], current);
  return {
    async read(): Promise<RemoteRef | undefined> {
      const value = await store.loadFrameworkState();
      if (!value) return;
      const ref = JSON.parse(value) as RemoteRef;
      if (!ref?.runId || !ref.connectionId || typeof ref.pending !== "boolean") throw new Error("请先核对远端运行记录");
      return ref;
    },
    save: (ref: RemoteRef) => store.saveFrameworkState(JSON.stringify(ref)),
  };
}

const terminal = (status: SuperAgentStatus) => ["completed", "failed", "rejected", "stopped"].includes(status.state);

/** Only accepts a session ID, never a renderer-supplied URL, repository or remote ticket. */
export async function inspectRemoteRun(sessionId: string, stop = false) {
  const { root } = project(sessionId);
  const idle = () => !active.has(sessionId) && !isAgentPreparing(sessionId);
  const store = binding(sessionId, root, idle);
  const ref = await store.read();
  if (!ref) throw new Error("此会话没有远端运行记录");
  if (stop && !idle()) throw new Error("请使用当前运行的停止按钮");
  const run = { workspaceRoot: root, runId: ref.runId, connectionId: ref.connectionId };
  const result = await (stop ? stopSuperAgent(run) : getSuperAgentRun(run));
  // Queries must never reopen a terminal run or overwrite a newer turn with the same ticket.
  if (idle() && ref.pending && terminal(result)) {
    const latest = await store.read();
    if (idle() && latest?.runId === ref.runId && latest.messageId === ref.messageId) {
      await store.save({ ...ref, pending: false, ticketId: result.ticketId ?? ref.ticketId });
    }
  }
  return result;
}

const notSent = (error: string): AgentRunResult => ({ ok: false, error, code: "remote_not_sent" });

export async function runRemoteRequest(
  request: AgentRunRequest, options: RunAgentOptions, lease: AgentPreparationLease,
): Promise<AgentRunResult> {
  const { sessionId } = request;
  if (!options.confirmRemote || request.framework !== "deepseek-superagent" || request.background ||
      request.taskScope || request.runtimeCli || request.approvePlan || request.attachments?.length) {
    return notSent("Super-agent 仅允许在桌面确认后发送单条纯文本消息");
  }
  if (active.has(sessionId)) return notSent("此会话已有运行中的远端任务");
  const content = request.display?.content ?? request.userMessage;
  const prompt = typeof content === "string" ? content.trim() : "";
  if (!prompt || prompt.length > 4000 || prompt.includes("\0")) return notSent("请发送 1 至 4000 个字符的纯文本任务");

  let dispatched = false;
  try {
    const { root, session } = project(sessionId);
    const assertTarget = () => {
      const now = project(sessionId);
      if (now.root !== root || now.session.workspaceId !== session.workspaceId ||
          (request.workspaceId && request.workspaceId !== session.workspaceId)) throw new Error("工作区已变化，未发送");
      if (session.mode === "plan" || now.session.mode === "plan") throw new Error("远端服务无法保证仅规划，不能发送");
      if (options.sessions.get(sessionId)?.getRunState().runActive) throw new Error("当前会话仍在执行本地任务");
    };
    const assertAuthorized = async () => {
      if ((await lease.wait(loadAgentSettings)).permissionMode !== "full") {
        throw new Error("远端服务无法逐项审批，仅在完全访问权限下可用");
      }
      assertTarget();
    };
    await assertAuthorized();
    const connection = await lease.wait(() => getSuperAgentConnection(root));
    const { connectionId } = connection;
    if (!connection.available || !connectionId) return notSent(connection.reason ?? "远端服务不可用");
    const controller = new AbortController();
    const store = binding(sessionId, root, () => lease.isActive() && (dispatched || !controller.signal.aborted));
    const previous = await lease.wait(store.read);
    const messageId = request.display?.id || randomUUID();
    if (messageId === previous?.messageId) return notSent("已记录此消息，请先核对远端状态");
    let ticketId: string | undefined;
    if (previous?.pending) {
      if (previous.connectionId !== connectionId) return notSent("此会话仍有其他连接的未结工单，请先核对");
      const status = await lease.wait(() => getSuperAgentRun({ ...previous, workspaceRoot: root }));
      if (status.state === "waiting" || status.state === "review") {
        if (!status.ticketId || (previous.ticketId && status.ticketId !== previous.ticketId)) return notSent("请先核对原工单");
        ticketId = status.ticketId;
      } else if (!terminal(status)) {
        return notSent("远端请求尚未结束，请在运行框架菜单核对状态。未重新提交。");
      }
    }
    const confirmed = await lease.wait(() => options.confirmRemote!([
      `服务  ${connection.service}   仓库  ${connection.repository}`,
      ticketId ? `补充到工单 ${ticketId}` : "创建新的远端任务",
      "只发送以下正文，不含聊天历史和附件。服务独立执行，可写入仓库、发布评论和创建 PR。退出客户端不能保证停止远端执行。",
      prompt,
    ].join("\n\n")));
    if (confirmed !== true) return notSent("没有发送远端任务");
    await assertAuthorized();

    const runId = ticketId && previous ? previous.runId : lease.runId;
    const ref = { connectionId, runId, ticketId, messageId, pending: true };
    const startedAt = Date.now();
    const execute = async (): Promise<AgentRunResult> => {
      const args = {
        workspaceRoot: root, connectionId, runId, prompt, approved: true, permissionMode: "full" as const,
        signal: controller.signal,
        beforeSubmit: async () => {
          // The network identity check can outlive the confirmation dialog. Recheck before the first PUT.
          await assertAuthorized();
          controller.signal.throwIfAborted();
          await lease.wait(() => store.save(ref));
          lease.assertCurrent();
          assertTarget();
          lease.endPreparation();
          ensureSessionTitle(sessionId, prompt.slice(0, 24));
          appendMessage(sessionId, {
            id: messageId, role: "user", content: prompt, createdAt: startedAt,
            meta: { framework: "deepseek-superagent", remoteRunId: runId },
          });
          dispatched = true;
        },
        onStatus: (_text: string, status: SuperAgentStatus) => {
          ticketId = status.ticketId ?? ticketId;
          options.send?.({ type: "status", sessionId, status: "tool-running" });
        },
      };
      let text = "";
      let reason: AgentDoneReason = "stop";
      let pending = false;
      try {
        text = await (ticketId ? followupSuperAgent({ ...args, ticketId, messageId: lease.runId }) : runSuperAgent(args));
      } catch (error) {
        if (!dispatched) throw error;
        text = error instanceof Error ? error.message : "远端状态未知，请核对原工单";
        pending = error instanceof SuperAgentUnconfirmedError || error instanceof SuperAgentWaitingError;
        if (error instanceof SuperAgentWaitingError) {
          // This chat turn ended, but its remote ticket stays open for the next explicit reply.
          ticketId = error.ticketId;
        } else {
          reason = error instanceof Error && error.name === "AbortError" ? "cancelled" : "error";
        }
      }
      await store.save({ ...ref, ticketId, pending });
      appendMessage(sessionId, {
        id: randomUUID(), role: "assistant", content: text, createdAt: Date.now(),
        meta: { framework: "deepseek-superagent", remoteRunId: runId, ticketId, remotePending: pending,
          run: { reason, startedAt, endedAt: Date.now(), status: reason === "error" ? "error" : "idle" } },
      });
      if (reason === "error") options.send?.({ type: "error", sessionId, message: text });
      else options.send?.({ type: "delta", sessionId, text });
      options.send?.({ type: "done", sessionId, reason });
      return reason === "error" ? { ok: false, error: text } : { ok: true };
    };
    const finished = execute().catch((error) => {
      if (!dispatched && controller.signal.aborted) return notSent("已取消，未发送远端任务");
      throw error;
    }).finally(() => active.delete(sessionId));
    active.set(sessionId, { controller, finished });
    return await finished;
  } catch (error) {
    if (dispatched || error instanceof AgentPreparationError) throw error;
    return notSent(error instanceof Error ? error.message : "远端预检失败，未发送");
  }
}
