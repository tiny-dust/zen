import { ipcRenderer } from "electron";

import type { CreateDiscussionInput, Discussion, DiscussionSummary, SessionTeam } from "@vela/shared";
import { DISCUSSION_UPDATED_CHANNEL, SESSION_TEAM_UPDATED_CHANNEL } from "@vela/shared";

export const discussionsApi = {
  discussions: {
    listTeams(sessionId: string): Promise<SessionTeam[]> {
      return ipcRenderer.invoke("discussions:list-teams", sessionId);
    },
    onTeamUpdated(handler: (team: SessionTeam) => void): () => void {
      const listener = (_event: unknown, team: SessionTeam) => handler(team);
      ipcRenderer.on(SESSION_TEAM_UPDATED_CHANNEL, listener);
      return () => ipcRenderer.removeListener(SESSION_TEAM_UPDATED_CHANNEL, listener);
    },
    create(input: CreateDiscussionInput): Promise<Discussion> {
      return ipcRenderer.invoke("discussions:create", input);
    },
    /** 会话内的讨论摘要（新→旧）：不含发言正文 */
    list(sessionId: string): Promise<DiscussionSummary[]> {
      return ipcRenderer.invoke("discussions:list", sessionId);
    },
    get(id: string): Promise<Discussion | null> {
      return ipcRenderer.invoke("discussions:get", id);
    },
    cancel(id: string): Promise<Discussion> {
      return ipcRenderer.invoke("discussions:cancel", id);
    },
    /** 提前结束并总结（用已完成发言出结论） */
    finish(id: string): Promise<Discussion> {
      return ipcRenderer.invoke("discussions:finish", id);
    },
    retrySummary(id: string): Promise<Discussion> {
      return ipcRenderer.invoke("discussions:retry-summary", id);
    },
    /** 订阅状态摘要变化；返回取消订阅 */
    onUpdated(handler: (summary: DiscussionSummary) => void): () => void {
      const listener = (_event: unknown, summary: DiscussionSummary) => handler(summary);
      ipcRenderer.on(DISCUSSION_UPDATED_CHANNEL, listener);
      return () => {
        ipcRenderer.removeListener(DISCUSSION_UPDATED_CHANNEL, listener);
      };
    },
  },
};
