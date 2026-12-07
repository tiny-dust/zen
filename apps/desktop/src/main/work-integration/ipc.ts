import { ipcMain } from "electron";

import type {
  WorkCollectEvent,
  WorkCollectRun,
  WorkDocSource,
  WorkIntegrationMemoryEntry,
  WorkIntegrationMemoryInput,
  WorkIntegrationSettings,
  WorkIntegrationStatus,
  WorkItem,
  WorkItemDeleteResult,
  WorkItemFilter,
  WorkItemKind,
  WorkItemStatus,
  WorkMemorySaveResult,
} from "@zen/shared";
import {
  MAX_WORK_DOC_SOURCES,
  normalizeWorkLinkUrl,
  normalizeWorkProjectUrl,
  WORK_DOC_SOURCE_MIN_INTERVAL_MINUTES,
} from "@zen/shared";

import { readLarkAuthSnapshot } from "../lark/auth";
import { advanceItem } from "./advance";
import { collectNow, isCollecting, scanDocSources } from "./collector";
import { dayPolicyNoteOf, isLegalDay } from "./legal-days";
import { listMemory, removeMemory, saveMemory } from "./memory";
import { readWorkIntegrationSettings, writeWorkIntegrationSettings } from "./settings";
import { isDocSourceDue } from "./sources";
import { countItems, deleteItem, listItems, listRuns, setItemKind, updateItem } from "./store";

type Broadcast = (channel: string, payload: unknown) => void;

let broadcastFn: Broadcast | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let lastTickAt = 0;

function emitChanged(): void {
  void buildStatus().then((status) => broadcastFn?.("wi:changed", status));
  broadcastFn?.("wi:items-changed", { at: Date.now() });
}

/** 手机端改完本地收集项/记忆后同样广播一次，桌面界面按既有链路刷新 */
export function notifyWorkIntegrationChanged(): void {
  emitChanged();
}

async function currentOwner(): Promise<string | null> {
  const auth = await readLarkAuthSnapshot();
  return auth.available ? auth.userOpenId : null;
}

async function buildStatus(): Promise<WorkIntegrationStatus> {
  const auth = await readLarkAuthSnapshot();
  const settings = readWorkIntegrationSettings();
  const owner = auth.available ? auth.userOpenId : null;
  return {
    auth,
    settings,
    lastRun: owner ? (listRuns(owner, 1)[0] ?? null) : null,
    counts: owner ? countItems(owner) : { today: 0, week: 0, pendingConfirm: 0, todo: 0 },
    running: isCollecting(),
    // 日期策略的受限说明：年度数据未覆盖时告诉用户为什么自动收集没跑
    dayPolicyNote: dayPolicyNoteOf(Date.now(), settings.accessDayPolicy),
  };
}

const TICK_MS = 30_000;

function startTicker(): void {
  if (timer) {
    return;
  }
  timer = setInterval(() => {
    const settings = readWorkIntegrationSettings();
    if (!settings.enabled) {
      return;
    }
    const now = Date.now();
    // 日期门禁放在间隔判断之前：日期不匹配时连「上次收集时间」都不推进，
    // 等进入匹配的日期就能按既有间隔正常收集。手动「立即收集」不走这里。
    if (!isLegalDay(now, settings.accessDayPolicy)) {
      return;
    }
    const batchDue = now - lastTickAt >= settings.intervalMinutes * 60_000;
    // 文档来源各按自己的 intervalMinutes 到期；不必等整批间隔
    const docsDue = settings.docSources.some((source) => isDocSourceDue(source, now));
    if (!batchDue && !docsDue) {
      return;
    }
    if (batchDue) {
      lastTickAt = now;
      void collectNow({
        trigger: "auto",
        onEvent: (event: WorkCollectEvent) => broadcastFn?.("wi:run-event", event),
      }).then(() => emitChanged());
      return;
    }
    void scanDocSources({
      trigger: "auto",
      onEvent: (event: WorkCollectEvent) => broadcastFn?.("wi:run-event", event),
    }).then((result) => {
      if (result.scanned) {
        emitChanged();
      }
    });
  }, TICK_MS);
  timer.unref?.();
}

export function shutdownWorkIntegration(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** 同一个 handler 同时挂在新旧通道名上：UI 用哪个名字都能调通 */
function handleWithAliases(
  channel: string,
  listener: (event: Electron.IpcMainInvokeEvent, ...args: never[]) => unknown,
  aliases: string[] = [],
): void {
  ipcMain.handle(channel, listener as never);
  for (const alias of aliases) {
    ipcMain.handle(alias, listener as never);
  }
}

/** 文档来源保存结果：非法输入整体拒绝，并回可识别原因（不静默丢弃刚填的那条） */
type DocSourcesSaveResult = {
  ok: boolean;
  error?: "invalid_input" | "invalid_url" | "interval_too_small" | "limit";
  settings: WorkIntegrationSettings;
};

/** 项目地址保存结果：单条，同样严格校验 */
type ProjectUrlSaveResult = {
  ok: boolean;
  error?: "invalid_input" | "invalid_url";
  settings: WorkIntegrationSettings;
};

export function registerWorkIntegrationIpc(broadcast: Broadcast): void {
  broadcastFn = broadcast;
  startTicker();

  ipcMain.handle("wi:status", async (): Promise<WorkIntegrationStatus> => buildStatus());

  ipcMain.handle(
    "wi:settings:set",
    async (_event, patch: Partial<WorkIntegrationSettings>): Promise<WorkIntegrationSettings> => {
      const next = writeWorkIntegrationSettings(patch ?? {});
      emitChanged();
      return next;
    },
  );

  /**
   * 文档来源（多条）的严格保存：非法 URL / 间隔过小 / 超上限直接拒绝并回原因。
   * `wi:sources:set` 作为旧通道名保留（旧界面仍按 { sources } 传）。
   */
  const saveDocSources = async (
    _event: unknown,
    input: { docSources?: unknown; sources?: unknown },
  ): Promise<DocSourcesSaveResult> => {
    const settings = readWorkIntegrationSettings();
    const raw = Array.isArray(input?.docSources)
      ? (input.docSources as unknown[])
      : Array.isArray(input?.sources)
        ? (input.sources as unknown[])
        : null;
    if (!raw) {
      return { ok: false, error: "invalid_input", settings };
    }
    if (raw.length > MAX_WORK_DOC_SOURCES) {
      return { ok: false, error: "limit", settings };
    }
    for (const entry of raw) {
      const record =
        entry && typeof entry === "object" && !Array.isArray(entry)
          ? (entry as Record<string, unknown>)
          : null;
      if (!record || !normalizeWorkLinkUrl(record["url"])) {
        return { ok: false, error: "invalid_url", settings };
      }
      const interval = record["intervalMinutes"];
      if (
        typeof interval === "number" &&
        Number.isFinite(interval) &&
        interval < WORK_DOC_SOURCE_MIN_INTERVAL_MINUTES
      ) {
        return { ok: false, error: "interval_too_small", settings };
      }
    }
    const next = writeWorkIntegrationSettings({ docSources: raw as WorkDocSource[] });
    emitChanged();
    return { ok: true, settings: next };
  };
  handleWithAliases("wi:doc-sources:set", saveDocSources as never, ["wi:sources:set"]);

  /**
   * 飞书项目地址（唯一）：空串 / null 表示清除。
   * 不校验域名（私有化部署也要能填），读取能力在收集时按实际接口判定。
   */
  ipcMain.handle(
    "wi:project-url:set",
    async (_event, input: { projectUrl?: unknown }): Promise<ProjectUrlSaveResult> => {
      const settings = readWorkIntegrationSettings();
      const raw = input?.projectUrl ?? null;
      if (raw !== null && typeof raw !== "string") {
        return { ok: false, error: "invalid_input", settings };
      }
      if (raw === null || raw.trim() === "") {
        const next = writeWorkIntegrationSettings({ projectUrl: null });
        emitChanged();
        return { ok: true, settings: next };
      }
      const url = normalizeWorkProjectUrl(raw);
      if (!url) {
        return { ok: false, error: "invalid_url", settings };
      }
      const next = writeWorkIntegrationSettings({ projectUrl: url });
      emitChanged();
      return { ok: true, settings: next };
    },
  );

  ipcMain.handle("wi:run-now", async (): Promise<{ ok: boolean; error?: string }> => {
    const result = await collectNow({
      trigger: "manual",
      onEvent: (event: WorkCollectEvent) => broadcastFn?.("wi:run-event", event),
    });
    emitChanged();
    return { ok: result.ok, error: result.error };
  });

  ipcMain.handle("wi:runs:list", async (_event, limit?: number): Promise<WorkCollectRun[]> => {
    const owner = await currentOwner();
    return owner ? listRuns(owner, Math.min(200, Math.max(1, limit ?? 50))) : [];
  });

  const listItemsHandler = async (_event: unknown, filter?: WorkItemFilter): Promise<WorkItem[]> => {
    const owner = await currentOwner();
    return owner ? listItems({ ownerOpenId: owner, ...(filter ?? {}) }) : [];
  };
  handleWithAliases("wi:items:list", listItemsHandler as never, ["wi:list"]);

  ipcMain.handle(
    "wi:items:set-status",
    async (_event, input: { itemId: string; status: WorkItemStatus }): Promise<WorkItem | null> => {
      const owner = await currentOwner();
      if (!owner) {
        return null;
      }
      // 人工「确认完成」与认领无关：负责人字段不变，只改本地状态
      const item = updateItem(owner, input.itemId, { status: input.status });
      emitChanged();
      return item;
    },
  );

  const setKindHandler = async (
    _event: unknown,
    input: { itemId: string; kind: WorkItemKind },
  ): Promise<WorkItem | null> => {
    const owner = await currentOwner();
    if (!owner) {
      return null;
    }
    const item = setItemKind(owner, input.itemId, input.kind);
    emitChanged();
    return item;
  };
  handleWithAliases("wi:set-kind", setKindHandler as never, ["wi:items:set-kind"]);

  const deleteHandler = async (
    _event: unknown,
    input: { itemId: string },
  ): Promise<WorkItemDeleteResult> => {
    const owner = await currentOwner();
    if (!owner) {
      return { ok: false };
    }
    const ok = deleteItem(owner, input.itemId);
    if (ok) {
      emitChanged();
    }
    return { ok };
  };
  handleWithAliases("wi:delete", deleteHandler as never, ["wi:items:delete"]);

  ipcMain.handle(
    "wi:items:assign-workspace",
    async (_event, input: { itemId: string; workspacePath: string }): Promise<WorkItem | null> => {
      const owner = await currentOwner();
      if (!owner) {
        return null;
      }
      const item = updateItem(owner, input.itemId, {
        workspacePath: input.workspacePath,
        blockedReason: null,
      });
      emitChanged();
      return item;
    },
  );

  ipcMain.handle(
    "wi:items:advance",
    async (
      _event,
      input: { itemId: string },
    ): Promise<{
      ok: boolean;
      sessionId?: string;
      reason?: string;
      /** 推进时带入的材料概况（文档篇数与缺口），供界面解释「缺文档/无权限」 */
      materials?: unknown;
    }> => {
      const owner = await currentOwner();
      if (!owner) {
        return { ok: false, reason: "lark_not_logged_in" };
      }
      const result = await advanceItem({
        ownerOpenId: owner,
        itemId: input.itemId,
        // 本机界面上的「推进」按钮：用户对该条任务的明确操作，不受「负责人/意图不明」限制
        trigger: "manual",
        send: (event) => broadcastFn?.("agent:event", event),
      });
      emitChanged();
      return result;
    },
  );

  /* ---------------- 飞书集成记忆（按账号隔离，只在本机） ---------------- */

  ipcMain.handle("wi:memory-list", async (): Promise<WorkIntegrationMemoryEntry[]> => {
    const owner = await currentOwner();
    return owner ? listMemory(owner) : [];
  });

  ipcMain.handle(
    "wi:memory-save",
    async (_event, input: WorkIntegrationMemoryInput): Promise<WorkMemorySaveResult> => {
      const owner = await currentOwner();
      if (!owner) {
        return { ok: false, error: "invalid_input" };
      }
      const result = saveMemory(owner, input ?? ({} as WorkIntegrationMemoryInput));
      if (result.ok) {
        emitChanged();
      }
      return result;
    },
  );

  ipcMain.handle(
    "wi:memory-remove",
    async (_event, input: { id: string }): Promise<{ ok: boolean }> => {
      const owner = await currentOwner();
      if (!owner) {
        return { ok: false };
      }
      const ok = removeMemory(owner, input?.id ?? "");
      if (ok) {
        emitChanged();
      }
      return { ok };
    },
  );
}
