import { mergeNotesIntoFacts } from "./memory-merge";
import { BrowserWindow, ipcMain } from "electron";

import { MEMORY_CATEGORIES } from "@vela/shared";
import type {
  ConversationMemoryList,
  ConversationMemoryState,
  EpisodeConsolidationApplyResult,
  EpisodeConsolidationResult,
  MemoryCategory,
  MemoryConsolidationResult,
  MemoryIngestResult,
  MemoryNote,
  MemoryScope,
  MemoryView,
  PersonaConsolidationApplyResult,
  PersonaConsolidationResult,
} from "@vela/shared";

import {
  appendMemoryNote,
  applyMemoryConsolidation,
  collectDeviceMemory,
  consolidateMemory,
  readMemoryNotes,
  readMemoryView,
  removeMemoryNote,
  toMemoryView,
} from "./memory";
import {
  applyEpisodeConsolidation,
  applyPersonaConsolidation,
  clearConversationMemory,
  consolidateEpisodes,
  consolidatePersona,
  exportConversationMemory,
  ingestConversationMemory,
  listConversationMemory,
  readConversationMemoryState,
  readConversationPersona,
  removeConversationMemoryItem,
  setConversationMemoryNotifier,
  setConversationMemorySettings,
  setConversationPersona,
  updateConversationEpisode,
  upsertConversationFact,
} from "./memory-conversations";

/**
 * 记忆域 IPC：~/.zen/memory 的读取、备注增删、设备快照重采与记忆整固。
 * 设备/用户两域共用 scope 参数区分；整固先预览 diff，用户确认后才原子写回。
 * 对话记忆（摘要/事实/档案/设置）各自独立文件，写操作成功后广播 memory:conv-changed。
 */

function asScope(value: unknown): MemoryScope | null {
  return value === "device" || value === "user" ? value : null;
}

/** 分类参数：缺省 / 非法值都视为「全部」，不做错误处理 */
function asCategory(value: unknown): MemoryCategory | undefined {
  return typeof value === "string" && (MEMORY_CATEGORIES as readonly string[]).includes(value)
    ? (value as MemoryCategory)
    : undefined;
}

/** IPC 边界清洗：只接受纯值数组，字段缺省/超长/超量由 normalizeNotes 兜底 */
function asNotes(value: unknown): MemoryNote[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  return value.map((note) => ({
    id: typeof (note as MemoryNote)?.id === "string" ? (note as MemoryNote).id : "",
    text: typeof (note as MemoryNote)?.text === "string" ? (note as MemoryNote).text : "",
    createdAt: Number((note as MemoryNote)?.createdAt) || 0,
  }));
}

/** 对话记忆入参清洗：只接受 user/assistant 正文（长度与合法性由主进程再校验） */
function asIngestMessages(value: unknown): Array<{ role: "user" | "assistant"; content: string }> | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const out: Array<{ role: "user" | "assistant"; content: string }> = [];
  for (const item of value) {
    const message = item as { role?: unknown; content?: unknown } | null;
    if (message?.role !== "user" && message?.role !== "assistant") {
      continue;
    }
    if (typeof message.content !== "string") {
      continue;
    }
    out.push({ role: message.role, content: message.content });
  }
  return out;
}

export function registerMemoryIpc(): void {
  // 记忆视图：设备备注只给分类索引，正文走 memory:notes 按需读取
  // 把「用户习惯 / 设备备注」逐条并入「关于我」的事实列表（幂等）
  ipcMain.handle("memory:notes:merge-facts", async () => mergeNotesIntoFacts());

  ipcMain.handle("memory:get", async (): Promise<MemoryView> => {
    return readMemoryView();
  });

  // 按分类读取备注正文（设置页展开某类 / Agent readMemory 工具共用）
  ipcMain.handle(
    "memory:notes",
    async (_event, scope: unknown, category: unknown): Promise<MemoryNote[]> => {
      const validScope = asScope(scope);
      if (!validScope) {
        return [];
      }
      return readMemoryNotes(validScope, asCategory(category));
    },
  );

  ipcMain.handle(
    "memory:add-note",
    async (
      _event,
      scope: unknown,
      text: unknown,
      category: unknown,
    ): Promise<MemoryView> => {
      const validScope = asScope(scope);
      if (!validScope || typeof text !== "string" || !text.trim()) {
        return readMemoryView();
      }
      return toMemoryView(await appendMemoryNote(validScope, text, asCategory(category)));
    },
  );

  ipcMain.handle(
    "memory:remove-note",
    async (_event, scope: unknown, id: unknown): Promise<MemoryView> => {
      const validScope = asScope(scope);
      if (!validScope || typeof id !== "string") {
        return readMemoryView();
      }
      return toMemoryView(await removeMemoryNote(validScope, id));
    },
  );

  ipcMain.handle("memory:collect", async (): Promise<MemoryView> => {
    await collectDeviceMemory();
    return readMemoryView();
  });

  // 整固预览：调模型算 diff，不落盘；失败也返回 {ok:false}（不 reject，便于 UI 内联提示）
  ipcMain.handle(
    "memory:consolidate-preview",
    async (_event, scope: unknown, providerId: unknown, modelId: unknown): Promise<MemoryConsolidationResult> => {
      const validScope = asScope(scope);
      if (!validScope) {
        return {
          ok: false,
          error: "invalid scope",
          scope: "user",
          before: [],
          after: [],
          changedCount: 0,
        };
      }
      if (typeof providerId !== "string" || !providerId.trim() || typeof modelId !== "string" || !modelId.trim()) {
        return { ok: false, error: "invalid providerId or modelId", scope: validScope, before: [], after: [], changedCount: 0 };
      }
      return consolidateMemory(validScope, providerId, modelId);
    },
  );

  // 应用整固：把预览确认过的 notes 原子写回；scope/notes 不合法时不动原始数据
  ipcMain.handle(
    "memory:apply",
    async (_event, scope: unknown, notes: unknown): Promise<MemoryView> => {
      const validScope = asScope(scope);
      const validNotes = asNotes(notes);
      if (!validScope || !validNotes) {
        return readMemoryView();
      }
      return toMemoryView(await applyMemoryConsolidation(validScope, validNotes));
    },
  );

  // -------------------------------------------------------------------------
  // 对话记忆（摘要 / 事实 / 档案 / 设置）：与设备备注各自独立文件
  // 写操作成功后由 memory-conversations 统一广播 memory:conv-changed
  // -------------------------------------------------------------------------
  setConversationMemoryNotifier(broadcastConversationMemoryChanged);

  // 总体状态：设置 + 统计 + 最近一次自动摘要失败原因
  ipcMain.handle("memory:conv-state", async (): Promise<ConversationMemoryState> => {
    return readConversationMemoryState();
  });

  // 列表（可选按关键词过滤）；非法 query 视为不过滤
  ipcMain.handle(
    "memory:conv-list",
    async (_event, query: unknown): Promise<ConversationMemoryList> => {
      return listConversationMemory(query);
    },
  );

  // 手动/自动摘要：sessionId 与 messages 一律按 unknown 清洗，失败返回 {ok:false}（不 reject）
  ipcMain.handle(
    "memory:conv-ingest",
    async (
      _event,
      sessionId: unknown,
      messages: unknown,
      options: unknown,
    ): Promise<MemoryIngestResult> => {
      const validSessionId = typeof sessionId === "string" ? sessionId.trim() : "";
      const validMessages = asIngestMessages(messages);
      if (!validSessionId || !validMessages) {
        return { ok: false, error: "invalid sessionId or messages", factsAdded: 0 };
      }
      const force = (options as { force?: unknown } | null)?.force === true;
      return ingestConversationMemory(validSessionId, validMessages, { force });
    },
  );

  ipcMain.handle(
    "memory:conv-update-episode",
    async (_event, id: unknown, patch: unknown): Promise<ConversationMemoryList> => {
      const raw = (patch && typeof patch === "object" ? patch : {}) as Record<string, unknown>;
      // 字段白名单：title/summary/pinned，其余丢弃
      const clean: { title?: unknown; summary?: unknown; pinned?: unknown } = {};
      for (const key of ["title", "summary", "pinned"] as const) {
        if (Object.prototype.hasOwnProperty.call(raw, key)) {
          clean[key] = raw[key];
        }
      }
      return updateConversationEpisode(id, clean);
    },
  );

  ipcMain.handle(
    "memory:conv-upsert-fact",
    async (_event, input: unknown): Promise<ConversationMemoryList> => {
      return upsertConversationFact(input);
    },
  );

  ipcMain.handle(
    "memory:conv-remove",
    async (_event, kind: unknown, id: unknown): Promise<ConversationMemoryList> => {
      return removeConversationMemoryItem(kind, id);
    },
  );

  ipcMain.handle("memory:conv-persona", async (): Promise<string> => {
    return readConversationPersona();
  });

  ipcMain.handle("memory:conv-set-persona", async (_event, text: unknown): Promise<{ ok: boolean }> => {
    return setConversationPersona(text);
  });

  ipcMain.handle(
    "memory:conv-set-settings",
    async (_event, patch: unknown): Promise<ConversationMemoryState> => {
      return setConversationMemorySettings(patch);
    },
  );

  ipcMain.handle(
    "memory:conv-export",
    async (_event, format: unknown): Promise<{ ok: boolean; path?: string; error?: string }> => {
      return exportConversationMemory(format);
    },
  );

  ipcMain.handle("memory:conv-clear", async (): Promise<ConversationMemoryList> => {
    return clearConversationMemory();
  });

  // -------------------------------------------------------------------------
  // AI 整固（对话摘要 / 用户档案）：预览只算 diff 不落盘，确认后才写回。
  // 入参一律按 unknown 校验，非法值或模型失败都返回 {ok:false}（不 reject）。
  // -------------------------------------------------------------------------
  ipcMain.handle(
    "memory:episodes:consolidate-preview",
    async (_event, providerId: unknown, modelId: unknown): Promise<EpisodeConsolidationResult> => {
      return consolidateEpisodes(providerId, modelId);
    },
  );

  ipcMain.handle(
    "memory:episodes:consolidate-apply",
    async (_event, after: unknown): Promise<EpisodeConsolidationApplyResult> => {
      return applyEpisodeConsolidation(after);
    },
  );

  ipcMain.handle(
    "memory:persona:consolidate-preview",
    async (_event, providerId: unknown, modelId: unknown): Promise<PersonaConsolidationResult> => {
      return consolidatePersona(providerId, modelId);
    },
  );

  ipcMain.handle(
    "memory:persona:consolidate-apply",
    async (_event, text: unknown, expected: unknown): Promise<PersonaConsolidationApplyResult> => {
      return applyPersonaConsolidation(text, expected);
    },
  );
}

/** 广播对话记忆变更（自动摘要完成 / 手改 / 设置变更后刷新界面） */
function broadcastConversationMemoryChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send("memory:conv-changed");
    }
  }
}
