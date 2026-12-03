import { ipcRenderer } from "electron";

import type { CreateDiscussionInput, Discussion, DiscussionSummary } from "@zen/shared";
import { DISCUSSION_UPDATED_CHANNEL } from "@zen/shared";

export const discussionsApi = {
  discussions: {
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
