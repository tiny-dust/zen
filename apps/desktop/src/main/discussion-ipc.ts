import { ipcMain } from "electron";

import type { CreateDiscussionInput } from "@vela/shared";
import { DISCUSSION_UPDATED_CHANNEL, SESSION_TEAM_UPDATED_CHANNEL } from "@vela/shared";

import { discussions } from "./discussion-service";
import { loadSessionTeams, setSessionTeamEmitter } from "./session-team-store";

/**
 * 群聊讨论 IPC：发起 / 列出 / 读取 / 取消 / 提前结束 / 重试总结。
 * 状态变更走 discussion_updated 事件推精简摘要（只含状态与计数，不含发言正文），
 * 渲染层面板按需用 discussions:get 拉整场讨论。
 */
export function registerDiscussionIpc(
  broadcast: (channel: string, payload: unknown) => void,
): void {
  setSessionTeamEmitter((team) => broadcast(SESSION_TEAM_UPDATED_CHANNEL, team));
  ipcMain.handle("discussions:list-teams", (_event, sessionId: unknown) =>
    loadSessionTeams(typeof sessionId === "string" ? sessionId : ""),
  );
  discussions.setEmitter((summary) => broadcast(DISCUSSION_UPDATED_CHANNEL, summary));
  ipcMain.handle("discussions:create", (_event, input: unknown) =>
    discussions.createDiscussion(input as CreateDiscussionInput),
  );
  ipcMain.handle("discussions:list", (_event, sessionId: unknown) =>
    discussions.listDiscussions(typeof sessionId === "string" ? sessionId : ""),
  );
  ipcMain.handle("discussions:get", (_event, id: unknown) =>
    discussions.getDiscussion(typeof id === "string" ? id : ""),
  );
  ipcMain.handle("discussions:cancel", (_event, id: unknown) =>
    discussions.cancelDiscussion(typeof id === "string" ? id : ""),
  );
  ipcMain.handle("discussions:finish", (_event, id: unknown) =>
    discussions.finishDiscussion(typeof id === "string" ? id : ""),
  );
  ipcMain.handle("discussions:retry-summary", (_event, id: unknown) =>
    discussions.retrySummary(typeof id === "string" ? id : ""),
  );
}
