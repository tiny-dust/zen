import { existsSync, statSync } from "node:fs";

import type { AgentSession } from "@zen/agent-core";
import type { WorkItem } from "@zen/shared";

import { runAgentRequest } from "../agent-runner";
import { createSession, createWorkspace, listWorkspaceGroups, renameSession, setSessionMode } from "../workspace-db";
import { readWorkIntegrationSettings } from "./settings";
import { getItem, updateItem } from "./store";

export interface AdvanceResult {
  ok: boolean;
  sessionId?: string;
  /** 无法推进的原因码，给 UI 显示具体原因而不是一句「失败」 */
  reason?: "not_authorized" | "dir_missing" | "owner_unknown" | "no_item" | "already_running";
  error?: string;
}

/**
 * 在已授权目录里推进一条任务项。
 *
 * 只有「已配置目录 + 目录存在 + 任务归属明确」才建会话；
 * 其余情况写入 blocked_reason 并停下等用户选择，绝不猜目录。
 */
export async function advanceItem(options: {
  ownerOpenId: string;
  itemId: string;
  sessions?: Map<string, AgentSession>;
  send?: (event: unknown) => void;
  allowCreate?: boolean;
}): Promise<AdvanceResult> {
  const item = getItem(options.ownerOpenId, options.itemId);
  if (!item) {
    return { ok: false, reason: "no_item" };
  }
  if (item.status === "done") {
    return { ok: false, reason: "already_running" };
  }
  if (item.status === "pending_confirm") {
    updateItem(options.ownerOpenId, item.id, { blockedReason: "owner_unknown" });
    return { ok: false, reason: "owner_unknown" };
  }
  // 已有执行会话：复用，不新建第二个
  if (item.sessionId) {
    return { ok: true, sessionId: item.sessionId };
  }

  const settings = readWorkIntegrationSettings();
  const workspacePath = item.workspacePath ?? settings.workspacePath;
  if (!workspacePath) {
    updateItem(options.ownerOpenId, item.id, { blockedReason: "not_authorized" });
    return { ok: false, reason: "not_authorized" };
  }
  if (!existsSync(workspacePath) || !statSync(workspacePath).isDirectory()) {
    updateItem(options.ownerOpenId, item.id, { blockedReason: "dir_missing" });
    return { ok: false, reason: "dir_missing" };
  }
  if (options.allowCreate === false) {
    return { ok: false, reason: "not_authorized" };
  }

  const existing = listWorkspaceGroups().find(
    (group) => group.kind === "workspace" && group.path === workspacePath,
  );
  const workspaceId = (existing ?? createWorkspace(workspacePath)).id;
  const session = createSession(workspaceId);
  renameSession(session.id, item.title.slice(0, 40));
  // 自动推进必须走只读计划模式：标题/目标来自飞书外部文本，若按默认 interactive 跑，
  // smart 权限会放行工作区写入、full 更是全放行，而自动链路没有 send（审批卡到不了 UI），
  // 外部消息就能让 agent 在授权目录里静默改文件。plan 模式在工具层禁用写入，
  // 真正的执行要等用户在界面上批准（复用既有 approvePlan）。
  setSessionMode(session.id, "plan");
  updateItem(options.ownerOpenId, item.id, {
    status: "advancing",
    sessionId: session.id,
    workspacePath,
    blockedReason: null,
  });

  void runAgentRequest(
    {
      sessionId: session.id,
      workspaceId,
      workspaceRoot: workspacePath,
      userMessage: buildAdvanceMessage(item),
      history: [],
    },
    {
      sessions: options.sessions ?? new Map(),
      ...(options.send ? { send: options.send as never } : {}),
    },
  ).catch((error: unknown) => {
    updateItem(options.ownerOpenId, item.id, {
      status: "failed",
      blockedReason: error instanceof Error ? error.message.slice(0, 120) : "run_failed",
    });
  });

  return { ok: true, sessionId: session.id };
}

/**
 * 交给执行会话的指令只由结构化字段拼装，**不拼接飞书原文**：
 * 这样消息正文里的命令/路径不会变成会话指令。
 */
export function buildAdvanceMessage(item: WorkItem): string {
  const lines = [`任务：${item.title}`];
  if (item.goal && item.goal !== item.title) {
    lines.push(`目标：${item.goal}`);
  }
  if (item.dueAt) {
    lines.push(`截止：${new Date(item.dueAt).toISOString().slice(0, 10)}`);
  }
  if (item.projectHint) {
    lines.push(`关联项目：${item.projectHint}`);
  }
  lines.push(
    "要求：当前会话以只读计划模式运行，本轮只输出计划（目标、分步步骤、涉及的文件与命令、风险），不要写入任何文件、不要执行改动。",
    "执行需等待用户在界面上批准后再进行；批准前不得提交、不得发起外部写操作。",
  );
  return lines.join("\n");
}
