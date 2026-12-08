import { ipcMain } from "electron";

import type {
  WorkCollectEvent,
  WorkCollectRun,
  WorkDocSource,
  WorkExtractModelCheckResult,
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
  WorkProjectListResult,
} from "@zen/shared";
import {
  MAX_WORK_DOC_SOURCES,
  normalizeWorkLinkUrl,
  normalizeWorkProjectKey,
  normalizeWorkProjectUrl,
  parseWorkSchedule,
  WORK_DOC_SOURCE_MIN_INTERVAL_MINUTES,
  WORK_MIN_INTERVAL_MINUTES,
} from "@zen/shared";

import { readLarkAuthSnapshot } from "../lark/auth";
import { advanceItem } from "./advance";
import { runAutoTick } from "./auto-tick";
import { isCatchingUp, runCatchupCollect } from "./catchup";
import { collectNow, isCollecting, scanDocSources } from "./collector";
import { checkExtractModel } from "./extract-model";
import { dayPolicyNoteOf } from "./legal-days";
import { listMemory, removeMemory, saveMemory } from "./memory";
import { listProjects } from "./project";
import { scheduleWindowOf } from "./schedule";
import { readWorkIntegrationSettings, writeWorkIntegrationSettings } from "./settings";
import {
  countItems,
  deleteItem,
  listItems,
  listRuns,
  readScanProgress,
  setItemKind,
  updateItem,
} from "./store";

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
  const now = Date.now();
  // 查询时段状态：界面据此显示「当前不在查询时段，下次 XX:XX」「正在补收」
  const windowState = scheduleWindowOf(now, settings.schedule);
  const coveredUntil = owner ? readScanProgress(owner) : null;
  return {
    auth,
    settings,
    lastRun: owner ? (listRuns(owner, 1)[0] ?? null) : null,
    counts: owner
      ? countItems(owner)
      : { today: 0, week: 0, pendingConfirm: 0, todo: 0, unhandled: 0 },
    running: isCollecting(),
    // 日期策略的受限说明：年度数据未覆盖时告诉用户为什么自动收集没跑
    dayPolicyNote: dayPolicyNoteOf(now, settings.accessDayPolicy),
    schedule: {
      inWindow: windowState.inWindow,
      nextWindowAt: windowState.nextWindowAt,
      note: windowState.note,
      catchingUp: isCatchingUp(coveredUntil, now),
    },
    coveredUntil,
  };
}

const TICK_MS = 30_000;

function startTicker(): void {
  if (timer) {
    return;
  }
  timer = setInterval(() => {
    const settings = readWorkIntegrationSettings();
    const now = Date.now();
    // 门禁顺序见 auto-tick.ts：开关 → 查询时段（时段外不发请求、不推进 lastTickAt）
    // → 是否到期 → 真的收集。手动「立即收集」不走这里，不受时段限制。
    const state = {
      get lastTickAt() {
        return lastTickAt;
      },
      set lastTickAt(value: number) {
        lastTickAt = value;
      },
    };
    void runAutoTick({
      now,
      settings,
      state,
      onEvent: (event: WorkCollectEvent) => broadcastFn?.("wi:run-event", event),
      deps: {
        readOwner: currentOwner,
        collectAuto: async ({ ownerOpenId, now: tickAt, lookbackMinutes, onEvent }) => {
          // 窗口 = [covered_until ?? now - lookback, now]，长窗口分段补收（见 catchup.ts）
          const result = await runCatchupCollect({
            ownerOpenId,
            now: tickAt,
            lookbackMinutes,
            ...(onEvent ? { onEvent } : {}),
          });
          if (result.windows.length || result.error) {
            if (result.error) {
              console.warn(`[work-integration] 自动收集未完整推进（下次继续）：${result.error}`);
            }
            emitChanged();
          }
          return result;
        },
        scanDocs: async ({ onEvent }) => {
          const result = await scanDocSources({
            trigger: "auto",
            ...(onEvent ? { onEvent } : {}),
          });
          if (result.scanned) {
            emitChanged();
          }
          return result;
        },
      },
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

/** 项目设置保存结果：单条，同样严格校验 */
type ProjectUrlSaveResult = {
  ok: boolean;
  error?: "invalid_input" | "invalid_url" | "invalid_project_key";
  settings: WorkIntegrationSettings;
};

/**
 * 查询时段保存结果：格式错 / 结束不晚于开始 / 每周每月没选日期 / 间隔过小
 * 都整体拒绝并回原因，不静默改用户刚填的值。
 */
type ScheduleSaveResult = {
  ok: boolean;
  error?:
    | "invalid_input"
    | "invalid_frequency"
    | "invalid_time"
    | "invalid_weekdays"
    | "invalid_month_days"
    | "interval_too_small";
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
   * 自动查询时段的严格保存：时间段格式错、结束不晚于开始、每周/每月没选日期、
   * 间隔小于 15 分钟都整体拒绝并回原因（不静默改用户填的值）。
   * 只写入合法值；`wi:settings:set` 里的 schedule 走同一条校验（非法值不落盘）。
   */
  const saveSchedule = async (
    _event: unknown,
    input: { schedule?: unknown; intervalMinutes?: unknown },
  ): Promise<ScheduleSaveResult> => {
    const settings = readWorkIntegrationSettings();
    const parsed = parseWorkSchedule(input?.schedule);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error, settings };
    }
    const rawInterval = input?.intervalMinutes;
    if (rawInterval !== undefined) {
      if (typeof rawInterval !== "number" || !Number.isFinite(rawInterval)) {
        return { ok: false, error: "invalid_input", settings };
      }
      if (Math.round(rawInterval) < WORK_MIN_INTERVAL_MINUTES) {
        return { ok: false, error: "interval_too_small", settings };
      }
    }
    const next = writeWorkIntegrationSettings({
      schedule: parsed.value,
      ...(typeof rawInterval === "number" ? { intervalMinutes: Math.round(rawInterval) } : {}),
    });
    emitChanged();
    return { ok: true, settings: next };
  };
  ipcMain.handle("wi:schedule:set", saveSchedule as never);

  /**
   * 「整理用模型」连通性自检（只读）：用户点「测试」时才调用，不会在后台自动跑。
   * 只发一次极小补全（16 token / 20s），只回 { ok, error?, provider, model, status? }；
   * 提示词与响应正文都不返回给渲染层，也不落日志。
   */
  ipcMain.handle(
    "wi:extract-model:check",
    async (
      _event,
      input?: { providerId?: unknown; modelId?: unknown },
    ): Promise<WorkExtractModelCheckResult> => checkExtractModel(input),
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
   * 可读取的飞书项目空间列表（只读）。
   * CLI 只在主进程执行，渲染层拿到的只是空间摘要；失败回可识别原因码 + 提示，
   * 绝不返回空列表冒充「没有空间」。
   */
  ipcMain.handle("wi:projects:list", async (): Promise<WorkProjectListResult> => listProjects());

  /**
   * 飞书项目设置（单条）：
   * - 主字段是 projectKey（simple_name / project_key）+ projectName（展示名）；
   * - 空串 / null 表示清除；
   * - `projectUrl` 保留兼容：旧界面只传链接时，落盘前尽力用 `meegle url decode` 迁移成 projectKey，
   *   链接本身也保存下来（迁移失败的旧配置继续按「未接通」提示，不猜空间）。
   */
  ipcMain.handle(
    "wi:project-url:set",
    async (
      _event,
      input: { projectKey?: unknown; projectName?: unknown; projectUrl?: unknown },
    ): Promise<ProjectUrlSaveResult> => {
      const settings = readWorkIntegrationSettings();
      const hasProjectKey = input?.projectKey !== undefined;
      const hasProjectUrl = input?.projectUrl !== undefined;
      if (!hasProjectKey && !hasProjectUrl) {
        return { ok: false, error: "invalid_input", settings };
      }

      if (hasProjectKey) {
        const rawKey = input.projectKey;
        if (rawKey !== null && typeof rawKey !== "string") {
          return { ok: false, error: "invalid_input", settings };
        }
        if (rawKey === null || rawKey.trim() === "") {
          const next = writeWorkIntegrationSettings({ projectKey: null, projectName: null });
          emitChanged();
          return { ok: true, settings: next };
        }
        const projectKey = normalizeWorkProjectKey(rawKey);
        if (!projectKey) {
          return { ok: false, error: "invalid_project_key", settings };
        }
        const rawName = input.projectName;
        if (rawName !== undefined && rawName !== null && typeof rawName !== "string") {
          return { ok: false, error: "invalid_input", settings };
        }
        const projectName =
          typeof rawName === "string" && rawName.trim() ? rawName.trim() : null;
        const next = writeWorkIntegrationSettings({ projectKey, projectName });
        emitChanged();
        return { ok: true, settings: next };
      }

      // 兼容旧语义：只给链接
      const rawUrl = input.projectUrl ?? null;
      if (rawUrl !== null && typeof rawUrl !== "string") {
        return { ok: false, error: "invalid_input", settings };
      }
      if (rawUrl === null || rawUrl.trim() === "") {
        const next = writeWorkIntegrationSettings({ projectKey: null, projectName: null });
        emitChanged();
        return { ok: true, settings: next };
      }
      const url = normalizeWorkProjectUrl(rawUrl);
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
