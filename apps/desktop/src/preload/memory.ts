import { ipcRenderer } from "electron";

import type {
  ConversationMemoryList,
  ConversationMemorySettings,
  ConversationMemoryState,
  EpisodeConsolidationApplyResult,
  EpisodeConsolidationResult,
  MemoryCategory,
  MemoryConsolidationResult,
  MemoryEpisode,
  MemoryNote,
  MemoryScope,
  MemoryIngestMessage,
  MemoryIngestResult,
  MemoryView,
  PersonaConsolidationApplyResult,
  PersonaConsolidationResult,
} from "@vela/shared";

export const memoryApi = {
  memory: {
    /** 设备域只含分类索引（数量 + 摘要），正文走 notes() 按需读取 */
    get(): Promise<MemoryView> {
      return ipcRenderer.invoke("memory:get");
    },
    /** 按分类读取备注正文（category 缺省 = 该域全部） */
    notes(scope: MemoryScope, category?: MemoryCategory): Promise<MemoryNote[]> {
      return ipcRenderer.invoke("memory:notes", scope, category);
    },
    /** 把用户习惯 / 设备备注逐条并入「关于我」事实列表（幂等，只搬运一次） */
    mergeNotesIntoFacts(): Promise<ConversationMemoryList> {
      return ipcRenderer.invoke("memory:notes:merge-facts");
    },
    addNote(scope: MemoryScope, text: string, category?: MemoryCategory): Promise<MemoryView> {
      return ipcRenderer.invoke("memory:add-note", scope, text, category);
    },
    removeNote(scope: MemoryScope, id: string): Promise<MemoryView> {
      return ipcRenderer.invoke("memory:remove-note", scope, id);
    },
    collect(): Promise<MemoryView> {
      return ipcRenderer.invoke("memory:collect");
    },
    /** 整固预览：调模型算 diff，不落盘；失败返回 {ok:false, error} */
    consolidatePreview(scope: MemoryScope, providerId: string, modelId: string): Promise<MemoryConsolidationResult> {
      return ipcRenderer.invoke("memory:consolidate-preview", scope, providerId, modelId);
    },
    /** 应用整固：把预览确认过的 notes 原子写回 */
    applyConsolidation(
      scope: MemoryScope,
      notes: Array<{ id: string; text: string; createdAt: number }>,
    ): Promise<MemoryView> {
      return ipcRenderer.invoke("memory:apply", scope, notes);
    },

    /** 对话记忆（对照 nomi）：摘要 / 事实 / 档案 / 设置，与设备备注各自独立 */
    conversations: {
      state(): Promise<ConversationMemoryState> {
        return ipcRenderer.invoke("memory:conv-state");
      },
      list(query?: string): Promise<ConversationMemoryList> {
        return ipcRenderer.invoke("memory:conv-list", query);
      },
      /** 用一段会话生成摘要与事实；force = 忽略「太短 / 没新内容」的跳过条件 */
      ingest(
        sessionId: string,
        messages: MemoryIngestMessage[],
        options?: { force?: boolean },
      ): Promise<MemoryIngestResult> {
        return ipcRenderer.invoke("memory:conv-ingest", sessionId, messages, options);
      },
      updateEpisode(
        id: string,
        patch: { title?: string; summary?: string; pinned?: boolean },
      ): Promise<ConversationMemoryList> {
        return ipcRenderer.invoke("memory:conv-update-episode", id, patch);
      },
      upsertFact(input: {
        id?: string;
        text: string;
        kind: string;
        pinned?: boolean;
      }): Promise<ConversationMemoryList> {
        return ipcRenderer.invoke("memory:conv-upsert-fact", input);
      },
      remove(kind: "episode" | "fact", id: string): Promise<ConversationMemoryList> {
        return ipcRenderer.invoke("memory:conv-remove", kind, id);
      },
      persona(): Promise<string> {
        return ipcRenderer.invoke("memory:conv-persona");
      },
      setPersona(text: string): Promise<{ ok: boolean }> {
        return ipcRenderer.invoke("memory:conv-set-persona", text);
      },
      setSettings(patch: Partial<ConversationMemorySettings>): Promise<ConversationMemoryState> {
        return ipcRenderer.invoke("memory:conv-set-settings", patch);
      },
      /** 导出全部对话记忆（json / md），返回落盘路径 */
      exportAll(format: "json" | "md"): Promise<{ ok: boolean; path?: string; error?: string }> {
        return ipcRenderer.invoke("memory:conv-export", format);
      },
      /** 清空对话摘要与事实（保 persona 与设备备注） */
      clear(): Promise<ConversationMemoryList> {
        return ipcRenderer.invoke("memory:conv-clear");
      },
      /** 对话摘要整固预览：只算 diff 不落盘；失败返回 {ok:false, error} */
      consolidateEpisodesPreview(
        providerId: string,
        modelId: string,
      ): Promise<EpisodeConsolidationResult> {
        return ipcRenderer.invoke("memory:episodes:consolidate-preview", providerId, modelId);
      },
      /** 应用对话摘要整固：按 id 只写 title/summary，其它字段以磁盘为准 */
      applyEpisodesConsolidation(after: MemoryEpisode[]): Promise<EpisodeConsolidationApplyResult> {
        return ipcRenderer.invoke("memory:episodes:consolidate-apply", after);
      },
      /** 用户档案整固预览：纯文本整理，不落盘 */
      consolidatePersonaPreview(
        providerId: string,
        modelId: string,
      ): Promise<PersonaConsolidationResult> {
        return ipcRenderer.invoke("memory:persona:consolidate-preview", providerId, modelId);
      },
      /** 应用用户档案整固：expected 为预览时原文，磁盘已变更时拒绝覆盖 */
      applyPersonaConsolidation(
        text: string,
        expected?: string,
      ): Promise<PersonaConsolidationApplyResult> {
        return ipcRenderer.invoke("memory:persona:consolidate-apply", text, expected);
      },
      /** 数据变化广播（自动摘要完成、设置变更后刷新） */
      onChanged(handler: () => void): () => void {
        const listener = () => handler();
        ipcRenderer.on("memory:conv-changed", listener);
        return () => {
          ipcRenderer.removeListener("memory:conv-changed", listener);
        };
      },
    },
  },
};
