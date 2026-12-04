import { existsSync, statSync } from "node:fs";

import type { AgentSession } from "@zen/agent-core";
import type { WorkItem } from "@zen/shared";

import { runAgentRequest } from "../agent-runner";
import { createSession, createWorkspace, listWorkspaceGroups, renameSession } from "../workspace-db";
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
  lines.push("要求：先说明你打算怎么做，涉及写入、提交、外部调用前先征求确认。");
  return lines.join("\n");
}
