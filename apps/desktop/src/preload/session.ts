import { ipcRenderer } from "electron";

import type {
  ChatMessage,
  CliRuntimeId,
  SessionExportFormat,
  SessionExportOptions,
  SessionGoal,
  SessionGoalRuntime,
  SessionMode,
  SessionCliBinding,
  SessionCliBindingMap,
  SessionRecord,
  SessionWorktree,
} from "@vela/shared";

import { syncBrowserScope } from "./browser";

export const sessionApi = {
  session: {
    /** 会话实际根目录：绑定工作区时是工作树/工作区，公共区是会话缓存目录 */
    root(id: string): Promise<string | null> {
      return ipcRenderer.invoke("session:root", id);
    },
    worktree(id: string): Promise<SessionWorktree | null> {
      return ipcRenderer.invoke("session:worktree", id);
    },
    createWorktree(id: string): Promise<{ ok: boolean; worktree?: SessionWorktree; error?: string }> {
      return ipcRenderer.invoke("session:worktree:create", id);
    },
    removeWorktree(id: string): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("session:worktree:remove", id);
    },
    create(workspaceId: string | null, id?: string): Promise<SessionRecord> {
      // 新会话落在指定工作区：内嵌浏览器 scope 同步跟随（preload IPC 边界维护，见 browser.ts）
      return ipcRenderer.invoke("session:create", workspaceId, id).then((record) => {
        syncBrowserScope(workspaceId ?? record?.workspaceId);
        return record;
      });
    },
    setWorkspace(id: string, workspaceId: string | null): Promise<void> {
      return ipcRenderer
        .invoke("session:set-workspace", id, workspaceId)
        .then(() => syncBrowserScope(workspaceId));
    },
    /** 会话级模型覆盖；null 表示跟随全局默认模型 */
    setModel(id: string, providerId: string | null, modelId: string | null): Promise<void> {
      return ipcRenderer.invoke("session:set-model", id, providerId, modelId);
    },
    /** 按阶段覆盖模型；null 表示该阶段跟随会话模型。 */
    setPhaseModel(id: string, phase: "plan" | "act", providerId: string | null, modelId: string | null): Promise<void> {
      return ipcRenderer.invoke("session:set-phase-model", id, phase, providerId, modelId);
    },
    /** P/A 双模型开关（会话级）；关闭后只用会话模型，阶段模型配置保留 */
    setPairMode(id: string, enabled: boolean): Promise<void> {
      return ipcRenderer.invoke("session:set-pair-mode", id, enabled);
    },
    /** 会话底座：null = API 模型；'claude'/'codex' = 本机外部 CLI */
    setRuntimeCli(id: string, runtimeCli: string | null): Promise<void> {
      return ipcRenderer.invoke("session:set-runtime-cli", id, runtimeCli);
    },
    /** 外部 CLI 续聊绑定（只读，按 CLI 取槽位）：null = 该底座还没绑定 */
    getCliBinding(id: string, runtime: CliRuntimeId): Promise<SessionCliBinding | null> {
      return ipcRenderer.invoke("session:get-cli-binding", id, runtime);
    },
    /** 该会话全部 CLI 槽位（key = 产生厂商会话的 CLI）；空对象 = 都没有绑定 */
    listCliBindings(id: string): Promise<SessionCliBindingMap> {
      return ipcRenderer.invoke("session:get-cli-binding", id);
    },
    /** 清除续聊绑定：传 runtime 只清该底座，不传清空全部；续聊失败后让用户显式重新开始 */
    clearCliBinding(id: string, runtime?: CliRuntimeId): Promise<void> {
      return ipcRenderer.invoke("session:clear-cli-binding", id, runtime);
    },
    /** 会话模式（interactive/plan/autopilot）；plan 批准后 main 自动切回 interactive */
    setMode(id: string, mode: SessionMode): Promise<void> {
      return ipcRenderer.invoke("session:set-mode", id, mode);
    },
    /** 会话目标（Goals 目标模式）；null 表示清除目标 */
    setGoal(id: string, goal: SessionGoal | null): Promise<void> {
      return ipcRenderer.invoke("session:set-goal", id, goal);
    },
    getGoalRuntime(id: string): Promise<SessionGoalRuntime | null> {
      return ipcRenderer.invoke("session:get-goal-runtime", id);
    },
    open(
      id: string,
    ): Promise<{ session: SessionRecord; messages: ChatMessage[] } | null> {
      // 会话切换：按目标会话的工作区切换内嵌浏览器 scope（null = 公共区 → "common"）
      return ipcRenderer.invoke("session:open", id).then((found) => {
        if (found?.session) {
          syncBrowserScope(found.session.workspaceId);
        }
        return found;
      });
    },
    /** 后台任务只读会话内容，不改变当前可见浏览器的工作区。 */
    snapshot(id: string): Promise<{ session: SessionRecord; messages: ChatMessage[] } | null> {
      return ipcRenderer.invoke("session:open", id);
    },
    notify(id: string, body: string): Promise<void> {
      return ipcRenderer.invoke("session:notify", id, body);
    },
    /** 全局会话搜索（侧栏）：标题 + 消息内容命中（标题命中优先），当前用户可见范围 */
    search(query: string, limit?: number): Promise<SessionRecord[]> {
      return ipcRenderer.invoke("session:search", query, limit);
    },
    /** 渲染层自建消息落库（上下文压缩摘要卡）；main 侧会校验并拒绝非法载荷 */
    appendMessage(
      sessionId: string,
      message: ChatMessage,
    ): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("session:append-message", sessionId, message);
    },
    /** 编辑插入/重试分叉：删除该时刻起的落库消息 */
    trimMessages(
      sessionId: string,
      fromCreatedAt: number,
    ): Promise<{ ok: boolean; error?: string }> {
      return ipcRenderer.invoke("session:trim-messages", sessionId, fromCreatedAt);
    },
    rename(id: string, title: string): Promise<void> {
      return ipcRenderer.invoke("session:rename", id, title);
    },
    /** 自动会话标题：main 侧用模型生成，失败返回 null（渲染层保留现有标题） */
    autoTitle(firstUserMessage: string, assistantReply?: string): Promise<string | null> {
      return ipcRenderer.invoke("session:auto-title", firstUserMessage, assistantReply);
    },
    setDraft(id: string, draft: string): Promise<void> {
      return ipcRenderer.invoke("session:set-draft", id, draft);
    },
    pin(id: string, pinned: boolean): Promise<void> {
      return ipcRenderer.invoke("session:pin", id, pinned);
    },
    archive(id: string, archived: boolean): Promise<void> {
      return ipcRenderer.invoke("session:archive", id, archived);
    },
    remove(id: string): Promise<void> {
      return ipcRenderer.invoke("session:delete", id);
    },
    /** 会话导出：按格式渲染并弹保存框；取消返回 { ok, canceled } */
    exportSession(
      id: string,
      format: SessionExportFormat,
      options?: SessionExportOptions,
    ): Promise<{ ok: boolean; canceled?: boolean; path?: string; error?: string }> {
      return ipcRenderer.invoke("session:export", id, format, options);
    },
    /** 从某条消息分叉：新建会话复制该消息及之前的对话，原会话不变 */
    fork(
      id: string,
      messageId: string,
    ): Promise<{ ok: boolean; sessionId?: string; messageCount?: number; error?: string }> {
      return ipcRenderer.invoke("session:fork", id, messageId);
    },
    /** CLI `zen-cli open <sessionId>`：主进程广播请求，渲染层切到目标会话 */
    onOpenRequest(handler: (sessionId: string) => void): () => void {
      const listener = (_event: Electron.IpcRendererEvent, sessionId: string) => {
        handler(sessionId);
      };
      ipcRenderer.on("session:open-request", listener);
      return () => {
        ipcRenderer.removeListener("session:open-request", listener);
      };
    },
  },
};
